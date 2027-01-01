# Known Issues

Current user-facing caveats and their workarounds. Contributor notes about running the
CI workflows locally (Act, WSL2) live in
[Local CI/CD Testing with Act](./ACT_LOCAL_CI_TESTING.md).

## Native debugging inside Docker requires Linux-compiled binaries

The Docker image ships CodeLLDB and enables Rust and C/C++ (issue #328), but container LLDB can only debug **Linux-compiled** binaries. Binaries compiled on the host (Windows/macOS, or a mismatched glibc) and mounted into the container have DWARF/symbol data the container's LLDB cannot use — breakpoints won't bind or symbols won't resolve. Either compile inside the container (the image ships `g++`; the cpp adapter's source-file launch does this automatically) or cross-compile for linux-x64. For host-compiled binaries, use a host (stdio/http) deployment where the debugger runs next to the toolchain that produced them.

## The container needs `docker run -i`

The image's default command is `stdio`, so stdin *is* the MCP transport. Once a client has
spoken, stdin EOF means that client is gone and the server exits — which is what lets
`docker run -i --rm ...` clean itself up (issue #633).

Without `-i`, stdin is closed before any client ever speaks. That is the one case the
server deliberately keeps alive (a detached container is a supported deployment), so it
never exits, `--rm` never fires, and every session leaves a stopped container behind.
Always pass `-i` when the container is your MCP server:

```bash
docker run -i --rm -v $(pwd):/workspace debugmcp/mcp-debugger:latest
```

## Attach is not available for every language

`list_supported_languages` reports per-mode availability (`modes.launch` / `modes.attach`)
with reasons. The gaps worth knowing up front:

- **Rust has no attach implementation.** Its adapter factory declares
  `modes: { launch: true, attach: 'none' }`, and `attach_to_process` fails fast with
  `Attach mode is not implemented for '<language>'` before any session state changes.
  Use `start_debugging` to launch the program instead.
- **Go attach is by local PID only.** `attach_to_process` starts a local `dlv dap` and attaches
  it to `processId`; connecting to a headless Delve by `port` is refused by name (#1537).
  Verified on Linux only; see the [Go guide](./go/README.md#attach-to-a-running-go-process).
- **C/C++ attach is attach-by-PID only.** `attach_to_process` requires a numeric
  `processId`; a `host`/`port` target is refused up front, by name — *"'cpp' does not attach
  by port … Its attach_to_process takes: processId"* (the attach addressing contract, #903). On Linux,
  attaching to a process you did not start may also need `kernel.yama.ptrace_scope`
  relaxed. See the [C/C++ guide](./cpp/README.md). The COBOL adapter, which runs the
  same engine behind its DAP shim, has the same PID-only restriction
  ([COBOL guide](./cobol/README.md)).
- **.NET attach is also PID-only.** netcoredbg has no host/port attach, so `processId` is
  required and a `host`/`port` pair is refused by name (#903) — there is no remote-attach form
  of the call. See the [.NET guide](./dotnet/README.md).
- **Dart/Flutter attach is by VM-service URI, never by PID.** `attach_to_process` takes
  `adapterConfig.vmServiceUri` (the `ws://…/<token>=/ws` URI a VM started with
  `--enable-vm-service` prints, or `flutter run --machine`'s `app.debugPort`) or
  `adapterConfig.vmServiceInfoFile` (written by `--write-service-info=<file>`); a
  `processId` is rejected with that hint. A bare `host`/`port` pair is turned into
  `ws://host:port/ws`, which only works for a VM started with
  `--disable-service-auth-codes`. The `dart-test`/`flutter-test` runners refuse attach
  altogether (the SDK test adapters only launch). See the
  [Dart/Flutter guide](./dart/README.md).

Python, Ruby, JavaScript, and Java can attach to a remote target over host/port, and
Dart/Flutter by VM-service URI (reach it through a port mapping, `kubectl port-forward`, or
an SSH tunnel — these debug sockets are unauthenticated, apart from the token in a Dart
VM-service URI).

## Logpoints are rejected by Java, .NET, and Ruby

`set_breakpoint` with `logMessage` is supported by the Python, JavaScript, Go, Rust,
C/C++, COBOL, Dart/Flutter, and mock adapters. On Java, .NET, and Ruby it is a hard error
(`Logpoints (logMessage) not supported by the <language> adapter`) rather than a
silent downgrade: rdbg, for example, accepts `logMessage` and then ignores it, turning
the logpoint into a *pausing* breakpoint — the opposite of what a logpoint promises
(issue #469). On those three languages there is no non-pausing substitute: use a
conditional breakpoint and accept the stop (on Java, `suspendPolicy: "thread"` at least
limits the stop to one thread), or add the logging to the program itself.

## Ruby attach captures no program output

Ruby attach connects straight to a listening `rdbg --open` DAP socket, so there is no
adapter process between mcp-debugger and the target and nothing to capture its stdio.
`get_output` returns nothing for an attached Ruby session — the program's stdout/stderr
stay on whatever terminal (or pod log) started it. Launch mode is unaffected. See the
[Ruby guide](./ruby/README.md).

## Ruby launch sessions do not break on uncaught exceptions by default

Launch sessions default `breakOnExceptions` to `"uncaught"`, so a crashing program pauses
at the crash site instead of terminating. Ruby is the exception: rdbg has no uncaught-only
filter, so Ruby launches default to `"none"`. Pass `breakOnExceptions: "all"` explicitly to
pause on raised exceptions in Ruby — it will also stop on caught ones.

(Attach sessions never apply a language default; their `breakOnExceptions` default is
`"none"` for every language.)

## JavaScript: a step that leaves a function through `finally` is lost

V8 loses a step that leaves a function through a `return` that runs a `finally` first: a
`return` inside `try … finally`, a `return` out of a `for … of` loop, a function with a
`using` declaration, and every async generator (#1161; in `async` functions and generators,
#1174). That is a `step_out` of such a function, or a `step_over` / `step_into` off its last
statement; a step that crosses an `await` first is not lost. Measured on Node 22.23.2, 24.14.1
and 26.9.0 (Node 16.3.0 lands these steps, 16.4.0 and later do not). The step either never
lands, and the program runs on or ends (`pending: true`, or `The step did not pause. The program
ran to completion (exit code 0).`), or, for a `step_over` off the end of a `finally` block, can stop in the next call
of the same function instead of the caller. mcp-debugger does not rescue these steps.

Workaround: set a breakpoint on the line where you expect execution to come back, then
`continue_execution`. The fix is in V8 16.0 (V8 issue 569814973, tracked here as #1173). No
Node release has it yet: it reaches you only through a Node release whose V8 has it. See the
[JavaScript guide](./javascript/README.md).

## Steps the debug engines lose or stop in another call

Several underlying debug engines drop an in-flight step or complete it in a later invocation of
the same function in specific control-flow shapes. When the program runs to exit without pausing,
the step tool answers `"The step did not pause. …"` with `exitCode` (#1177); when it keeps running,
the pending answer notes that engines can drop steps and `wait_for_stop` names the unpaused step
(#1178); when a step stops at an unexpected stack depth or in another call stack, the landing
`note` states what comparing the starting and ending stacks proves (#1180) and `changedVariables`
rebases to full `locals` across `step_out` re-entries (#1183). Measured shapes and workarounds:

- **Python 3.12 and later (`debugpy` 1.8.20 and 1.8.22).** A `step_out` or `step_over` from a
  frame that an exception then leaves (at a `raise`, or on a `finally` line while an exception
  unwinds) never pauses; the program runs on. `step_into` from the same places lands. Workaround
  (measured on Windows and Linux): launch with `"dapLaunchArgs": {"env": {"PYDEVD_USE_SYS_MONITORING": "0"}}`
  to use debugpy's frame tracer. Tracked in #1194.
- **JavaScript (V8, Node 22 to 26).** Beyond the `try … finally` / `for … of` / `using` / async
  generator return loss above (#1161, #1174), a `step_out` at a `throw` lands one frame past the
  catching function, or never pauses when the catching function has only a `finally`; a `step_over`
  off such a `finally` can stop in the function's next call (workaround for the catching shape:
  `step_over` at the `throw` instead; tracked in #1195). Separately, a `step_out` from a callback
  that holds a breakpoint which does not stop there (a false condition or a logpoint) stops in the
  callback's next call (workaround: remove that breakpoint before `step_out`; tracked in #1196).
- **Ruby (`debug` gem 1.7.0+, measured on 1.11.0 and 1.11.1).** A step that reaches a line holding
  a breakpoint that does not stop there (a false condition, or a line reached by a return event)
  is cancelled and the program runs on or stops in a later call (workaround: clear breakpoints in
  the stepped code first; tracked in #1197). A `step_out` or `step_over` at a fiber boundary (an
  `Enumerator` block, `Fiber#resume`, `Enumerator#next`) compares depths across fibers and lands in
  an unrelated frame after more code ran (tracked in #1198). On Ruby 3.4.x (fixed in 4.0.0; 3.3
  unaffected), while a `rescue` or `ensure` body is on the stack, frames beneath it report their
  caller's file and line and omit the outermost frame.
- **Go (`Delve` 1.26.3 and 1.27.2).** A `step_over` or `step_out` on a goroutine ended by
  `runtime.Goexit` (`t.Fatal`, `t.FailNow`, `t.SkipNow`) never stops in its deferred calls
  (workaround: set a breakpoint inside the deferred function; tracked in #1199). By Delve design,
  a `step_out` at a `panic` in a function that recovers in its own deferred closure stops at that
  closure's entry while the panicking function is still on the stack below it.
- **.NET (`netcoredbg` 3.1.3, CoreCLR 8.0).** `step_out` from an async iterator (`IAsyncEnumerable<T>`)
  or an `async ValueTask` method that has awaited (and `step_over` on its closing brace) is refused
  with `0x80004005`; the session stays `paused` (#1179; workaround: set a breakpoint in the
  consumer and `continue_execution`; tracked in #1207). A `step_over` at a `yield return` of an
  async iterator that has already awaited never pauses (workaround: `step_into` from that line
  lands in the consumer's `await foreach`, or set a breakpoint in the loop body; tracked in #1205).
  A `step_over` on a `catch … when (…)` clause can stop inside a callee's `finally` (#1206).
- **Dart (SDK 3.13.4 and 3.13.5 debug adapter).** A `step_over` or `step_out` that meets a logpoint
  or a false-condition breakpoint is dropped when the SDK adapter resumes the isolate without the
  in-flight step (#1201; removing that breakpoint lets the step land). `step_into` on a
  `var x = f();` line stops on the same line at the call token first (workaround: call `step_into`
  a second time to enter `f()`; tracked in #1200).
- **C++ and Rust (`CodeLLDB` 1.11.8 / LLDB 20.1.4 and 1.12.3 / LLDB 22.1.8).** A `step_over` or
  `step_out` whose frame a C++ exception or Rust panic unwinds never pauses, or completes in a
  later call of the same function (workarounds for C++: a breakpoint in the handler or a destructor
  run during unwind, or `breakOnExceptions: "all"`; tracked in #1202). In Rust, `step_over` on an
  `.await` that suspends stops in the awaiting caller before the async function finishes
  (workaround: set a breakpoint on the `.await` line, which also binds to the resume poll). On
  Windows C++, `step_into` an inlined call pauses on the right line with stop reason `exception`
  (`0x80000003`, #1203), and under MinGW `g++` 15.2 a `step_over` off a closing `}` stops a second
  time at the return instruction with an unresolved caller frame (#1204).

## Dart/Flutter: what the SDK debug adapter does differently

The Dart adapter drives the SDK's own `dart debug_adapter` / `flutter debug-adapter`, so
these are the SDK's behaviours — measured in [the spike](./dart/spike-notes.md) against
Dart 3.13 and Flutter 3.47 — and none of them is a session error.

- **The VM steps per token position, so one `step_over` sends several DAP steps.** `next` on
  one line stops at column 16, then 26, then 32 (the `granularity` the adapter accepts is
  ignored). mcp-debugger repeats the step while it lands on the same line in the same frame,
  up to eight times, and the answer says how many it took ("Stepped over in 3 steps"); a
  breakpoint or exception on that line still ends the step at once (#879).
- **A logpoint's `condition` is ignored.** `logMessage` works (interpolated `{expr}` values
  arrive in `get_output` without pausing), but a `condition` on the same breakpoint does not
  gate it — every hit logs. Put the filter in the message, or use a conditional breakpoint.
- **`hitCondition` is accepted and ignored.** The SDK adapter does not advertise
  `supportsHitConditionalBreakpoints`; a hit count neither errors nor takes effect.
- **A paused idle isolate shows an empty stack.** Attach pauses the target by default, and
  an isolate idle in an `await` has nothing on its stack, so `get_stack_trace` is empty (and
  stays empty across retries). Set a breakpoint and `continue_execution` — the stop at the
  breakpoint has a real stack — or pass `stopOnEntry: false` on attach to skip the pause.
- **`flutter test` and `flutter run` sessions end without an exit code.** The Flutter
  adapter sends `terminated` but no `exited` event, so `exitCode` is unknown in
  `list_debug_sessions`; the test results (`✓ name`) are in `get_output`. The Dart CLI
  adapter does report `exited` (255 for an uncaught exception).
- **Attaching to an app on an Android device takes `deviceId` alone, not the other tool's URI.**
  The URI another `flutter run --machine` reports in `app.debugPort` is that tool's own DDS
  proxy; a second tool attaching through it waits on "Connecting to the VM Service is taking
  longer than expected" forever (measured, #882). With `adapterConfig: { runner: "flutter",
  deviceId: "emulator-5554" }` and no URI, `flutter attach` discovers the app through the
  device's log and connects in ~5 s. Desktop apps keep the URI recipe (the tool cannot discover
  them; a desktop `deviceId` without a URI is refused with that hint).
- **On an Android emulator, the first launch after a fresh install may end without a stop.**
  Seen once: the first `flutter run` right after the debug APK was first installed ended with
  "The program ended without reporting an exit code" instead of pausing; the next launch was
  fine. `flutter run` stops and reinstalls the app itself on every launch, so there is nothing
  to do by hand; relaunch. The e2e helper warms the Gradle build and does the first install
  before the timed cases. A cold Gradle build on a fresh machine (minutes) belongs to the first
  build, not to the debugger: the launch answers `pending: true` and `wait_for_stop` collects
  the stop (in slices under your client's request cap — see the Flutter targets section of
  the Dart guide).
- **`flutter run -d web-server` never stops.** That device serves the app for a browser with the Dart
  Debug extension to attach to; without it no isolate ever connects, so breakpoints never bind and the
  launch stays `running`. Use `deviceId: "chrome"` or `"edge"` (headless with
  `toolArgs: ["--web-browser-flag=--headless=new"]`), measured to stop in `build()` in ~23 s.
- **`dart test` fails under `%LOCALAPPDATA%\Temp` with the winget SDK (Windows).**
  package:test spawns its frontend server through a cwd-relative SDK path that does not
  resolve from there (`The system cannot find the file specified … dartaotruntime.exe`).
  Upstream package:test; keep projects out of Temp — Flutter's bundled Dart is unaffected.
- **`integration_test` on an iOS simulator ends with "DAP request 'launch' timed out".** The SDK's
  `flutter debug-adapter --test` answers the launch only once the app is built, installed and its
  VM service connected; on a simulator that takes just over 30 s even with a warm build, which is
  the proxy's launch-request ceiling, so the worker terminates the run (measured on an iMac Pro,
  iPhone Air simulator, #1019). Widget tests, `flutter run` on the simulator and `integration_test`
  on `-d macos` are unaffected. Until the ceiling is raised for device test runs, run the test
  with `flutter test integration_test/<file> -d <udid>` and debug the app side with `flutter run`.
