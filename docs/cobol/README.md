# COBOL Debugging with Debug MCP Server

Step-through debugging for GnuCOBOL programs via **CodeLLDB** — the same vendored LLDB-based engine the Rust and C/C++ adapters use — with a COBOL semantic layer in front of it, so a paused program shows `WS-TOTAL = -123.45` rather than a `b_8` byte array. Language id: `cobol`.

Written for a team migrating a mainframe (IBM Enterprise COBOL) batch application to GnuCOBOL: the [migration recipe](#mainframe-migration-recipe) below is the launch configuration such a program usually needs. The measured facts behind every claim on this page are in [spike-notes.md](spike-notes.md) (issue #759, milestone M0).

## Architecture

```
MCP Client → mcp-debugger → proxy worker → cobol-shim (Node) → CodeLLDB (vendored) → LLDB → your program
                                                ▲
                                   <src>.cobol-symbols.json (from cobc's generated C)
```

- **cobc → native executable with DWARF.** The adapter compiles a `.cob`/`.cbl`/`.cobol` source with GnuCOBOL into a normal native executable carrying DWARF-4 line tables, so CodeLLDB binds line breakpoints in `.cob` and `.cpy` files and reports stops with the COBOL source as the frame location (spike R3).
- **Vendored CodeLLDB.** Same binary the Rust and C/C++ adapters use (`packages/codelldb-common`, one copy per platform, downloaded during `pnpm install`; npm installs get it via the `@debugmcp/codelldb-*` platform packages; `CODELLDB_PATH` overrides). No system LLDB or gdb.
- **The DAP shim.** CodeLLDB alone exposes addresses, bytes, line mapping and pending breakpoints — nothing COBOL-shaped. The adapter process mcp-debugger spawns is `node cobol-shim.js --port <n> --manifest-dir <dir> … -- <codelldb> …`: the shim spawns CodeLLDB itself, forwards everything it does not understand untouched, and synthesises the COBOL parts (scopes, decoded values, `evaluate` on data-names, the statement step loop, the runtime-error stop) from a **symbol manifest** plus CodeLLDB's own `/nat` expressions and `readMemory` (R1, R2).
- **Engine startup.** The shim keeps its listener bound to `127.0.0.1` while CodeLLDB connects back with a one-time token. CodeLLDB requires the token on its command line, so a local process that can read those arguments and connects first can still impersonate the engine. If you set `CODELLDB_PATH`, the executable must support `--connect` and `--auth-token` (both present in 1.11.8 and 1.12.3, older versions unchecked).
- **The manifest comes from the compiler.** `cobc -fdump=ALL` makes the generated C carry a dump routine that names every data item with its level, storage expression, offset, size, attribute (type, digits, scale, flags) and OCCURS loops. The builder parses that (cross-checked against the `-t … -ftsymbols` listing) into `<src>.cobol-symbols.json`, one per translation unit. On GnuCOBOL 3.2, `COBC_GEN_DUMP_COMMENTS=1` adds REDEFINES and 88-level VALUE metadata. GnuCOBOL 3.1.2 omits the 88 VALUE comments: condition names are listed, but their values show `<unknown: condition has no VALUE list>`; inspect the parent item or use GnuCOBOL 3.2 for condition evaluation.

## Prerequisites

`COBC_PATH` may point to a native compiler or a Windows `.cmd`/`.bat` wrapper.
Discovery (`--version`) and compilation share the same command handling, including
paths with spaces and quoted arguments. Wrappers must forward their arguments and
the compiler's exit code.

- **CodeLLDB** — vendored; nothing to install.
- **GnuCOBOL 3.1.2 or 3.2** (`cobc`) for source launch and for COBOL-shaped variables. Verified: 3.2 on Windows (MSYS2 mingw64, gcc 15.2; MSYS2 ucrt64 in the release canary) and Ubuntu 26.04, 3.1.2 on Ubuntu 24.04. macOS/Homebrew was not measured in the spike.
  - **Ubuntu/Debian**: `sudo apt install gnucobol3`
  - **macOS**: `brew install gnucobol`
  - **Windows**: MSYS2, then `pacman -S mingw-w64-ucrt-x86_64-gnucobol` (cobc lands in `C:\msys64\ucrt64\bin`). MSYS2 builds GnuCOBOL for its `ucrt64`, `clang64` and `clangarm64` environments only; the older `mingw-w64-x86_64-gnucobol` (mingw64) package is gone from the repositories, though an existing mingw64 install keeps working. MSYS2 does not put itself on the Windows PATH: add `C:\msys64\ucrt64\bin` to PATH, or set `COBC_PATH` to its `cobc.exe`
- **Locating cobc**: `COBC_PATH` (must exist) → the first `cobc` on PATH → on macOS and Linux the well-known install directories (`/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin`). The first candidate that answers `cobc --version` wins; `mcp-debugger doctor cobol` shows which. On Windows there is no third step (since 0.27.2): MSYS2 installs to a folder at the root of the drive, which any account on the computer can change, so it is used when PATH or `COBC_PATH` names it and is not searched for. When cobc is missing and `C:\msys64` holds one, the message says so. See [Places nobody named](../diagnostics.md#places-nobody-named).
- **MSYS2 fact (Windows)**: MSYS2's `cobc` defaults `COB_CONFIG_DIR` to the MSYS-rooted `/mingw64/share/gnucobol/config`, which does not resolve from Node/PowerShell/Git Bash — every compile fails with `configuration error: …\default.conf: No such file or directory`. The adapter sets `COB_CONFIG_DIR` (and `COB_COPY_DIR`) to `<prefix>/share/gnucobol/{config,copy}` when those directories exist and you have not set them, and prepends `<prefix>/bin` to PATH for both the compile (cobc shells out to `gcc`) and the launch (the debuggee needs `libcob-4.dll`).
- **Prebuilt executables on a host without cobc**: the launch runs on the vendored CodeLLDB alone — no flag is needed (an `MCP_COBOL_ALLOW_PREBUILT` variable was documented but never read); without cobc there is no manifest, so variables show only the engine's C view.

### Compilation Requirements

What the adapter runs (cwd = the artifact directory, env `COBC_GEN_DUMP_COMMENTS=1`):

```
cobc -x -g -fdump=ALL --save-temps -t <name>.lst -ftsymbols -A "-O0 -gdwarf-4" \
     [-std=<dialect>] [-fixed|-free] [-I <dir>]… [--debug] [<cobcFlags>…] \
     -o <artifactDir>/<name>[.exe] <absolute sources…>
```

| Flag | Why |
|---|---|
| `-g` | DWARF plus `#line` rows back to the `.cob`/`.cpy` files — without it breakpoints answer `Resolved locations: 0` |
| `-fdump=ALL` | Emits the dump routine the manifest is parsed from |
| `--save-temps` (bare) | Keeps the generated `.c`/`.c.h`/`.c.l.h` in the cwd. `--save-temps=<dir>` fails on Windows 3.2 ("could not move temporary file") and leaves no C, so the adapter runs cobc *inside* the artifact directory instead |
| `-t <lst> -ftsymbols` | Listing with `SIZE TYPE LVL NAME PICTURE` rows, the cross-check for pictures, OCCURS and REDEFINES |
| `-A "-O0 -gdwarf-4"` | `-O0` for predictable stepping; `-gdwarf-4` because MinGW gcc defaults to DWARF-5, whose line tables LLDB cannot read from PE-COFF (line breakpoints never bind). Accepted by 3.1.2 and 3.2, harmless on Linux |
| `--debug` | Only with `runtimeChecks: true`: libcob subscript/ODO/reference-modification/numeric checks, i.e. what the runtime-error stop needs |
| absolute sources | The DWARF `#line` paths then equal the breakpoint paths mcp-debugger sends |

Even with DWARF-4, LLDB logs three `DIE has DW_AT_ranges(DW_FORM_sec_offset …) … range extraction failed` errors per launch on Windows. Breakpoints, frames, statics and stepping work regardless; ignore them.

**Artifact layout.** Everything lands beside the source, under one root per build environment, one directory per build key:

```
<dir of program>/.debug-mcp/cobol/<platform>-<arch>[-container]/<name>/
  latest.json                      # points at the newest key directory
  <buildKey>/
    <name>[.exe]                   # the executable (or <name>.dll/.so/.dylib for a module)
    <name>.lst                     # cobc listing
    <src>.c  <src>.c.h  <src>.c.l.h
    <src>.cobol-symbols.json       # the manifest, one per translation unit
    manifest-index.json  build.json
```

The environment segment is `win32-x64`, `linux-x64`, `darwin-arm64`, … with `-container` appended inside the Docker image: a host and a container sharing a bind-mounted project each keep their own pointer, prune pool and key directories, so neither repoints, prunes or reuses the other's builds (issue #1035). The build key hashes the `cobc --version` banner, that environment, the flags (minus `-o`/`-t` and absolute paths) and the *contents* of every source and of every copybook the previous build recorded, so editing a copybook rebuilds too. A change gets a fresh key directory — a still-running executable is never overwritten in place — and the three newest directories are kept (a directory a running debuggee still locks is skipped and pruned next time). `forceRebuild: true` recompiles even when the key matches. Compiles time out after 180 s. The cache next to the source is created closed to other accounts (mode `0700`) and is used only when every directory from `.debug-mcp` down to the program's own is this account's: a real directory, owned by this account, that no one else can write into. Otherwise the artifacts go to this account's private state directory (`<state dir>/cobol/<hash of the program path>/<name>/`, see [diagnostics](../diagnostics.md)) with a warning in the log that says why. That covers a read-only directory, a `.debug-mcp/` the container created as root before the host ever built there (run the container as your own user, `--user $(id -u):$(id -g)`, to keep root-owned files out of the mount), a `.debug-mcp` that another account created first next to a source in a directory everyone can write to, such as `/tmp`, and a cache that an earlier version created under a umask of 002 (the default on Ubuntu and Debian), which is writable by its group: `chmod -R g-w .debug-mcp` makes that one usable again.

What the cache records is checked before it is reused. For what is run or loaded, only names are taken from it, never paths: `latest.json` has to name a build directory of that root, the binary has to be this account's own plain file in it, and the symbol files are the ones that follow from the sources. (The copybook paths it lists are only read to compute the build key.) A build directory or a binary that another account could write to is not reused. A cache that fails the check is rebuilt, never trusted. Only directories named like a build are pruned.

## Debugging Modes

### Launch Mode

`program` (the `scriptPath` of `start_debugging`) is either a **COBOL source** (`.cob`, `.cbl`, `.cobol` — compiled as above) or a **prebuilt executable**. Copybooks (`.cpy`, `.copy`) are never a program. The COBOL-specific keys below go in `adapterLaunchConfig` (the documented home for language-specific launch settings; the e2e tests use it) — `dapLaunchArgs` forwards them to the adapter as well, and `adapterLaunchConfig` wins when both name a key. Relative entries resolve against `cwd`, so pass absolute paths.

| Key | Meaning |
|---|---|
| `sources` | Extra `.cob` files compiled into the same executable (static link, `CALL "CALLSUB"`), or — for a prebuilt executable — the sources to regenerate its manifest from |
| `modules` | Sources built as dynamically CALLed modules (`cobc -m`, one artifact directory each under `.debug-mcp/cobol/<platform>-<arch>[-container]/<PROGRAM-ID>-module/`, each module file named after its PROGRAM-ID — the name libcob resolves a dynamic `CALL` to, case-sensitively on Linux; a PROGRAM-ID that cannot be one plain file name, such as a quoted one with a path separator, more than 64 characters or a leading `-`, is not used, and the module is named after its source file, with a diagnostic); their directories are prepended to `COB_LIBRARY_PATH` for the launch |
| `runner` | `"cobcrun"`: build the program as a module too and run it under GnuCOBOL's module loader (`cobcrun <PROGRAM-ID> args…`, the module's directory first on `COB_LIBRARY_PATH`), the way module-only production builds run. With `sources`, the program and its statically linked sources become one combined module (`cobc -b`) named after the program. A prebuilt `.so`/`.dll`/`.dylib` module is run by name from its own directory (`sources` regenerates its manifest). The program's breakpoints bind when cobcrun loads it. cobcrun ships beside cobc in every GnuCOBOL install |
| `dialect` | `-std=<dialect>`: `ibm`, `mf`, `cobol85`, `default`, … |
| `format` | `"fixed"` → `-fixed`, `"free"` → `-free`; omitted → cobc's own default (fixed for `.cob`) |
| `copybookDirs` | `-I <dir>` search directories for copybook libraries elsewhere; the program's own directory is always searched (cobc runs in the artifact directory) |
| `cobcFlags` | Extra flags, verbatim, after the adapter's own (so they can override) |
| `runtimeChecks` | `true` → `--debug`: all libcob runtime checks. Changes behaviour — a bad subscript aborts instead of reading past the table — and is what makes the [runtime-error stop](#runtime-errors) fire |
| `stdinFile` | File fed to the debuggee's stdin for `ACCEPT … FROM SYSIN`. Implemented as `settings set target.input-path <file>` — CodeLLDB's own `stdio` launch key does not feed a file on either platform (R6) |
| `engineScopes` | `true` also lists CodeLLDB's own scopes (Local/Static/Global/Registers) after the COBOL ones |
| `manifestDirs` | Directories with existing `*.cobol-symbols.json` files (skips regeneration for a prebuilt executable) |
| `forceRebuild` | Recompile even when the build key matches |
| `args`, `cwd`, `env` | Top-level `start_debugging` keys, forwarded to the program; `env` is merged over the adapter's own PATH/`COB_*` additions |
| CodeLLDB keys | `initCommands`, `preRunCommands`, `postRunCommands`, `sourceMap`, `sourceLanguages`, `expressions`, `targetCreateCommands`, `processCreateCommands`, … pass through untouched |

#### Mainframe migration recipe

```json
{
  "scriptPath": "/proj/src/PAYROLL.cbl",
  "adapterLaunchConfig": {
    "dialect": "ibm",
    "format": "fixed",
    "copybookDirs": ["/proj/copybook"],
    "runtimeChecks": true,
    "stdinFile": "/proj/test/sysin.txt"
  },
  "env": {
    "DD_INFILE": "/proj/test/input.dat",
    "COB_FILE_PATH": "/proj/test/data"
  }
}
```

- `dialect: "ibm"` compiles under `-std=ibm`. Measured difference from the default: a `PIC S9(9) COMP` item carries attribute flags `0x0021` instead of `0x0821` — `BINARY_SWAP` and `HAVE_SIGN` stay, `BINARY_TRUNC` is dropped — so COMP items behave as on the mainframe rather than truncating to the picture.
- `format: "fixed"` for column-7/8-72 sources; free-format sources use `"free"`.
- `copybookDirs` is where the mainframe's PDS members went.
- `stdinFile` stands in for the SYSIN DD.
- `runtimeChecks: true` is the SSRANGE / S0C7 analogue: subscript, ODO, reference-modification and non-numeric-data checks call libcob's `cob_runtime_error`, where the [runtime-error stop](#runtime-errors) pauses before the abort.
- Files: GnuCOBOL's runtime resolves an `ASSIGN` name through the environment (`DD_<name>`, `dd_<name>`, `<name>`; `COB_FILE_PATH` prefixes bare names), and `env` reaches the program untouched. This part is GnuCOBOL runtime behaviour and was not exercised by the spike.

#### Prebuilt executables

On Windows, prebuilt executables and modules need DWARF for COBOL variable addresses.
The adapter rejects a verified PDB-only binary with rebuild guidance (`cobc -g -A "-O0 -gdwarf-4"`).
DWARF and mixed DWARF/PDB binaries are accepted. Unreadable, stripped or unrecognized
files produce a diagnostic and continue; a sibling `.pdb` alone does not cause rejection.

- The binary must have been built with `cobc -g` (on MinGW also `-A -gdwarf-4`), or breakpoints answer `Resolved locations: 0`.
- Pass `sources` and the manifest is regenerated by a translate-only `cobc -x -C` for the executable entry point and `cobc -C` for modules and additional sources (no C compiler run) into `.debug-mcp/cobol/<platform>-<arch>[-container]/<binary name>-manifest/<buildKey>/` beside the binary (its own root, so it never repoints or prunes the directory a source launch of the same file is paused on) — or, when that location cannot be used (a binary in `/usr/local/bin`, a read-only mount, a `.debug-mcp` that is not this account's own), into this account's private state directory, with a warning that names it and says why. Use the same `dialect`, `format`, `copybookDirs` and `runtimeChecks` the binary was built with: the manifest describes the storage layout cobc produces for those options, and `--debug` moves every generated line, so a `--debug`-built binary needs `runtimeChecks: true` here or a runtime-error stop maps to the wrong statement.
- Or pass `manifestDirs` pointing at an earlier build's artifact directory. A manifest this launch regenerates outranks a `manifestDirs` entry describing the same program.
- When `sources` is supplied, missing cobc or a failed translation fails launch before the engine starts, unless `manifestDirs` contains usable manifests from an earlier build. Missing directories, malformed JSON and empty manifests do not provide a fallback. Omit `sources` to explicitly use the C view without a compiler.
- With neither, the launch proceeds and the log warns `Prebuilt executable without "sources" or "manifestDirs": no COBOL symbol manifest, variables show the engine (C) view only` — `get_local_variables` is empty with a note, `get_scopes` shows CodeLLDB's Local/Static/Global, and `evaluate_expression` needs `/nat` C expressions (`b_8`, not `WS-TOTAL`).

### Attach Mode (by PID)

```
attach_to_process sessionId=... processId=<pid> adapterConfig={"sources": ["/proj/src/payroll.cob"], "dialect": "ibm"}
attach_to_process sessionId=... processId=<pid> adapterConfig={"manifestDirs": ["/proj/src/.debug-mcp/cobol/linux-x64/PAYROLL/<buildKey>"]}
```

- Numeric `processId` only; a `port` or a non-loopback `host` is refused by name before the adapter starts (`'cobol' does not attach by port — CodeLLDB attaches to a local process by PID …`), and the PID can be given as `processId`, `adapterConfig.processId` or `adapterConfig.pid` (multiple values must agree numerically, so `"042"` and `42` both identify PID 42) (issue #903).
- `sources` regenerates the symbol manifest for the running program with a translate-only `cobc -x -C` for the main source and `cobc -C` for additional sources (the process and its binary are untouched) into `.debug-mcp/cobol/<platform>-<arch>[-container]/<name>-manifest/<buildKey>/` beside `program` when you name the binary (CodeLLDB's symbol hint), else beside the first source. Pass the `dialect`, `format`, `copybookDirs`, `cobcFlags` and `runtimeChecks` the binary was built with — the manifest describes the storage layout those options produce. This needs cobc; without it the attach fails unless `manifestDirs` contains usable manifests. If the required symbol translation fails or times out, the attach fails with cobc's message: raise `timeout`, pass `manifestDirs` from an earlier build, or omit `sources` to attach with the C view (with usable `manifestDirs` also given, the attach proceeds on those manifests with a warning). The build options given without `sources` are named as unused in the attach response `warning`, as is an attach with neither `sources` nor `manifestDirs` (the C view only; issue #908).
- Put the executable's main source first in `sources`. For a module running under `cobcrun`, pass `adapterConfig.runner: "cobcrun"` with `sources` so translation uses `-C` without the executable wrapper. A module path in `program` (`.dll`, `.so` or `.dylib`) also selects module translation. Otherwise the adapter assumes an executable.
- For generated C frames on attach with a regenerated manifest, the debugger uses the running module's current statement when available. It matches the recorded source by path suffix or unique basename. This works for the newest activation of each program, including a caller stopped at a CALL. Older recursive activations and synthetic PERFORM frames still use the manifest.
- An attach with `sources` translates twice under one timeout. The `-fdump=ALL` pass supplies symbols, storage, paragraphs and the usual line map. A second translation without that flag supplies a plain-build line map. Neither pass builds or changes the running binary. If the second translation fails, attach continues with the first map.
- On GnuCOBOL 3.2, a plain `cobc -x -g` build does not maintain the current statement. When the program reports that condition, the debugger selects the plain-build map for that program for the session. The map is exact if the other build options match. GnuCOBOL 3.1.2 already records statements with `-g`. On 3.2, add `-fsource-location` to record them. With `-ftrace` alone, GnuCOBOL 3.2 records only paragraph entries, so the debugger ignores those headers and estimates the line from the map.
- If CodeLLDB cannot read the statement, the debugger keeps COBOL scopes and estimates the line using the dump map. It retries the read at a later stop. Estimates can drift when compiler options differ. Look in `get_output` for a one-time console warning. A single timeout does not trigger it. For exact mapping, supply `manifestDirs` from the actual build and omit `sources`.
- `manifestDirs` supplies ready `*.cobol-symbols.json` files instead (an earlier source launch's artifact directory, or a matching translation of your own); a manifest regenerated from `sources` outranks a `manifestDirs` entry for the same program. With neither, the session shows the engine's C view and stepping lands on any `.cob`/`.cpy` line.
- cobc is not needed to attach with `manifestDirs`: the shim and the vendored CodeLLDB are all that runs.
- On Windows, the OS can inject a break thread for attach or pause. When this happens, the server anchors the answer on the program thread, returns its `threadId` and names both threads in `note`. `lastStop` keeps the engine’s own thread and description. A DAP client on the mirror sees the original stop. If a mirror client evaluates a data name without a frame ID and the current thread has no COBOL frame, the shim reads up to eight other stacks on demand and evaluates on the first thread with a COBOL frame, naming that thread in the result.
- A batch job is usually paused inside libcob or a `C$SLEEP`/I/O call, a frame with no COBOL source: `get_scopes`, `get_local_variables` and `evaluate_expression` then serve the nearest COBOL program up the stack (the scope names say whose and how far up, `WORKING-STORAGE of PAYROLL (0000-MAIN, 3 frames up)`), so the data division is visible on first contact; `get_stack_trace` shows the COBOL frame's paragraph. Frames CodeLLDB names by symbol (`@…` — libcob, the C runtime or the OS without debug info) carry `unresolvedSource: true` and the `note` says they are native frames, not source maps (issue #816; the mechanism is in the C/C++ guide's inspect step).
- When the client that started the session goes away (the server or the proxy dies), the shim detaches: an attached process is never terminated the way a launched one is.
- `adapterConfig.processCreateCommands` (a `gdb-remote <host>:<port>`, say) makes CodeLLDB debug the process behind those commands instead of the PID; the shim forwards the key unchanged, so the attach answer's message says the commands chose the target instead of naming the PID (its warning names the PID as one that may not be the process debugged), and `set_breakpoint` treats the session as an attach whose target host is not known, as the [C/C++ guide](../cpp/README.md#attach-mode-by-pid) describes (issue #1654). An empty list changes nothing.
- The target is held paused after attach (`stopOnEntry` is a top-level `attach_to_process` parameter and defaults to `true`; pass `false` to resume immediately). That initial stop is reported as `lastStop.reason: "pause"`; on Windows the adapter's own words stay beside it as `rawReason: "exception"` and the `0x80000003` description (issue #817; the mechanism is in the C/C++ guide's attach section).
- Recognised `adapterConfig` keys: `processId`/`pid` (either accepts a positive safe integer as a number or a string of decimal digits), `program` (CodeLLDB's explicit-binary hint; a relative path is resolved against `cwd` before it reaches CodeLLDB), `cwd`, `waitFor`, `manifestDirs`, `engineScopes`, `sources`, `dialect`, `format`, `copybookDirs`, `cobcFlags`, `runtimeChecks`, `forceRebuild`, `initCommands`, `preRunCommands`, `postRunCommands`, `exitCommands`, `targetCreateCommands`, `processCreateCommands`, `expressions`, `sourceMap`, `sourceLanguages`, `relativePathBase`, `breakpointMode`. The manifest keys (`sources` … `forceRebuild`, `manifestDirs`, `engineScopes`, `cwd`) are consumed by the adapter and never appear in the attach request, and are not reported as ignored. Unlisted keys are still forwarded, with a warning naming them.
- The regeneration runs before CodeLLDB is spawned, under the attach's `timeout` (default 30 s) less a margin; a cached translate (unchanged sources and options) is instant, a first one is a cobc run.
- `detach_from_process` asks the adapter to release the target and reports whether it confirmed the detach. On Windows a stopped target is resumed (DAP `continue`) before the detaching `disconnect` — on detach, on `close_debug_session` and on shutdown — and the detach result reports `data.resumedBeforeDetach: true`: the engine is CodeLLDB, whose Windows detach otherwise kills a target whose last resume was a step (issue #763; the mechanism is in the C/C++ guide's attach section).
- **Linux**: `kernel.yama.ptrace_scope=1` (most distros' default) only allows attaching to child processes — `sudo sysctl kernel.yama.ptrace_scope=0`, or run the server with `CAP_SYS_PTRACE`. **Windows**: same-or-higher privilege than the target.
- Measured (M2, Windows/MSYS2 3.2): attaching to `examples/cobol/pause.cob` by PID lands inside the OS sleep under libcob's `C$SLEEP`; `get_stack_trace` shows `PAUSE: 0000-MAIN`, `get_local_variables` reads `WS-TICK` through the walk-up, `evaluate_expression WS-TICK` answers `3` (the server anchors an evaluate that names no frame on the visible COBOL frame; a caller who names the raw libcob frame gets `3 (evaluated in PAUSE: 0000-MAIN …, 6 frames up)`, issue #1010), and `detach_from_process` leaves the job ticking. It goes through the same CodeLLDB attach the C/C++ adapter uses, plus the shim.

## Advanced CodeLLDB Features (pass-through)

Unrecognised launch keys flow through to CodeLLDB, so the [C/C++ guide's table](../cpp/README.md#advanced-codelldb-features-pass-through) applies: `initCommands`/`preRunCommands`/`postRunCommands` (LLDB scripting), `sourceMap`, `targetCreateCommands` (core dumps), `processCreateCommands` (gdbserver/rr), `expressions`. `stdinFile` is itself a `preRunCommands` entry the adapter prepends; your own `preRunCommands` run after it.

A launch treats `processCreateCommands` or `targetCreateCommands` as selecting the target unless its effective value is absent, `undefined`, `null`, an empty string or an empty list. The start or restart warning names the keys, and line context identifies the host file and says the target is not verified to be on this host. Use the target's file and line for breakpoints because the server refuses `statement`, skips the `expectedContent` check with a warning and omits the stale-build warning.

## Debugging Workflow

1. `create_debug_session` with `language: "cobol"`
2. `set_breakpoint` on a PROCEDURE DIVISION line of the `.cob` or `.cpy` file (breakpoints in copybook paragraphs bind and stop with the `.cpy` path as the frame source). Breakpoints in a `modules` entry stay `verified: false` until the module loads, then flip to verified and hit (R13). `statement: "<line text>"` addressing works as for every language
3. `start_debugging` with the source (or executable) path and the launch keys above. The compile happens here; a compile failure is the `start_debugging` error (`COBOL compile failed: …` with cobc's sanitized stderr)
4. Step (`step_over`/`step_into`/`step_out`), `continue_execution`, `pause_execution`
5. Inspect: `get_stack_trace`, `get_scopes`, `get_variables`, `get_local_variables`, `evaluate_expression` (see the next two sections)
6. `get_output` for DISPLAY output; `restart_debugging` rebuilds only when the build key changed
7. `close_debug_session`

### Linux attach validation

The required Docker lane runs both attach forms (`sources` and `manifestDirs`)
against a sibling COBOL process, with `SYS_PTRACE` granted inside the test container.
It checks COBOL scopes while the job sleeps inside libcob, advancing variables after
continue/pause, and process survival after detach. Each case prepares its own binary
and metadata; the supplied-manifest case removes the compiler before attaching.
The host's Yama ptrace setting is not changed.

## What the variables look like

PICTURE text from the compiler listing takes precedence. Without a listing, scaling
`P` positions are reconstructed from the compiler version and storage size. GnuCOBOL
3.1.2 counts leading `P` in its digit metadata; DISPLAY size recovers the stored digits,
but binary/packed leading scaling can be ambiguous. Those items retain their usage and
byte size without a guessed PICTURE until a listing is supplied.

Static root addresses are cached for the process and invalidated on launch, attach,
process and module events, or termination. Variable bytes are refreshed at every stop;
LOCAL-STORAGE, LINKAGE, registers, EXTERNAL and BASED addresses are resolved per frame and stop.

- **Scopes**: `get_scopes` on a COBOL frame returns `WORKING-STORAGE`, `LOCAL-STORAGE` and `LINKAGE` (those present in the program), in that order; `get_local_variables` is their union in declaration order. FILE SECTION records were not measured in this milestone. On a frame that is not COBOL (paused inside libcob or `C$SLEEP`, the runtime-error hook, a C helper) the scopes are the nearest COBOL program's up the stack, named `WORKING-STORAGE of PAYROLL (0000-MAIN, 3 frames up)`, and `get_local_variables` reads them; only a stack with no COBOL program above the frame, or a program without a manifest, is empty with the note `No COBOL data division scopes at this frame (no COBOL program on the stack above it, or no symbol manifest for it).`, with `get_scopes` showing whatever CodeLLDB reports. `engineScopes: true` appends CodeLLDB's scopes to COBOL frames too.
- **Values** are decoded from the raw bytes using the compiler's attribute and rendered in COBOL terms; each variable's `type` is COBOL vocabulary (`PIC S9(5)V99 COMP-3`, `PIC X(20)`, `GROUP (25 bytes)`, `POINTER`):

| Usage | Storage (measured) | Shown as |
|---|---|---|
| DISPLAY numeric `S9(5)V99` | `30 30 31 32 33 34 75` for `-123.45` (trailing ASCII overpunch) | `-123.45` — exactly `scale` fraction digits, `-` only when negative, never `+`. Leading blanks are zero positions; embedded/trailing blanks remain invalid. |
| `COMP` / `BINARY` `S9(9)` | `f8 a4 32 eb` for `-123456789`: big-endian two's complement (`BINARY_SWAP`), default and `-std=ibm` alike | `-123456789` |
| `COMP-5` `S9(9)` | `b1 68 de 3a` for `987654321`: native (little-endian) order | `987654321` |
| `COMP-3` `S9(7)V99` | `00 12 34 56 7d` for `-12345.67`, `00 01 50 00 0c` for `+1500.00` | `-12345.67`; a non-packed byte pattern renders as `<invalid packed: 0x4142434445>` instead of failing the request |
| `COMP-1` / `COMP-2` | IEEE-754 float/double, native order | the float value |
| Alphanumeric `PIC X(n)` | the bytes | `"ALICE               "` — quoted latin1, `"`/`\` escaped, non-printables as `\xNN`, cut at 512 bytes with ` …(+N bytes)` |
| Group item | the concatenated bytes | a quoted preview of at most 64 bytes then ` … (N bytes)`; expands to its subordinate items |
| `OCCURS n` / `OCCURS … DEPENDING ON` | contiguous elements | expands to one child per occurrence; the DEPENDING ON count is read live from the program (the shim decodes it itself — libcob helpers are not callable from LLDB expressions on Windows) |
| `REDEFINES` | shares storage | listed as a sibling of the redefined item, decoded with its own picture |
| Level-88 condition | the parent's bytes against its VALUE list | `true` / `false` (THRU ranges and multiple values included; ZERO/ZEROS/ZEROES also work on COMP-1/COMP-2 parents) |
| `RETURN-CODE` | level 77 in the dump | an ordinary numeric item |

- The sign encoding actually found in storage is recorded (`ascii-overpunch`, `ebcdic-overpunch`, `separate`, `nibble`, `none`) — an EBCDIC-style overpunch in an ASCII program is worth noticing after a data migration.
- Values longer than the server-wide caps are truncated like every language's (`DEBUG_MCP_MAX_VARIABLE_VALUE_CHARS` etc.); the shim's own 512-byte text and 64-byte group previews apply first.

## Expressions (`evaluate_expression`)

Data-names, evaluated against the nearest COBOL frame:

| Expression | Meaning |
|---|---|
| `WS-TOTAL` | a data item |
| `WS-ID OF WS-GROUP`, `WS-ID IN WS-GROUP` | qualification, innermost first, as in COBOL |
| `WS-AMOUNT(3)` | subscript (1-based) |
| `WS-NAME(1:5)` | reference modification `(start:length)` |
| `LENGTH OF WS-NAME` | byte length of the item |
| `ADDRESS OF WS-GROUP` | the item's address |
| `WS-PACKED /hex` | the raw bytes as hex; `/raw` the undecoded bytes, `/addr` the address, `/len` the length |
| `/nat (unsigned long long)(b_24 + 24)` | escape hatch: the rest is a native CodeLLDB (C) expression, resolved in the selected frame — file statics resolve per compilation unit, `b_19`-style LINKAGE parameters and `cob_local_ptr` only in the callee frame (R1). Results are decimal strings |

## Stepping

Stack pages count synthesized PERFORM frames as ordinary frames: `startFrame` and
`levels` apply to the complete COBOL stack. Frame IDs and `totalFrames` stay stable
across pages at one stop, including when the first requested page starts below frame 0.

- **Statement granularity.** Each COBOL statement expands to roughly ten generated-C line-table rows; a raw engine `next` stops on each of them (R11). The shim loops the engine's `next`/`stepIn`/`stepOut` until it reaches a statement the manifest knows (cobc's own per-statement record, copybook statements included) or a paragraph/section header, so `step_over` moves one COBOL statement. A step never completes on the statement it started from: a paragraph header line carries two line-table blocks, and the first step from it reaches the next statement. Without a manifest for the file (a prebuilt binary launched with neither `sources` nor `manifestDirs`), any stop on a `.cob`/`.cbl`/`.cpy` line counts.
- **`step_into` on `CALL`** keeps stepping in until a callee statement: the entry wrapper, `<PROG>_module_init` (3.1.2 only) and the callee's DATA DIVISION VALUE-initialisation lines the engine walks through on the way are stepped past, and LLDB steps over libcob (no debug info) by itself. It lands on the callee's paragraph header or its first statement.
- **`step_out` of the outermost program** stops in the generated C `main` (there is no COBOL statement left to reach); `continue` from there runs the program to its exit. Under `runner: "cobcrun"` there is no such frame — the loader has no debug info to stop in — so `step_out` of the entry program runs the job to completion (`The step did not pause. The program ran to completion (exit code 0).`, issue #1177).
- **`step_over` on an out-of-line `PERFORM` runs the performed range** and stops on the statement after the PERFORM (`PERFORM 1000-INIT` → the next line of `0000-MAIN`, with `1000-INIT`'s effects visible), `PERFORM … TIMES`/`UNTIL`/`VARYING` loops included — one stop after all iterations. The shim reads libcob's PERFORM stack in the program's frame (`frame_ptr - frame_stack`): every `step_over` compares its COBOL landing's depth with the origin's, and a deeper landing — the statement entered a performed range, however it was reached: an IF branch, an inline loop, a copybook — arms an instruction breakpoint on that range's return address (`frame_stack[n].return_address_ptr`), resumes, and walks on from the return; a `PERFORM … TIMES`/`UNTIL`/`VARYING` costs one such cycle per iteration, so a long loop takes a moment (`pause_execution` interrupts it); GnuCOBOL 3.2 attributes an `UNTIL`/`VARYING` loop's test to the PERFORM statement's own line, which the walk from a return does not count as a landing (`examples/cobol/perform.cob` has each shape). A PERFORM that is the last statement of a performed paragraph steps out to the performer's next statement, because the walk after the return follows the program. `step_into` on a PERFORM enters the paragraph. An inline `PERFORM … END-PERFORM` steps into its body like a loop. For programs containing `GO TO`, the shim walks statements while tracking the innermost active PERFORM range, so a direct or computed jump out of that range stops at its actual destination. Compiler label identities and generated-C order distinguish THRU ranges, nested PERFORMs and repeated COPY expansions; the live `perform_through` label disambiguates GCC return blocks whose debug line points at another PERFORM. This path costs more debugger round trips than the return-breakpoint path. Old or ambiguous metadata and unavailable PC information produce an explicit stop at the next COBOL statement instead of running toward a return that may never happen. The stop's description — surfaced directly in the step answer's `note` as well as `lastStop.description` (issue #1182) — says what happened (`stepped over the PERFORM at hello.cob:32`, with the iteration count for a loop).
- **The PERFORM stack is in the stack trace**: under the program's frame, one frame per active PERFORM, innermost first — `HELLO: 0000-MAIN (PERFORM 1000-INIT)` at the PERFORM statement's line, marked `presentationHint: "subtle"`. Scopes and `evaluate_expression` on such a frame read the program's storage (there is one copy, whichever PERFORM is active). The performed range comes from the frame entry's `perform_through` (the `l_<id>` label cobc gave the THRU-end range, recorded in the manifest), and the PERFORM line from the manifest's PERFORM call site for that range — the engine's line table is consulted only to tell apart several PERFORMs of one range, or when a manifest records no call sites (issue #1034: the line table attributes a return address three ways across compilers — the row after the call on MinGW 3.2, a row inside the performed paragraph on 3.1.2, the generated header on Linux 3.2 — so it is not a source on its own). At most 32 entries are shown.
- **`step_out` inside a performed paragraph** runs to the range's return and on to the next statement at a shallower PERFORM depth — the statement after the PERFORM that entered it, or the performer's own return when that PERFORM was its last statement (`returned from 1000-INIT to 0000-MAIN`); a `PERFORM … TIMES` re-entering the paragraph is run through, one cycle per iteration. Outside any PERFORM, `step_out` leaves the program as before.
- **`step_out` from a CALLed program** is one engine `stepOut` (which lands in the caller's generated C at the CALL statement) plus the step loop, so it returns to the caller's **next statement**.
- **Stack traces** show the COBOL frames (`PAUSE: 0000-MAIN` at `pause.cob:12`). The generated-C entry wrapper (`<PROG>`), `main`, the inline `cob_*` runtime checks and every libcob frame are hidden as internals; `get_stack_trace` with `includeInternals: true` shows them.
- **Frame names** show the COBOL program ID and, when known, the paragraph. Frames without a COBOL location keep the engine’s name.

## Runtime errors

Every libcob runtime check (subscript out of bounds, ODO count, reference modification out of range, non-numeric data in a numeric item) calls the exported `cob_runtime_error` right before the program aborts. The adapter exposes that as the exception filter `cobol_runtime_error`, implemented by the shim as a function breakpoint on `cob_runtime_error`:

- `breakOnExceptions` defaults to `"uncaught"` for launch sessions, and `"uncaught"` and `"all"` are the same one filter (COBOL has no catch semantics here); `"none"` disables it. Attach sessions apply no default.
- It needs `runtimeChecks: true` (`cobc --debug`) — without the checks compiled in there is nothing to call. `STOP RUN` never reaches it (a clean program exits 0 with the breakpoint armed).
- The breakpoint is accepted pending and binds when libcob loads (R4). At the stop the frames are `cob_runtime_error ← cob_check_subscript ← cob_check_subscript_inline ← <PROG>_ ← <PROG> ← main`; the runtime frames are internals, so the visible top frame is the offending statement in its paragraph. The shim reads integer, pointer and string arguments using the target ABI (x64 Windows/System V, arm64 Linux/macOS), including spilled stack arguments, and formats the message without calling functions in the debuggee. The stopped event and `exceptionInfo` share the resulting text, such as `"subscript of 'WS-CELL' out of bounds: 5"`. Reads and output are bounded; unsupported conversions/ABIs or unreadable memory produce an explicitly labelled unformatted fallback. For manual inspection, the format string is readable with `/nat (const char*)$rcx` (Windows x64) or `/nat (const char*)$rdi` (Linux x64): `"subscript of '%s' out of bounds: %d"`, `"'%s' (Type: %s) not numeric: '%s'"`.
- `continue_execution` lets libcob print its message and dump and exit 1 — inspect first.
- `examples/cobol/rterror.cob` (subscript 5 of a 3-element table) and `s0c7.cob` (`"ABCDE"` redefined as `COMP-3`, then `ADD`) are the two cases, i.e. the SSRANGE and S0C7 analogues.

## Program output

- `DISPLAY` output arrives in `get_output` (and the `debug://sessions/{id}/output` resource). Linux: CodeLLDB `output` events (`stdout` category, CRLF line ends). Windows: the debuggee inherits the adapter process's stdout, which mcp-debugger captures — the shim lets CodeLLDB inherit its stdio and never writes there itself (R12).
- `ACCEPT … FROM SYSIN`: use `stdinFile`. Without it an ACCEPT reads empty on Windows and blocks forever on Linux.
- Lifecycle after `STOP RUN`: `exited {exitCode}` then `terminated`, as for C/C++.

## Breakpoint conditions

Bare conditions now use COBOL data references by default. Use `RX > 15` or `WS-REC-TYPE = 'R' AND NOT WS-TOTAL < WS-LIMIT` on a line, logpoint, paragraph, section or PROGRAM-ID breakpoint. For generated C or a C symbol, use `/nat b_18[0] == 82` with the buffer from your build. Explicit `/py True` also goes to CodeLLDB. With `dapLaunchArgs.expressions` set to `"native"`, bare conditions go to CodeLLDB too. Prefix engine expressions when setting them before the launch mode is known.

- Compare a data reference to another reference, a signed or unsigned decimal (digits optionally followed by a dot and more digits), or a single- or double-quoted Latin-1 string. Double the enclosing quote to include it. Operators are `=`, `==`, `<>`, `<`, `>`, `<=` and `>=`, and COBOL's `NOT =`, `NOT <` and `NOT >` between the operands (`WS-REC-TYPE NOT = 'R'`). One optional `NOT` before a comparison negates it; with an infix `NOT` as well, the two cancel. A condition outside this grammar is refused at `set_breakpoint` with the forms it accepts. Whitespace-separated `AND` binds tighter than `OR`. Evaluation short-circuits.
- References follow `evaluate_expression`, including `IN` or `OF` qualification, underscores, digit-leading words, subscripts and reference modification. Examples include `WS-RATE(WS-TIER) > 0.02` and `WS-NAME IN WS-REC(1:1) = 'A'`. Names and keywords ignore case. Arithmetic outside subscripts, grouping parentheses, views, functions and figurative constants are unsupported. Write `RX = 0` or `WS-FLAG = ' '` for numeric zero or space-filled text.
- Compare fixed-point numbers exactly, or text in byte order with right-space padding. Validation needs a symbol manifest (provide `sources` or `manifestDirs` for attach). The shim withholds unknown or ambiguous names, groups, whole tables, level 88, PIC N, floats and mixed text/number comparisons. For a prelaunch set, check the launch warning and `list_breakpoints` for unverified entries. A read failure or dynamic index out of range at a hit produces a stop with the reason.
- False hits skip logging and pausing for that target. A pending pause, another matching breakpoint or a step landing can still stop. Stepping over a CALL continues back to the caller after a false hit or logpoint in the callee. The shim stops the engine briefly to read data. In one Linux container review with GnuCOBOL 3.2, a false numeric hit took about 2.4 to 2.7 ms on launch and about 5 ms on attach. On a Windows 11 host on mains power (GnuCOBOL 3.2, CodeLLDB 1.12.3), a false one-comparison hit took about 2 ms on launch (3,000 hits in 9.5 to 10.1 s against 3.1 to 3.8 s with no breakpoint, three runs each) and a false two-comparison `OR` about 2.1 ms (one run); attach was not measured there. Avoid hot lines when timing matters.

## Function breakpoints and logpoints

- **Paragraph, section and PROGRAM-ID breakpoints**: `set_breakpoint {function: "1000-INIT"}` (also `"1000-INIT OF PAYROLL"`, `"PAYROLL:1000-INIT"`, a section name, or a `PROGRAM-ID`). cobc emits paragraphs as C labels, which LLDB cannot bind by name, so the shim resolves the name in the loaded manifests to the range's first statement and sets a source breakpoint there, sent with the file's other breakpoints; the breakpoint keeps its own id and reports `boundLine`/`boundFile`, and a hit on that line names it in `hitBreakpointIds` (next to a line breakpoint on the same line, if any). A bare name found in several programs is refused as ambiguous (qualify it); an unknown name is refused with the programs the manifests hold; a C symbol (`HELLO_`, `cob_runtime_error`) still goes to the engine as a function breakpoint. A paragraph in a `-m` module not yet loaded is reported unverified until the module loads, like any breakpoint there.
- **Logpoints**: `set_breakpoint {file, line, logMessage: "total={WS-TOTAL} idx={WS-IDX}"}`. The `{…}` parts are COBOL data references evaluated the way `evaluate_expression` does (qualification, subscripts, reference modification, 88-levels as `true`/`false`; `{/nat expr}` for a C expression), rendered into `get_output` (console category) each time the line is reached, and the program resumes without a client-visible stop; an unknown name renders as `<unavailable: …>` inline. Each hit costs about 1.7 ms (1,687 µs, up to about 590 hits/s doing nothing else, with no measurable effect on the rest of the function), so keep logpoints off tight loops; see [Logpoints](../tool-reference.md#logpoints) for measurement conditions and what was not measured. The `logMessage` never reaches CodeLLDB — its own `{…}` interpolation aborts the adapter on a COBOL name (measured on 1.11.8). A logpoint on a line that also has a pausing breakpoint logs and pauses; a step that lands on a logpoint line logs and lands there; a `pause_execution` answered on a logpoint line is a pause, not a log. The shim tests COBOL conditions independently on a shared line. CodeLLDB can apply a native condition only when every breakpoint on the line uses it. Otherwise the affected native entries report that their condition was dropped.

## Not supported yet

| Feature | Status |
|---|---|
| Writing variables (`setVariable`, `setExpression`) | Not supported; out of scope for v1 |
| `noDebug: true` | Honoured by the engine: `setBreakpoints` is refused with `Not supported in noDebug mode`, the program runs to exit (R12) |
| SCREEN SECTION, EBCDIC data, CICS/DB2/IMS preprocessors, NATIONAL / DEC64 / DEC128, level-66 RENAMES, `gcobol` (GCC 15) | Out of scope |
| FILE SECTION records as a scope | Not measured in this milestone |

## Docker

The image installs the `gnucobol3` package of its Ubuntu 26.04 base (GnuCOBOL 3.2) alongside g++/OpenJDK/lldb, and preloads the COBOL adapter, so source-file launch compiles in-container (into `.debug-mcp/cobol/` under `/workspace`, or into the container's private state directory when that directory is not the container account's own, as on a mount that reports every directory as open to all) and the manifest is generated there. Prebuilt executables must be Linux-compiled for the image's architecture — a Windows/macOS-built binary mounted in is not debuggable by container LLDB (a binary-format fact, as for C/C++). Attach by PID inside the container needs `--cap-add=SYS_PTRACE` for non-descendant processes. See [Docker support](../docker-support.md).

## Stale builds

A source launch is never reported stale: cobc rebuilds whenever the sources or copybooks change (a content hash, not mtimes), so the adapter's own build, under `.debug-mcp/cobol/` or in the private state directory, is current by construction, and a source saved without a change — newer by mtime, identical by content — is left alone. A prebuilt executable runs as it stands, and the engine binds a breakpoint through its DWARF while the echo comes from the `.cob` on disk. Once `start_debugging` has named such an executable, mcp-debugger compares the two for every program file or copybook (`.cob`, `.cbl`, `.cobol`, `.cpy`) it is asked about: a `set_breakpoint` in a source newer than the executable carries a `warning` naming both files and their mtimes, and `step_*`, `wait_for_stop` and `pause_execution` carry the same sentence as `note` (issue #950). Not covered: `runner: "cobcrun"` (the launched program is GnuCOBOL's loader, not your module) and attach sessions; a dynamically CALLed module's source is compared against the main program's executable, not against its own module; the `start_debugging` answer carries it too when the program is already paused when the launch answers, and `get_stack_trace` when its top frame is in such a file (#951). Rebuild, or pass `forceRebuild: true`, to clear it.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `configuration error: …\default.conf: No such file or directory` | cobc cannot find its dialect configuration (MSYS2 outside its shell) | Set `COB_CONFIG_DIR=<prefix>/share/gnucobol/config`; the adapter does this automatically when cobc is found via `COBC_PATH`, PATH or a known install directory |
| Breakpoint stays `verified: false` with `Resolved locations: 0` and the program runs through | Binary built without `-g`, or on MinGW without `-A -gdwarf-4` (DWARF-5) | Let the adapter compile it, or rebuild with `cobc -g -A "-O0 -gdwarf-4"` |
| `libcob-4.dll not found` / program exits immediately on Windows | GnuCOBOL's `bin` directory is not on the debuggee's PATH | The adapter prepends cobc's `bin` when it finds cobc; otherwise add `<prefix>/bin` to PATH or pass it in `env` |
| Log warns `no COBOL symbol manifest, variables show the engine (C) view only` | Prebuilt executable without `sources`/`manifestDirs`, or `sources` given but cobc missing | Pass `sources` (with cobc installed) or `manifestDirs` |
| `GnuCOBOL (cobc) not found` | cobc not on PATH or in a known directory | Install GnuCOBOL or set `COBC_PATH`; a prebuilt binary still launches without it (engine view only) |
| `DIE has DW_AT_ranges(DW_FORM_sec_offset …) … range extraction failed` (three per launch, Windows) | LLDB parsing MinGW DWARF | Harmless — breakpoints, frames, statics and stepping work |
| `COBOL compile failed: …` | cobc error (the tail of its stderr is in the message) | Fix the source; dialect problems usually mean the wrong `dialect`/`format` |
| `cobol-shim.js not found` | The adapter package was not built | `pnpm --filter @debugmcp/adapter-cobol run build` |
| Breakpoint in a module never verifies | The module has not loaded yet | Normal until the `CALL`; it flips to verified on load (R13). If it never loads, check `COB_LIBRARY_PATH`/`modules` |
| Runtime error never pauses | `runtimeChecks` not set | Pass `runtimeChecks: true` (recompiles with `--debug`) |
| Stop lands on a DATA DIVISION line | VALUE initialisation carries `#line` rows | Step once more |
| `cobc timed out after 180000 ms` | Very large compilation unit | Prebuild with cobc yourself and pass the executable plus `sources` |

## Host validation

PR CI requires the COBOL smoke and logpoint suites on Ubuntu 24.04 with GnuCOBOL
3.1.2, alongside the Docker suite on GnuCOBOL 3.2. The host job checks the compiler
version and rejects missing or skipped COBOL cases. Its `cobol-host-312` artifact
contains the compiler banner and Vitest results.

After `pnpm build`, reproduce the host lane with:

```sh
mkdir -p artifacts/cobol
pnpm exec vitest run --project e2e tests/e2e/mcp-server-smoke-cobol.test.ts tests/e2e/mcp-server-logpoints.test.ts -t 'COBOL|\(cobol\)' --reporter=default --reporter=json --outputFile=artifacts/cobol/host-tests.json
node scripts/check-cobol-e2e-report.mjs artifacts/cobol/host-tests.json
```

## Additional Resources

- [spike-notes.md](spike-notes.md) — the M0 measurements this page is written from
- [GnuCOBOL Programmer's Guide](https://gnucobol.sourceforge.io/HTML/gnucobpg.html) and the [GnuCOBOL project](https://gnucobol.sourceforge.io/)
- [CodeLLDB manual](https://github.com/vadimcn/codelldb/blob/master/MANUAL.md)
- [`examples/cobol/`](../../examples/cobol/README.md) — the fixtures (hello, calls, copybook, dyn, rterror, s0c7, sysin, pause) with lines to break on
- [`skills/debugging/references/cobol.md`](../../skills/debugging/references/cobol.md) — agent-facing quick reference
- [C/C++ guide](../cpp/README.md) — the engine-level behaviour (CodeLLDB) this adapter inherits
- Tracking issue: [#759](https://github.com/debugmcp/mcp-debugger/issues/759)


`stopOnEntry: true` pauses at the primary program's first executable COBOL statement after DECLARATIVES, including an entry statement in a COPY source. The shim arms a private source breakpoint before configuration completes, so it can bind when a `cobcrun` module loads. User breakpoints, pause requests and runtime exceptions retain priority. With missing or ambiguous program metadata, the session reports the limitation and uses the engine's entry stop. `noDebug` and attach keep their existing behavior.
