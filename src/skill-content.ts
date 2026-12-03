/**
 * In-band agent guidance served over MCP.
 *
 * SERVER_INSTRUCTIONS is sent once in the initialize handshake (the MCP
 * `instructions` field); DEBUGGING_WORKFLOW_PROMPT backs the
 * `debugging-workflow` prompt. Both are condensed views of the full agent
 * skill in skills/debugging/ — when editing one, check the other and the
 * skill for drift. The Java loopback recipe is pinned across these surfaces
 * by tests/core/unit/server/server-prompts.test.ts.
 *
 * Both texts are built per addressing mode (issue #271): the
 * DEBUG_MCP_BP_ADDRESSING flag must hide content-addressing features from
 * every surface a client can learn from, instructions included.
 */
import {
  BpAddressingMode,
  DEFAULT_BP_ADDRESSING,
  supportsExpectedContent,
  supportsStatementAnchors
} from './utils/bp-addressing.js';

export function buildServerInstructions(
  mode: BpAddressingMode = DEFAULT_BP_ADDRESSING,
  opts: { redactionEnabled?: boolean; variableAccessMode?: 'open' | 'explicit'; idleWindow?: string } = {}
): string {
  // Only when the operator turned the idle policy on (MCP_DEBUG_SESSION_IDLE_MS;
  // off by default, issue #1025): it ends programs, so the agent must know.
  const idleRule = opts.idleWindow
    ? `
- This server closes a debug session tree that no tool call has named for ${opts.idleWindow} (a launched program is ended, an attached one released and left running); list_debug_sessions shows each session's expiresInMs, any tool call naming the session resets it, and holds it for as long as the call runs.`
    : '';
  // Default matches the runtime default: redaction is on unless the server
  // was started with DEBUG_MCP_NO_REDACT=1 (issue #237).
  const redactionRule = (opts.redactionEnabled ?? true)
    ? `\n- Credential-shaped values (API keys, tokens, private keys) and values of sensitive variable names (password, api_key, ...) render as <redacted:rule-id> placeholders in variable/evaluate/output results — the program's real state is unchanged, only the display is masked. A "redaction" field reports what was masked; the user can disable this by restarting the server with DEBUG_MCP_NO_REDACT=1.`
    : '';
  const variableAccessRule = opts.variableAccessMode === 'explicit'
    ? `\n- This server runs in least-privilege variable access mode (DEBUG_MCP_VARIABLE_ACCESS=explicit): get_variables and get_local_variables require names:["..."] — request only the variables you need (names are exact and case-sensitive; missing ones are listed in notFound). evaluate_expression remains available for targeted reads.`
    : '';
  const expectedContentRule = supportsExpectedContent(mode)
    ? `\n- set_breakpoint accepts expectedContent — pass the text of the target line or a distinctive substring of it (whitespace-trimmed, trailing //- or #-comments ignored); a mismatch fails fast and shows the actual nearby lines, catching off-by-one line numbers before they cause a confusing session. A response reporting "requested line N, bound to line M" means the adapter moved your breakpoint — trust the bound line.`
    : '';
  const statementRule = supportsStatementAnchors(mode)
    ? `\n- Prefer set_breakpoint {statement: "<line text>"} over line numbers: it matches like an Edit-tool old_string (whole line or a distinctive substring — whitespace-trimmed, trailing comments ignored, exact matches win), only lands on a line containing your text (inexact or multi-candidate matches are flagged in the response warning), lists every occurrence on ambiguity (disambiguate with nearLine), and re-resolves across restart_debugging after you edit the file.\n- set_breakpoint {function: "name"} breaks on entry to a symbol with no file or line at all — names survive edits best (Python/Go/Rust/.NET/Java/JavaScript; JS names are dotted runtime paths and functions in lazily-loaded modules bind at the next pause).`
    : '';

  return `mcp-debugger drives real step-through debuggers (Python, JavaScript/TypeScript, Ruby, Rust, Go, Java, .NET, C/C++, COBOL, Dart/Flutter) as MCP tools.

Golden path: create_debug_session -> set_breakpoint (ABSOLUTE file path) -> start_debugging (ABSOLUTE scriptPath; answers paused at a breakpoint reached as the program starts, otherwise pending:true -> wait_for_stop) -> read the answer's snapshot -> step_* or continue_execution (+ wait_for_stop) -> get_output -> close_debug_session (always, even on failure).

Failing test (Python): start_debugging {sessionId, scriptPath: ABSOLUTE test file, testRunner: "pytest", testTarget: "test_name"} — no breakpoint needed; the answer is paused at the failing assert (or the raise site of an exception that escapes the test) with snapshot.exception, frames and locals, and a passing test runs to completion (exit code 0). list_supported_languages shows testRunners per language.

Key rules:
- Every paused answer (start/restart/wait_for_stop/pause/attach and the steps) already carries snapshot {exception?, frames, locals | changedVariables} — the exception message, top frames and the top frame's locals, redacted and capped. A repeated stop in the same frame (stepping, a continue+wait loop over one breakpoint) carries changedVariables instead of locals — {name: {before, after}} for a changed value, {after, new: true} for a variable that appeared, {before, gone: true} for one that left scope ({after} with no flag when the earlier list was cut at its cap, so "new" is not known); an empty {} means the line changed nothing visible. Read it before calling get_stack_trace/get_local_variables; call those (and get_scopes -> get_variables with a variablesReference) only to expand structures, see more frames, or fetch the full list (snapshot.truncation says when there is more). Entry stops carry no snapshot.
- Stepping/evaluation/variable reads require the session to be PAUSED; the stop reason on each pause tells you why it stopped.
- continue_execution returns at once, and a launch, step, pause or attach may answer pending:true when its stop has not arrived yet. Nothing is cancelled — breakpoints stay armed. Call wait_for_stop {sessionId} to block until the session pauses or ends (reports the stop or exitCode, plus outputTail if non-zero with output); a wait that runs out answers pending:true again, so call it again. A session whose program spawned child sessions (Python and JavaScript launches, on by default: dapLaunchArgs subProcess: false or autoAttachChildProcesses: false opts a launch out; a JavaScript attach needs adapterConfig: { autoAttachChildProcesses: true }, whose costs the attach_to_process description states) is waited on as a tree: the answer's sessionId names the session that stopped — use it to inspect — and children lists the rest with their states.
- If a variable entry has a variablesReference, call get_variables with it to expand children.
- Breakpoints may report unverified until the module/class loads — that is normal.
- list_breakpoints shows every breakpoint with its verified state; remove_breakpoint (by id or file+line) and clear_breakpoints take effect immediately, even mid-run — use them to move a bisection window without restarting.${statementRule}${expectedContentRule}
- Logpoints: set_breakpoint with logMessage ("order={orderId}") logs interpolated values to get_output WITHOUT pausing, but each hit costs time (engine-dependent: suits hundreds to low thousands of hits/s, not tight loops; slows the whole function in Python/JS/Dart). Supported: Python, JS/TS, Go, Rust, C/C++, COBOL, Dart/Flutter; refused: Java, .NET, Ruby.
- restart_debugging {sessionId} relaunches with the same config in one call — breakpoints re-apply automatically, output buffer resets (read get_output from since=0). Works after the program exits; not for attach sessions.
- get_output returns buffered debuggee stdout/stderr with a cursor; pass the returned nextSince back as since to read only new output.
- attach_to_process connects to running/remote targets (debugpy --listen, rdbg --open, JVM JDWP), including pods via port-forward. Breakpoint paths resolve on the TARGET's filesystem: use debuggee-side paths, function breakpoints, or a mapping (python: adapterConfig.pathMappings; ruby: localfsMap). Kubernetes recipe + per-language attach presets: docs/kubernetes.md in the repo.
- expose_session {sessionId} returns host/port/token for a read-only IDE mirror of the live session (VS Code launch.json: "debugServer": port + "mirrorToken"); relay these to the human, unexpose_session when done. The IDE observes — execution control stays with you.
- Launch sessions pause at uncaught exceptions by default (breakOnExceptions "uncaught"; Ruby excepted — rdbg has no uncaught filter). Pass "none" to let crashing scripts run to termination; attach applies no default.${redactionRule}${variableAccessRule}${idleRule}

For the full debugging workflow (root-cause discipline, per-language quirks), request the "debugging-workflow" prompt or install the agent skill from skills/debugging/ in the repo.`;
}

export const SERVER_INSTRUCTIONS = buildServerInstructions();

export function buildDebuggingWorkflowPrompt(
  mode: BpAddressingMode = DEFAULT_BP_ADDRESSING
): string {
  const setBreakpointStep = supportsStatementAnchors(mode)
    ? '2. set_breakpoint {sessionId, file: ABSOLUTE path, statement: "<line text or distinctive substring>"} — content addressing beats line numbers (only lands on a line containing your text, weak matches warn; nearLine disambiguates repeats; anchors re-resolve across restart_debugging). Line + expectedContent works too'
    : supportsExpectedContent(mode)
      ? '2. set_breakpoint {sessionId, file: ABSOLUTE path, line} — add expectedContent: "<line text or distinctive substring>" so a stale or off-by-one line number fails fast instead of binding somewhere surprising'
      : '2. set_breakpoint {sessionId, file: ABSOLUTE path, line}';

  return `# Debugging workflow (mcp-debugger)

Prefer the debugger over print-debugging whenever you would need more than one edit-run cycle to see program state.

## Golden path (launch)
1. create_debug_session {language} -> sessionId
${setBreakpointStep}
3. start_debugging {sessionId, scriptPath: ABSOLUTE path} — answers paused when a breakpoint is reached as the program starts; otherwise running with pending:true, and wait_for_stop {sessionId} collects the stop (for a server: send the request first)
4. Read the paused answer's snapshot first: it already carries the exception (type/message), the top frames, and the top frame's locals (redacted, capped — snapshot.truncation says when there is more). Often that is the whole inspection.
5. To go deeper: get_stack_trace {sessionId} for the full stack (use each frame's "id" field; it is adapter-assigned, never assume 0), get_scopes {sessionId, frameId} -> variablesReference per scope, then get_variables {sessionId, scope: variablesReference} or get_local_variables {sessionId} for the full locals
6. evaluate_expression {sessionId, expression}
7. step_over / step_into / step_out / continue_execution, then wait_for_stop {sessionId} to block until the next stop or the exit (continue_execution does not wait). Each landed step's snapshot.changedVariables shows exactly what the executed line changed — no get_local_variables needed between steps
8. get_output {sessionId} — cursor-based; pass the returned nextSince back as since for only-new output
9. close_debug_session {sessionId} — ALWAYS, even after errors

## Root-cause discipline
- State a hypothesis before setting breakpoints.
- Set two breakpoints: last-known-good and first-known-bad; run, inspect, halve the interval (bisection beats line-by-line stepping). Use remove_breakpoint / clear_breakpoints to move the window mid-session, and list_breakpoints to see what is set.
- When you want to watch values without pausing, use a logpoint (set_breakpoint with logMessage "x={x}" -> get_output). Each hit costs time depending on the engine — suits hundreds to low thousands of hits/s, not tight loops (slows the whole function in Python/JS/Dart); Python, JS/TS, Go, Rust, C/C++, COBOL, Dart/Flutter (refused by Java/.NET/Ruby).
- At each pause record what you learned, not just where you are.
- When you find the diverging line, inspect every operand before concluding.
- After fixing, restart_debugging re-runs the same recipe in one call (same config, breakpoints re-applied) to confirm the state changed as predicted.

## Session state rules
- PAUSED is required for stepping, evaluation, and variable reads; RUNNING follows continue_execution.
- pending:true on any answer means the stop has not arrived yet and nothing was cancelled: wait_for_stop blocks until it does.
- Each pause carries a stop reason (breakpoint, step, entry, exception...).
- Variable entries with a variablesReference are containers — expand them with get_variables.
- Breakpoints may verify late (debugpy, JDI defer until load) — not an error.

## Attach / remote
attach_to_process {sessionId, host, port, sourcePaths, adapterConfig}
- Python: target started with "python -m debugpy --listen host:port ..."; map a local checkout onto the debuggee tree with adapterConfig: {pathMappings: [{localRoot, remoteRoot}]}
- Ruby: target started with "rdbg --open --port N ..." (works via kubectl port-forward); localfsMap: "/app:<abs local dir>" maps paths
- JavaScript: host/port of a "node --inspect" target, or processId of a plain local node process (its inspector is opened for you on 9229; pass port too for an --inspect-port target)
- Java: JVM flag -agentlib:jdwp=transport=dt_socket,server=y,address=127.0.0.1:PORT (breakpoints defer until class load); a JVM in a Docker container reached through a published port needs * in place of 127.0.0.1, with -p 127.0.0.1:PORT:PORT; reach another machine through an SSH tunnel. FQCN as "file" needs no source at all
- C/C++ (and other native): attach by PID — attach_to_process {sessionId, processId, adapterConfig: {program: "<binary path>"}}
- COBOL: attach by PID like C/C++; add adapterConfig: {sources: ["<abs .cob>", …]} (the manifest is regenerated by a translate-only cobc -C) or adapterConfig: {manifestDirs: ["<.debug-mcp/cobol/<platform>-<arch>/<name>/<buildKey> dir of the running build>"]} so the shim finds the symbol manifest, or variables show only the engine's C view
- Dart/Flutter: attach to a running VM service — pass adapterConfig.vmServiceUri or vmServiceInfoFile, not a PID (the SDK adapter is spawned locally and connects to the VM service); a Flutter app on an Android device or emulator takes adapterConfig.deviceId alone with no URI (flutter attach discovers it; the app.debugPort URI of another flutter run is that tool's own DDS and never connects)
Breakpoint paths are sent verbatim and resolved on the TARGET's filesystem (host-side existence checks are skipped). Without a mapping, use debuggee-side paths — get_stack_trace shows them — or address by symbol ({function: "name"}), which needs no paths. adapterConfig keys the adapter cannot forward are named in the response's warning.
detach_from_process leaves the target running.
Kubernetes pods (port-forward vs ephemeral sidecar, copy-paste per-language presets): docs/kubernetes.md and examples/kubernetes/attach-presets.md in the mcp-debugger repo.

## IDE mirror (human inspection)
When a human wants to look around in their IDE, expose_session {sessionId} opens a read-only DAP endpoint (127.0.0.1, token-gated) on the live session — even mid-pause. Relay host/port/token with a VS Code launch.json snippet: {"request": "attach", "debugServer": <port>, "mirrorToken": "<token>", "type": <language's debug type>}. The IDE lands on the paused frame and can walk stacks/variables/evaluate; stepping and breakpoints stay yours. unexpose_session closes it.

## Per-language quirks (one-liners)
- Python: expand the "special variables" container; breakpoints verify after module load. A failing test: testRunner "pytest" (+ testTarget) on the test file pauses at the failing assert with the test frame live — a helper's raise site sits above it in the snapshot, pytest.skip() also pauses (one continue), expected exceptions inside pytest.raises never do on Python 3.12+ and pause once on 3.11 and older; a print before the assert reaches get_output only with pytest's report after the run (args ["-s"] for live prints).
- Python stepping: on Python 3.12+ a step_over or step_out where an exception leaves the function never stops (debugpy #2100) and the answer says so; dapLaunchArgs: {env: {PYDEVD_USE_SYS_MONITORING: "0"}} keeps those steps at 6 to 7 times the cost on call-heavy code.
- JavaScript/TS: internals are filtered from stacks; entry pause auto-continues when stopOnEntry=false.
- Ruby: launch always pauses at load then auto-continues; attach sessions capture no stdout (launch streams it) — verify state via evaluate_expression when attached.
- Rust: scriptPath is the source file (adapter resolves the Cargo project); Windows needs the GNU toolchain.
- Go: Delve native DAP; get_local_variables warns when the binary looks optimized (rebuild with -gcflags="all=-N -l" for full locals). A step_over or step_out past runtime.Goexit (so past a failing t.Fatal) does not stop in the deferred calls (Delve #4472); set a breakpoint in the deferred function.
- Java: compile with javac -g; FQCN accepted as breakpoint "file"; hot_reload {classesDir} hot-swaps changed classes (redefine_classes is its deprecated alias); cwd and env are applied to the launched JVM.
- .NET: scriptPath is the compiled .dll; PDBs must be Portable format.
- C/C++: scriptPath is a compiled executable (build with -gdwarf-4 -O0; MinGW's default DWARF-5 breaks LLDB line breakpoints on Windows) or a lone .c/.cpp file (auto-compiled); attach by PID supported; MSVC PDB support is partial.
- COBOL: scriptPath is a .cob/.cbl source (auto-compiled with GnuCOBOL: cobc -g -fdump=ALL, DWARF-4) or a prebuilt executable; dapLaunchArgs {dialect: "ibm", format: "fixed", copybookDirs: [...], runtimeChecks: true, stdinFile: "<file>"}; breakpoints work in copybooks; variables are COBOL-shaped (WORKING-STORAGE / LOCAL-STORAGE / LINKAGE scopes, COMP-3/COMP/DISPLAY decoded, 88-levels as booleans); evaluate_expression takes data-names with OF/IN, subscripts and (start:len); a libcob runtime error (subscript out of bounds, non-numeric data) pauses as an exception before the abort; step_over moves one COBOL statement (step_over on an out-of-line PERFORM runs the performed range and stops on the statement after it, loops included; step_out inside a performed paragraph returns to the statement after its PERFORM; get_stack_trace lists the active PERFORMs as frames).
- Dart/Flutter: scriptPath is a .dart entrypoint; the runner is auto-detected from pubspec (dart / dart-test / flutter / flutter-test) — a program under test/ or integration_test/ runs under the test runner; dapLaunchArgs {deviceId: "<id>"} selects the Flutter device (flutter run -d <id>); attach takes a VM-service URI, not a PID.

## Crash diagnosis
- Launch sessions pause at uncaught exceptions by default with stack + locals live ("none" opts out; "all" also stops on caught raises; Ruby has no uncaught filter so its crashes still terminate). Attach applies no default.
- The paused answer's snapshot.exception carries the class and message up front (secret-redacted), with snapshot.frames and snapshot.locals beside it — usually all you need before evaluate_expression. lastStop.description/text carry the same (redacted in answers); where supported (Python/JS/Java/.NET), lastStop.exceptionInfo adds exceptionId/breakMode/details a moment after the pause. End answers (start_debugging, restart_debugging, wait_for_stop, step_*) carry exitCode when reported, plus outputTail on a non-zero exit with captured output (full output in get_output); list_debug_sessions keeps exitCode.

The full skill (with per-language reference files) lives in skills/debugging/ of the mcp-debugger repo.`;
}

export const DEBUGGING_WORKFLOW_PROMPT = buildDebuggingWorkflowPrompt();
