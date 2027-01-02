# Diagnostics Guide

Ten language adapters plus the mock, each with its own external prerequisites — and nearly all real-world setup friction is environmental: debugpy missing from the active Python, `dlv` not on PATH, a JDK that is too old, `NETCOREDBG_PATH` unset, Yama blocking attach on Linux, a wrong volume mount in container mode. This guide gathers every prerequisite, failure signature, and diagnostic tool in one place.

## Start here: `mcp-debugger doctor`

The `doctor` subcommand checks every adapter's runtime and debug backend in one pass:

```bash
npx @debugmcp/mcp-debugger doctor          # or: node dist/index.js doctor (repo checkout)
```

```text
mcp-debugger doctor <version> (win32-x64, node v24.14.1)

Adapter     Runtime                                          Debug backend                             Verdict
mock        (built-in)                                       (built-in)                                ✅ ok
python      Python 3.13.12 C:\...\py.EXE                     debugpy 1.8.20                            ✅ ok
javascript  Node.js v24.14.1                                 js-debug (vendored)                       ✅ ok
ruby        Ruby 3.4.9 C:\Ruby34-x64\bin\ruby.exe            rdbg 1.11.0 C:\Ruby34-x64\bin\rdbg.bat    ✅ ok
rust        Rust 1.94.1                                      CodeLLDB 1.12.3 (vendored) C:\...         ⚠️ warn
go          Go 1.26.1 C:\Program Files\Go\bin\go.exe         Delve 1.26.3 ~\go\bin\dlv.exe             ✅ ok
java        Java 21.0.10 C:\...\jdk-21\bin\java.exe          JDI bridge C:\...\java\out                ✅ ok
dotnet      .NET SDK 8.0.420                                 netcoredbg 3.1.3-1 C:\...\netcoredbg.exe  ✅ ok
cpp         C/C++ compiler g++ (MSYS2) 15.2.0                CodeLLDB 1.12.3 (vendored) C:\...         ✅ ok
cobol       GnuCOBOL (cobc) 3.2.0 C:\...\cobc.exe            CodeLLDB 1.12.3 (vendored) C:\...         ✅ ok
dart        Dart SDK 3.13.4 (Flutter 3.47.7 at C:\src\flutter)  dart debug_adapter 3.13.4 C:\...\dart.exe  ✅ ok

Targets
  dart Flutter devices: windows (Windows, windows-x64), chrome (Chrome, web-javascript), edge (Edge, web-javascript) (emulators: mcp_api35)

Platform checks
  ✅ container mode: not running in container mode
  — workspace mount: host mode
  — yama ptrace_scope: linux only

Fixes
  rust: Rust MSVC toolchain detected. CodeLLDB works best with the GNU toolchain (x86_64-pc-windows-gnu) or DWARF debug info.

1 of 11 adapters need attention. Run 'mcp-debugger doctor <language>' to gate the exit code on a specific language.
```

Usage notes:

- **`doctor [languages...]`** gates the exit code on the named languages: exit `0` when every requested language is `ok` or `warn`, `1` when any is `broken`, `missing`, or `disabled` (or a name is unknown). With no languages the run is informational and always exits `0`. `2` means doctor itself failed. CI can gate a job with `mcp-debugger doctor python go`.
- **`--json`** emits a machine-readable report (`schemaVersion: 1`) with each language's verdict, errors/warnings, launch/attach availability, raw probe details, and per-probe timing.
- **`--timeout <ms>`** caps each language's probe (default 10000), counted from that probe's own start. A timed-out probe is reported as `broken` with `probe.timedOut: true`.
- **Probe order:** doctor probes four languages at a time. Named languages are probed first, beside each other only, and the rest of the report after them, so a gated verdict never waits on an unrelated toolchain. On a freshly booted machine or CI runner, the first run of each toolchain can be many times slower than later runs (a cold Windows runner has taken over 20 s per probe); if a probe times out there, raise `--timeout` rather than reading it as a broken toolchain. Because probes queue, a machine where every toolchain hangs takes up to four rounds of `--timeout` to report.
- **Doctor vs the server:** `list_supported_languages` and the launch gate *fail open* — when a toolchain probe crashes, the server assumes the language is available rather than blocking a launch it could not assess. Doctor reports the same probe honestly (`broken` + `probe.failed`), so doctor may say `broken` where `list_supported_languages` says available. The verdict rails are otherwise identical: both run the same per-adapter validation.
- **Source checkouts:** doctor reports `missing` for adapters whose `dist/` is not built. Run `pnpm install && pnpm run build` first.

## Per-language prerequisites

| Language | Runtime | Debug backend | Install | Overrides |
|---|---|---|---|---|
| python | Python 3.7+ | debugpy | `pip install debugpy` (same interpreter the session uses) | `PYTHON_PATH` (fallback `PYTHON_EXECUTABLE`), or `executablePath` per session |
| javascript | Node.js 22+ | js-debug (bundled) | nothing — the VSCode Node debugger ships with the adapter | `executablePath` per session; TypeScript needs `tsx`/`ts-node` or compiled output |
| ruby | Ruby 2.7+ (3.1+ recommended) | `debug` gem 1.7+ (`rdbg`) | `gem install debug` | `RUBY_PATH` (fallback `RUBY_EXECUTABLE`), `RDBG_PATH` |
| go | Go 1.18+ | Delve | `go install github.com/go-delve/delve/cmd/dlv@latest` (lands in `~/go/bin` — put it on PATH) | `executablePath` per session, else `DLV_PATH`; if neither resolves to a real file, `dlv` is looked up on PATH, then in `GOBIN`, `GOPATH/bin`, `~/go/bin` |
| java | JDK 21+ (`java` + `javac`) | JDI bridge (bundled, compiled on first use via `javac`) | install a JDK; **compile target code with `javac -g`** or variable inspection is empty | `JAVA_HOME`, `JDI_BRIDGE_DIR` (prebuilt bridge classes) |
| dotnet | .NET 6+ SDK | netcoredbg | download from [Samsung releases](https://github.com/Samsung/netcoredbg/releases); Portable PDB symbols required | `NETCOREDBG_PATH`, `NETCOREDBG_X86_PATH` (x86 attach targets) |
| rust | Rust toolchain (rustup) | CodeLLDB (vendored / platform packages) | nothing extra on a normal install; on Windows use the **GNU** toolchain (DWARF) | `CODELLDB_PATH` (used when no vendored copy resolves) |
| cpp | compiler only for source-file launch (`g++`/`clang++`) | CodeLLDB (shared with rust) | nothing for prebuilt binaries; compile with `-gdwarf-4 -O0` | `CODELLDB_PATH`, `CPP_MSVC_BEHAVIOR` (`warn`\|`error`\|`continue`) |
| cobol | GnuCOBOL 3.1.2+ (`cobc`) — for source launch and COBOL-shaped variables | CodeLLDB (shared with rust/cpp) behind the COBOL DAP shim | `apt install gnucobol3` / `brew install gnucobol` / MSYS2 `pacman -S mingw-w64-ucrt-x86_64-gnucobol`; a prebuilt executable must be built with `cobc -g` (`-A -gdwarf-4` on MinGW) | `COBC_PATH`, `COB_CONFIG_DIR` (set automatically for MSYS2/Homebrew layouts) |
| dart | Dart SDK 3.x (`dart`), or Flutter (bundles its own Dart) | `dart debug_adapter` / `flutter debug-adapter` — the SDK's own DAP servers, behind a TCP-to-stdio bridge; nothing vendored | [dart.dev/get-dart](https://dart.dev/get-dart) (Windows `winget install Google.DartSDK`, macOS `brew install dart`, Linux the `dart` apt package) or Flutter; run `flutter --version` once so the Flutter tool cache is built | `DART_SDK` (alias `DART_PATH`), `FLUTTER_ROOT` (alias `FLUTTER_PATH`); a project's fvm pin (`.fvmrc`) is honoured |
| mock | — | — | nothing (testing adapter) | — |

CodeLLDB resolution order (rust, cpp and cobol): **vendored copy → `CODELLDB_PATH` → `@debugmcp/codelldb-<platform>` package** (npm installs exactly the one matching your platform as an optional dependency). Doctor's backend column shows which source won, and the engine version read from that copy's own root: its `version.json` (vendored copies, the platform packages), else a raw VSIX extraction's `package.json`; a bare binary with neither shows no version. If you installed with `--omit=optional`, set `CODELLDB_PATH` to a [CodeLLDB release](https://github.com/vadimcn/codelldb/releases) binary (extract the `.vsix` and point at `extension/adapter/codelldb`).

## Failure signatures

The most common symptom → cause → fix mappings per language. (The agent-facing skill references under `skills/debugging/references/` carry the same tables plus per-language workflow quirks.)

### Cross-language

| Symptom | Cause | Fix |
|---|---|---|
| `File not found` with an unexpected resolved path | Relative path (rejected in host mode; `/workspace/`-prefixed in container mode) | Always pass absolute paths for `file` and `scriptPath` |
| Breakpoint never hits | Wrong path, non-executable line, or the code path never runs | Verify the absolute path matches the running file; pick an executable statement |
| Variables empty / "Session is not paused" | Inspection attempted while the debuggee is running | Wait for `paused` (check `list_debug_sessions`) or call `pause_execution` |
| Language reported unavailable | Toolchain missing, or disabled via `DEBUG_MCP_DISABLE_LANGUAGES` | Run `mcp-debugger doctor <language>` on the server host |

### python

| Symptom | Cause | Fix |
|---|---|---|
| "Python not found" | Interpreter not on PATH | Set `PYTHON_PATH`, or pass `executablePath` in `create_debug_session` |
| Launch fails mentioning debugpy | debugpy not installed for that interpreter | `python -m pip install debugpy` with the same interpreter the session uses |
| Attach fails when passing `processId` | Python attach is port-only | Start the target with `python -m debugpy --listen 127.0.0.1:<port>` and attach with `host`/`port` |

### javascript

| Symptom | Cause | Fix |
|---|---|---|
| `.ts` debugging fails | No `tsx`/`ts-node` available | Install one, or debug the compiled `.js` (source maps still resolve `.ts` breakpoints) |
| Stopped in a Node internal frame at start | Debugger paused before user code | `continue_execution` once |
| Attach connection refused | Target missing `--inspect=<port>` | Restart the target with the inspector flag |

### ruby

| Symptom | Cause | Fix |
|---|---|---|
| "rdbg not found" | debug gem missing or off PATH | `gem install debug`, or set `RDBG_PATH` (and `RUBY_PATH` if ruby itself is missing) |
| Connect refused on attach | Target not listening | Start it with `rdbg --open --host <h> --port <p>`; verify port-forwarding |
| Breakpoint not verified on attach | Host path used for a remote/container target | Use the path as the debuggee sees it (from `get_stack_trace`) |

### go

| Symptom | Cause | Fix |
|---|---|---|
| "Delve not found" | `dlv` not installed or `~/go/bin` off PATH | `go install github.com/go-delve/delve/cmd/dlv@latest`; verify `dlv dap --help` |
| Breakpoints not hit (exec mode) | Optimized binary | Rebuild with `-gcflags="all=-N -l"` |
| "unknown goroutine 1" | `stopOnEntry: true` with Delve | Leave `stopOnEntry` unset; harmless if it appears |

### java

| Symptom | Cause | Fix |
|---|---|---|
| Variables empty at a valid breakpoint | Compiled without `-g` (no `LocalVariableTable`) | `javac -g`, rebuild, restart the session (Gradle/Maven include debug info by default) |
| "Java not found" | No JDK on PATH / `JAVA_HOME` unset | Install JDK 21+ (the JDI bridge compiles with `javac --release 21`) |
| Attach connects but nothing happens | JVM started `suspend=y` still paused | `continue_execution` after attach |

### dotnet

| Symptom | Cause | Fix |
|---|---|---|
| "netcoredbg not found" | Env var/PATH not set | Set `NETCOREDBG_PATH` (new shell after `setx`) or add its directory to PATH |
| Empty variables at breakpoint | Non-Portable PDB (typically .NET Framework) | Compile with `/debug:portable`; on Windows the adapter auto-converts via Pdb2Pdb |
| Launch fails / nothing starts | `program` points at `Program.cs` | Point `scriptPath` at the built assembly: `bin/Debug/netX.0/App.dll` |

### rust

| Symptom | Cause | Fix |
|---|---|---|
| Variables `<unavailable>` (Windows) | MSVC toolchain — PDB symbols LLDB reads only partially | `cargo +stable-gnu build --target x86_64-pc-windows-gnu`; verify with `mcp-debugger check-rust-binary` |
| "Can't find CodeLLDB" | Not vendored / installed with `--omit=optional` | Reinstall with optional deps, or set `CODELLDB_PATH` |
| Breakpoints never hit | Release/optimized build | `cargo build` (debug profile) |

### cpp

| Symptom | Cause | Fix |
|---|---|---|
| Breakpoints never bind | DWARF-5-in-PE (MinGW default), missing debug info, or optimization | Rebuild with `-gdwarf-4 -O0` explicitly |
| Variables `<unavailable>` (Windows) | MSVC PDB binary | Rebuild with MinGW-w64/clang (DWARF); `CPP_MSVC_BEHAVIOR` controls the warning |
| Attach EPERM (Linux) | Yama ptrace scope | See [Linux attach and Yama](#linux-attach-and-yama-ptrace_scope) |

### cobol

| Symptom | Cause | Fix |
|---|---|---|
| Compile fails `configuration error: …\default.conf: No such file or directory` | cobc cannot find its dialect configuration (MSYS2's cobc outside an MSYS2 shell) | Set `COB_CONFIG_DIR=<prefix>/share/gnucobol/config` — automatic when cobc is found via `COBC_PATH`, PATH or a known install directory |
| Breakpoint `verified: false`, "Resolved locations: 0", program runs through | Executable built without `-g`, or with DWARF-5 on MinGW | Let the adapter compile it, or rebuild with `cobc -g -A "-O0 -gdwarf-4"` |
| `libcob-4.dll not found` (Windows) | GnuCOBOL's `bin` directory not on the debuggee's PATH | Automatic when cobc is found; otherwise add `<prefix>/bin` to PATH or pass it in `env` |
| Variables are `b_N` byte arrays, `get_local_variables` empty, log warns "no COBOL symbol manifest" | Prebuilt executable without `sources`/`manifestDirs`, or cobc missing | Pass `sources` (with cobc installed) or `manifestDirs` |
| "GnuCOBOL (cobc) not found" | Not installed or off PATH | Install GnuCOBOL or set `COBC_PATH`; a prebuilt binary still launches without it (engine view only) |
| Runtime error (bad subscript, non-numeric data) never pauses | `runtimeChecks` unset, so no check is compiled in | `runtimeChecks: true` in `dapLaunchArgs` |

### dart

| Symptom | Cause | Fix |
|---|---|---|
| "No Dart SDK found" / "Dart SDK not found" | `dart` not on PATH and neither `DART_SDK` nor `FLUTTER_ROOT` set | Install Dart or Flutter; set `DART_SDK` (or `FLUTTER_ROOT`) to the install root |
| "No Flutter SDK found for a Flutter project" | The pubspec depends on Flutter but no checkout was found | Set `FLUTTER_ROOT`, put `flutter` on PATH, or pin one with fvm (`.fvmrc`) |
| A Flutter launch fails mentioning `FLUTTER_ROOT` or the tool snapshot (Windows) | Flutter's tool cache is not built yet — the adapter runs `bin/cache/flutter_tools.snapshot` through the bundled Dart directly | Run `flutter --version` once |
| `start_debugging` fails `Session terminated before debugger initialized: (1)` | The program or test file does not compile | The compiler diagnostics are in `get_output` as stderr entries with file/line/column |
| `dart test` dies with `The system cannot find the file specified … dartaotruntime.exe` (Windows) | Project under `%LOCALAPPDATA%\Temp` with the winget SDK — package:test spawns its frontend server by a cwd-relative SDK path (upstream) | Move the project out of Temp; Flutter's bundled Dart is unaffected |
| `attach_to_process` fails "Dart attaches by VM-service URI, not by process id" | A `processId` was passed | Pass `adapterConfig.vmServiceUri` or `adapterConfig.vmServiceInfoFile` |
| Attach by `host`/`port` never connects | The VM service wants its auth token in the URI | Start the target with `--disable-service-auth-codes`, or pass the full `ws://…/<token>=/ws` URI |
| `get_stack_trace` is empty after attach | The isolate is idle in an `await` — nothing is on its stack | Set a breakpoint and `continue_execution`; or attach with `stopOnEntry: false` |

## Linux attach and Yama ptrace_scope

Attaching by PID (cpp and cobol, and any future native attach) is gated by the kernel's Yama LSM. `doctor` reads the live value; the semantics:

| `kernel.yama.ptrace_scope` | Meaning for attach |
|---|---|
| 0 | Unrestricted — attach to any process of the same user |
| 1 (most distros' default) | Ancestor-only — attaching to arbitrary PIDs fails with EPERM |
| 2 | Only processes with `CAP_SYS_PTRACE` may attach |
| 3 | Attach disabled entirely until reboot |

Fixes: `sudo sysctl kernel.yama.ptrace_scope=0` on the host, `--cap-add=SYS_PTRACE` for Docker containers, or `kubectl debug --profile=general` for Kubernetes ephemeral containers (it injects `SYS_PTRACE`). A target process can also opt in with `prctl(PR_SET_PTRACER, ...)`. See [docs/cpp/README.md](./cpp/README.md) and the [JIT diagnostics guide](./jit-diagnostics/README.md).

## Container mode

In the Docker image the server runs with `MCP_CONTAINER=true` and resolves all paths against `MCP_WORKSPACE_ROOT` (default `/workspace`). The two failure modes doctor's platform checks catch:

- **`MCP_WORKSPACE_ROOT` unset or not mounted** — you forgot `-v "$(pwd)":/workspace`, so every file lookup fails. Fix the mount; see [docs/docker-support.md](./docker-support.md).
- **Mounted but empty** — the volume points at the wrong host directory.

Go and .NET are disabled in the published image via `DEBUG_MCP_DISABLE_LANGUAGES`; use a host deployment for those. Rust/C++/COBOL in-container debugging works for **Linux-compiled** binaries only. Dart debugs in-container with the image's own Dart SDK (`DART_SDK=/usr/lib/dart`); Flutter is host-only.

## Debugging the debugger

When a session misbehaves rather than a toolchain:

- **`dryRunSpawn: true`** in `start_debugging` validates the whole spawn (adapter command, paths, environment) without starting a real debug session — the fastest way to distinguish config problems from runtime ones. The session is left exactly as it was (issue #812): a paused or running program keeps running, the previous run's output and exit code stay readable, and the same `start_debugging` call without `dryRunSpawn` performs the real launch with the breakpoints already set.
- **A failed `start_debugging` / `attach_to_process` carries its own pointers.** When the proxy died on the way up, the result's `data` holds `initProgress` (which initialization stage stalled), `proxyLogPath` (the on-disk path below), and `proxyLogResource` (the MCP URI below). The full record — the error's `code`/`errno`/`syscall` plus a redacted tail of the proxy log — goes to the server log; the tool result keeps only the pointers so the error itself is not buried.
- **A failed inline attach in `create_debug_session` closes the new session.** Its resource URI expires, so the answer omits `data.proxyLogResource` and includes `data.proxyLogTail` when available. The sanitized inline tail is limited to 20 lines and 4 KiB. A live proxy-log resource still serves up to 80 lines from the last 64 KiB. The server keeps `data.proxyLogPath` and any `initProgress`. If the session survives cleanup, the original diagnostics and resource URI remain available.
- **`DAP_TRACE=1`** captures every DAP frame to a per-session `dap-trace-<sessionId>.ndjson` in the run directory below (off by default, capped at 50 MB; `DAP_TRACE_FILE=<path>` picks an explicit file). This is the ground truth for "what did the adapter actually say". Each record carries a `conn` field (`parent`, `child:<targetId>`, or `release:<targetId>`) naming the DAP connection that produced the frame — js-debug sessions interleave parent and child frames (with independent `seq` spaces) in the one file. Traces and proxy logs record memory contents in `readMemory` and `writeMemory` as a decoded byte count (`<N bytes>`). Both the DAP and COBOL engine traces contain the program's output, evaluated expressions and their values, and launch arguments except where the shared sanitizer masks them, so treat each trace like the program's own data.
- **Server log**: `debug-mcp-server-<pid>.log` in the state directory (see below) — the same tree as the per-session logs below (issue #637; it was previously derived from the module location, which put it at the repo root for a checkout and inside `node_modules` for an npm/npx install). `--log-file <path>` is honoured verbatim and overrides the default; the container writes the fixed `/app/logs/debug-mcp-server.log`. Set verbosity with `--log-level debug` or `DEBUG_MCP_LOG_LEVEL`.
- **Per-session logs**: every launch attempt gets its own run directory,

  ```text
  <state directory>/sessions/<sessionId>/run-<startedAt>/
  ```

  (`<dir of --log-file>/sessions/<sessionId>/run-<startedAt>/` when `--log-file` is set: the logs follow the directory you chose for the log file, so choose one that only you can write to. Nothing that is loaded into the debugged program is written there.) `<startedAt>` is epoch milliseconds, and there is one directory **per launch attempt**, not per session: a `restart_debugging` or a second `start_debugging` on the same session writes a fresh `run-` directory and leaves the previous attempt's files beside it. Inside:

  - `proxy-<sessionId>.log` — adapter spawn commands, adapter stderr, and the proxy's DAP routing decisions (DAP client, child-session manager, CDP bridges), written at the same level as the server log: the proxy inherits the server logger's level, so `--log-level` / `DEBUG_MCP_LOG_LEVEL` control this file too. Lines those modules emit before the session initializes go to the worker's per-pid server log instead.
  - `<sessionId>.log` — the adapter's own logger, for adapters that write one.
  - `dap-trace-<sessionId>.ndjson` — only with `DAP_TRACE=1`.

  Run directories whose mtime is older than 7 days are swept at server startup — but only under the default `<state directory>/sessions/` tree, which is the one path the startup sweep looks at. Run directories relocated by `--log-file` are never swept; clean those up yourself.
- **Where that directory is, and whose.** Logs, session files and the adapters' caches (the JavaScript breakpoint predictor, the CodeLLDB mirror on Windows, converted .NET PDBs, the Ruby output helper, build caches that could not go next to the source) all live in one state directory. Windows defaults to `%LOCALAPPDATA%\mcp-debugger`. If `LOCALAPPDATA` is missing, empty or relative, Windows uses `AppData\Local\mcp-debugger` under your home directory. The server leaves the former temp directory untouched and does not migrate its contents. On POSIX, a private temp directory (typically macOS) gives `<os.tmpdir()>/debug-mcp-server`. With shared temp (typically Linux), the default is `$XDG_STATE_HOME/mcp-debugger` or `~/.local/state/mcp-debugger` with mode `0700`. If the default is unavailable, the server makes a fresh directory with a random name in the temp directory for that one process, and its log says so and why. The server log's first lines name the session log directory in use.
- **Choosing a state directory.** Set `DEBUG_MCP_STATE_DIR` in the server environment to an absolute directory path on any platform. The server creates it if missing. It uses the directory named by `DEBUG_MCP_STATE_DIR` as given, so on Windows choose one only your account can write to. It ignores relative paths, files and links and logs the reason. On POSIX the directory must belong to you and allow no group or other writes. Choose a dedicated location for logs and caches.
- <a id="places-nobody-named"></a>**Places nobody named.** What the server runs comes from a path you named (the launch configuration, the adapter's variable such as `COBC_PATH`, a directory on PATH), from the installation itself (the package the running code belongs to, never the project it was installed into), or from a fixed install location that ordinary accounts cannot write by default (`Program Files`, your home directory, `/usr`, `/opt/homebrew`). Since 0.27.2 three kinds of place are no longer used:
  - **The working directory.** A tool is looked up in PATH's own directories only; an empty or relative PATH entry is skipped, and a program is started by the full path that lookup gives. Earlier versions asked the `which` package or `where.exe`, which answer with a file in the working directory first on Windows, and started programs by bare name, which Node on Windows also looks for in the working directory first (unless `NoDefaultCurrentDirectoryInExePath` is set in the server's environment). A path you give yourself is taken as you wrote it: a relative value in an adapter's variable (`COBC_PATH=tools/cobc`, or a bare `DLV_PATH=dlv.exe`) is relative to the working directory, as it is everywhere. One known limit: a compiler that is a launcher script, not a program, is started through `cross-spawn`, which chooses the script's interpreter by its own rules.
  - **A folder at the root of a Windows drive** (`C:\msys64`, `C:\RubyXX-x64`, `C:\Go`, `C:\netcoredbg`, `C:\src\flutter`, `C:\tools\dart-sdk`). Any account may create a folder there, and one an installer made can be changed by every account unless the installer closed it. Such a folder is used when it is on PATH or named in the adapter's variable; when a tool is missing and one of the folders earlier versions searched holds it, the "not found" message says so. If you share the computer with accounts you do not trust, a drive-root folder on your PATH is still theirs to change: that is your setup's choice, not something the server can see.
  - **A project marker in a shared directory.** A project is found by walking up from the program (`pubspec.yaml`, `Cargo.toml`, `pytest.ini`, `package.json`, `tsconfig.json`, a `.csproj`). The walk ends below a directory that other accounts can add files to without being able to change yours, which is a sticky directory its group or everyone can write: `/tmp`, `/var/tmp`, `/dev/shm`. A lone file in `/tmp` has no project, and no `package.json`, `tsconfig.json` or fvm pin lying beside it there is read (it still runs with `/tmp` as its working directory, as it would from a shell, unless you pass `cwd`); a project in its own folder under `/tmp` is found as before. On Windows nothing is checked, because Node reports neither owner nor mode there. The tools that get started still search upward by their own rules (pytest for `pytest.ini` and `conftest.py`, cargo for `.cargo/config.toml`, node for `node_modules`), exactly as they do from a shell: keep a source you debug out of a directory other accounts can write to.
- **Reading those logs without filesystem access** — the container, Kubernetes, and remote-HTTP case — each session also publishes them as MCP resources:

  - `debug://sessions/{id}/proxy-log` — a sanitized, bounded tail of the current run's proxy log (last 80 lines, 64 KiB max), read on demand. Not subscribable, and listed only once the session has a run directory.
  - `debug://sessions/{id}/output` — the captured debuggee stdout/stderr transcript, subscribable via `resources/subscribe` (the `get_output` tool is the cursor-based equivalent).
- Format details: [docs/logging-format-specification.md](./logging-format-specification.md).

## Environment variable reference

The runtime-affecting variables the server and its adapters read (the [development setup guide](./development/setup-guide.md) links here as canonical). Variables the server only *sets* for its own child processes are not listed.

| Variable | Purpose |
|---|---|
| `PYTHON_PATH` / `PYTHON_EXECUTABLE` | Pin the Python interpreter (checked in that order) |
| `RUBY_PATH` / `RUBY_EXECUTABLE` | Pin the Ruby interpreter |
| `RDBG_PATH` | Pin the rdbg executable |
| `DLV_PATH` | Pin the Delve executable — checked before the PATH/`GOBIN` search |
| `GOBIN` / `GOPATH` | Searched for `dlv` after PATH (`GOBIN`, else `GOPATH/bin`, else `~/go/bin`) |
| `JAVA_HOME` | JDK root; `bin/java` and `bin/javac` are used from here |
| `JDI_BRIDGE_DIR` | Directory with a prebuilt `JdiDapServer.class` (skips first-use compilation) |
| `NETCOREDBG_PATH` | Path to the netcoredbg executable |
| `NETCOREDBG_X86_PATH` | x86 netcoredbg for attaching to 32-bit processes |
| `PDB2PDB_PATH` | Pdb2Pdb.exe used to convert non-Portable PDBs (otherwise the copy bundled with the dotnet adapter) |
| `DEBUG_MCP_STATE_DIR` | Absolute state directory for logs, session files and caches on any platform |
| `LOCALAPPDATA` | Windows uses `%LOCALAPPDATA%\mcp-debugger` by default |
| `XDG_STATE_HOME` | On POSIX with shared temp, an absolute value selects `$XDG_STATE_HOME/mcp-debugger` instead of `~/.local/state/mcp-debugger` |
| `CODELLDB_PATH` | CodeLLDB binary, used when no vendored copy resolves (rust, cpp + cobol) |
| `CODELLDB_RUST_SYSROOT` | Rust sysroot root whose `lib/rustlib/etc` holds the LLDB formatter scripts — enables Rust type summaries without `rustc` (set automatically in the Docker image; issue #441) |
| `CPP_MSVC_BEHAVIOR` / `RUST_MSVC_BEHAVIOR` | `warn` (default) \| `error` \| `continue` when a cpp/rust target has MSVC PDB symbols |
| `RUST_AUTO_SUGGEST_GNU` | `0`/`false`/`no` suppresses the "switch to the GNU toolchain" suggestion (on by default) |
| `CARGO_BUILD_TARGET` / `RUST_TARGET` / `RUSTFLAGS` | Read only as signals that a `*-pc-windows-gnu` target is in play — gates the Windows `dlltool` warning |
| `MCP_RUST_ALLOW_PREBUILT` | `true` lets the Rust adapter debug a prebuilt binary with no toolchain installed (implied by `MCP_CONTAINER=true`); the COBOL adapter needs no flag — a prebuilt COBOL executable launches without cobc, with the engine's C view only |
| `MCP_CPP_ALLOW_PREBUILT` | Accepted for compatibility and ignored. C/C++ prebuilt launches and PID attach need no compiler. Source compilation requires one. |
| `COBC_PATH` | Pin the GnuCOBOL compiler (`cobc`) — checked before PATH and the known install directories (none on Windows: an MSYS2 `cobc` must be on PATH or named here) |
| `COB_CONFIG_DIR` / `COB_COPY_DIR` | GnuCOBOL's own dialect-configuration and copybook directories; the adapter sets them to `<prefix>/share/gnucobol/{config,copy}` when cobc's install has them and you have not (MSYS2's cobc cannot find its config outside an MSYS2 shell) |
| `DART_SDK` / `DART_PATH` | Dart SDK root (or its `bin/dart`) — checked before `dart` on PATH, a Flutter checkout's bundled SDK and the known install directories |
| `FLUTTER_ROOT` / `FLUTTER_PATH` | Flutter SDK root — checked before the project's fvm pin, `flutter` on PATH and the known install directories; also what the adapter exports to the Flutter tool it spawns |
| `DEBUG_MCP_DISABLE_LANGUAGES` | Comma-separated languages to disable (e.g. `go,dotnet` in the Docker image) |
| `MCP_CONTAINER` | `true` marks container mode (set by the Docker image) |
| `MCP_WORKSPACE_ROOT` | Path-resolution root in container mode (image default `/workspace`) |
| `DEBUG_MCP_LOG_LEVEL` | Server log level (`error`, `warn`, `info`, `debug`). An explicit `--log-level` takes precedence. The default is `info`. |
| `MCP_EXIT_ON_STDIN_CLOSE` | `1`/`true`: an `http` server exits when its stdin pipe closes — a parent-death signal for supervised backends |
| `MCP_HTTP_STALE_SESSION_MS` | Idle time before an HTTP session that never opened an SSE stream is reaped (default `1800000`; `0` disables that path) |
| `MCP_HTTP_STREAM_LOST_SESSION_MS` | Idle time before an HTTP session whose SSE stream dropped and never returned is reaped (default `120000`; `0` falls back to the stale window; issue #658). Reaping an MCP session closes no debug session (see `MCP_DEBUG_SESSION_IDLE_MS`) |
| `MCP_HTTP_STALE_SWEEP_INTERVAL_MS` | How often that reap sweep runs (default `60000`) |
| `MCP_DEBUG_SESSION_IDLE_MS` | Opt-in idle window, off by default on every transport (unset or `0`): a debug session then lives until it is closed, its program ends, or the server exits. When set, a debug-session tree no tool call has named for this long is closed — a launched program ended, an attached target released — unless a client is attending the process. Set it on a shared or long-lived `http` server so a crashed client's sessions, and any paused attach target they hold, are released (issue #1025) |
| `MCP_DEBUG_SESSION_IDLE_SWEEP_MS` | How often that idle sweep runs (default `60000`) |
| `MCP_HTTP_ALLOWED_HOSTS` | Comma-separated `Host`/`Origin` hostnames the `http` endpoint accepts besides the loopback trio (same as repeating `--allowed-host`); an unusable entry stops startup with the entry named |
| `DAP_TRACE` / `DAP_TRACE_FILE` | Enable per-session DAP frame capture / choose its file |
| `DEBUG_MCP_NO_REDACT` | Disable secret redaction in captured output (diagnosis only) |
| `DEBUG_MCP_BP_ADDRESSING` | `content` (default) \| `assert` \| `line` — how much breakpoint addressing `set_breakpoint` exposes (modes are cumulative) |
| `DEBUG_MCP_VARIABLE_ACCESS` | `open` (default) \| `explicit` — `explicit` makes `get_variables`/`get_local_variables` require a `names` filter |
| `DEBUG_MCP_MAX_VARIABLES` | Per-call variable count cap (default `300`) |
| `DEBUG_MCP_MAX_VARIABLE_VALUE_CHARS` | Per-variable value length cap (default `1024`) |
| `DEBUG_MCP_MAX_VARIABLES_TOTAL_CHARS` | Per-call total serialized-value budget (default `262144`) |
| `DAP_MAX_FRAME_BYTES` | Upper bound for a single DAP frame body (default 64 MB) |
| `DEBUG_PYTHON_DISCOVERY` | `true` logs the Python interpreter discovery walk |
| `MCP_SKIP_ORPHAN_REAPERS` | Skip the startup orphan-process scans |

## Additional resources

- [Troubleshooting guide](./troubleshooting.md) — narrative FAQ for session-level problems
- Per-language guides: [python](./python/README.md) · [javascript](./javascript/README.md) · [ruby](./ruby/README.md) · [go](./go/README.md) · [java](./java/README.md) · [dotnet](./dotnet/README.md) · [rust](./rust-debugging.md) · [cpp](./cpp/README.md) · [cobol](./cobol/README.md) · [dart](./dart/README.md)
- [Docker support](./docker-support.md) · [Tool reference](./tool-reference.md)
