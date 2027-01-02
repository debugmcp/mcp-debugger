/**
 * tools/list schema builder. Pure: the only inputs are the supported
 * language list and the environment (path wording, addressing-mode and
 * variable-access gating), so the advertised schemas can be built and
 * snapshot-tested without a server.
 */
import { Tool } from '@modelcontextprotocol/server';
import { IEnvironment } from '@debugmcp/shared';
import { isContainerMode } from '../utils/container-path-utils.js';
import {
  getBpAddressingMode,
  supportsExpectedContent,
  supportsLoudSnapping,
  supportsStatementAnchors
} from '../utils/bp-addressing.js';
import { getVariableAccessMode, requiresExplicitNames } from '../utils/variable-access.js';

/*
 * Rules that moved here from the server instructions (issue #1331): a rule
 * about one tool's details lives in that tool's description, which the agent
 * reads when it loads the tool. Each is worded to be true whatever the
 * server's redaction and snapshot switches are, since the descriptions do
 * not vary with them, and each long rule is stated once, in one tool, with a
 * short pointer to it from the others.
 */

/**
 * Secret redaction (issue #237), stated once, in get_variables. The switch
 * accepts 1 or true in any case (redaction-mode.ts) and is read once, at
 * server construction, so a change takes a restart. Every answer that
 * masked a value carries a `redaction` notice.
 */
const REDACTION_RULE =
  ' When redaction is on (the default; starting the server with DEBUG_MCP_NO_REDACT=1 or true turns it off, and a change takes a restart), credential-shaped values (API keys, tokens, private keys) and the values of sensitive names (password, api_key, ...) are shown as <redacted:rule-id>: only the display is masked, the program\'s state is unchanged, and the answer\'s redaction field says what was masked.';

/** The pointer to REDACTION_RULE from the other tools whose answers carry program values. */
const REDACTION_POINTER = ' Values may show as <redacted:rule-id>: see get_variables for the redaction rule.';

/**
 * What an answer at a stop may carry (issues #982, #983, #1140), stated
 * once, in wait_for_stop. Every part is best effort (stop-snapshot.ts): a
 * stop with no frame and no exception has no snapshot; locals are read only
 * when a frame is program code, and the read can fail or time out (the note
 * says so) or come back empty; the locals are those of the first of the top
 * frames that has any (the walk-down of issue #468); a stop answered again
 * shows its locals in full, not a diff with itself. The switch accepts 1 or
 * true in any case (snapshot-mode.ts). wait_for_stop's exception is in its
 * lastStop, not the snapshot, and is what lastStop may include, as the
 * instructions say of every answer (issue #1331). Explicit-names mode
 * withholds the locals, so it has no changedVariables.
 */
function stopSnapshotRule(explicitNames: boolean): string {
  const lead = ' When snapshots are on (the default; DEBUG_MCP_NO_SNAPSHOT=1 or true turns them off), an answer at a stop other than an entry stop may carry snapshot:';
  const exception = ' At an exception stop, lastStop may include the exception\'s type and message.';
  const readFirst = ' Read the snapshot first.';
  if (explicitNames) {
    return `${lead} up to 3 top frames; this server withholds the locals (least-privilege mode), and snapshot.note says so.${exception}${readFirst}`;
  }
  return `${lead} up to 3 top frames and, when they can be read, the capped locals of the first of them that has any; snapshot.truncation says what the caps cut, and snapshot.note, when present, why locals are missing or where they come from.${exception} A later stop in the same frame may carry changedVariables in place of locals: {before, after} changed, {after, new: true} appeared, {before, gone: true} left scope, {after} alone when the earlier list was capped (so not known to be new); {} nothing visible changed.${readFirst}`;
}

/**
 * Where the answers of the tools that point to wait_for_stop for the snapshot
 * (the steps, pause_execution, start_debugging's testRunner) hold the
 * exception: they carry no lastStop, so it is in the snapshot, unlike
 * wait_for_stop's.
 */
const SNAPSHOT_POINTER_CLAUSE = 'what it carries: see wait_for_stop; here it holds an exception\'s type and message, when reported, in snapshot.exception';

/** The pointer to stopSnapshotRule from the other tools whose answer reports a stop. */
const STOP_SNAPSHOT_POINTER = ` Read any snapshot in the answer first (${SNAPSHOT_POINTER_CLAUSE}).`;

/**
 * The tool name space. Compile time: buildToolDefinitions' return type rejects
 * a schema whose name is not in this list, handlers/index.ts must supply a
 * handler for every name and only for these names, and isToolName narrows an
 * incoming tools/call name against it.
 *
 * What the types do NOT enforce is the other direction — that every name here
 * actually has a schema, and in this order. The tool-list snapshot fence
 * (tests/core/unit/server/server-tool-list-snapshot.test.ts) asserts that for
 * every gating mode.
 */
export const TOOL_NAMES = [
  'create_debug_session',
  'list_supported_languages',
  'list_debug_sessions',
  'set_breakpoint',
  'list_breakpoints',
  'remove_breakpoint',
  'clear_breakpoints',
  'start_debugging',
  'restart_debugging',
  'attach_to_process',
  'detach_from_process',
  'expose_session',
  'unexpose_session',
  'close_debug_session',
  'step_over',
  'step_into',
  'step_out',
  'continue_execution',
  'wait_for_stop',
  'pause_execution',
  'list_threads',
  'get_variables',
  'get_local_variables',
  'get_stack_trace',
  'get_scopes',
  'evaluate_expression',
  'get_source_context',
  'get_output',
  'hot_reload',
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

const TOOL_NAME_SET: ReadonlySet<string> = new Set(TOOL_NAMES);

/** Narrow an incoming tools/call name to the advertised set. */
export function isToolName(name: string): name is ToolName {
  return TOOL_NAME_SET.has(name);
}

/**
 * Former tool names still accepted at the tools/call boundary, resolved to the tool that
 * replaced them and answered with a deprecation warning; not advertised by tools/list. Gone at
 * 1.0 (the tool-schema freeze). `redefine_classes` became `hot_reload` (issue #876).
 */
export const TOOL_ALIASES: Readonly<Record<string, ToolName>> = Object.freeze({
  redefine_classes: 'hot_reload',
});

/** A tools/list entry, with its name constrained to the advertised set. */
export type ToolDefinition = Tool & { name: ToolName };

export function getPathDescription(environment: IEnvironment, parameterName: string): string {
  if (isContainerMode(environment)) {
    return `Path to the ${parameterName}. Use paths relative to the project root (e.g., examples/python/script.py). The server resolves these against the workspace mount.`;
  }
  if (parameterName === 'script') {
    return `Path to the script to debug. Use absolute paths or paths relative to your current working directory`;
  }
  return `Path to the ${parameterName}. Use absolute paths or paths relative to your current working directory`;
}

export interface BuildToolDefinitionsOptions {
  /** Languages advertised in create_debug_session.language.enum */
  supportedLanguages: string[];
  environment: IEnvironment;
}

export function buildToolDefinitions(options: BuildToolDefinitionsOptions): ToolDefinition[] {
  const { supportedLanguages, environment } = options;

  // Generate dynamic descriptions for path parameters
  const fileDescription = getPathDescription(environment, 'source file');
  const scriptPathDescription = getPathDescription(environment, 'script');

  // Addressing-mode-gated set_breakpoint params (issue #271): a server
  // restricted to line mode must not advertise content-addressing at all.
  const bpMode = getBpAddressingMode(environment);
  const setBreakpointExtraProps: Record<string, unknown> = {};
  let setBreakpointRequired = ['sessionId', 'file', 'line'];
  if (supportsExpectedContent(bpMode)) {
    setBreakpointExtraProps.expectedContent = {
      type: 'string',
      description: 'Optional assertion: text you expect on the target line — a distinctive substring is enough (leading/trailing whitespace and trailing //- or #-comments are ignored). If it does not match, the breakpoint is NOT set and the error shows the actual content of that line and its neighbors — use this to catch stale or off-by-one line numbers before they cause confusing behavior'
    };
  }
  if (supportsStatementAnchors(bpMode)) {
    setBreakpointExtraProps.statement = {
      type: 'string',
      description: 'Address by content instead of line number: the text of the target line, like an Edit-tool match — a distinctive substring is enough (leading/trailing whitespace and trailing //- or #-comments are ignored; an exact whole-line match always wins over substring matches). Preferred over line — it can only land on a line containing your text (an inexact or multi-candidate match adds a warning to the response) and survives file edits across restart_debugging. If the text appears on multiple lines, the error lists every match; add nearLine to pick one. Provide statement OR line, not both'
    };
    setBreakpointExtraProps.nearLine = {
      type: 'number',
      description: 'With statement only: when the statement text appears on multiple lines, bind to the match closest to this line'
    };
    setBreakpointExtraProps.function = {
      type: 'string',
      description: 'Address by symbol name instead of file location: break on entry to this function/method (DAP function breakpoint). No file or line needed — names survive edits better than both. Composes with condition only. Supported by Python, Go, Rust, C/C++, .NET, Java, JavaScript and COBOL (paragraph, section or PROGRAM-ID names, e.g. "1000-INIT" or "1000-INIT OF PAYROLL") adapters; not by Ruby (rdbg ignores the request) or Dart (the SDK adapters have no function breakpoints). JavaScript names are dotted runtime paths (e.g. "handler" or "obj.method") bound to the current function value: top-level function declarations of the main module bind at launch; functions in modules loaded later bind at the next pause'
    };
    setBreakpointRequired = ['sessionId'];
  }

  // Least-privilege gating (issue #237): in explicit mode the names
  // filter is required, and the schema must say so.
  const varAccessExplicit = requiresExplicitNames(getVariableAccessMode(environment));
  const namesProp = {
    type: 'array',
    items: { type: 'string' },
    description: 'Only return variables with these exact names (case-sensitive). Requested names missing from the scope are listed in the response\'s notFound.' +
      (varAccessExplicit ? ' Required: this server runs in least-privilege mode (DEBUG_MCP_VARIABLE_ACCESS=explicit) — unfiltered scope dumps are disabled.' : '')
  };
  const getVariablesRequired = varAccessExplicit ? ['sessionId', 'scope', 'names'] : ['sessionId', 'scope'];
  const getLocalVariablesRequired = varAccessExplicit ? ['sessionId', 'names'] : ['sessionId'];

  // Loud snapping (issue #271) runs outside line mode only, as the answer's
  // "requested line N, bound to line M" does.
  const snapSentence = supportsLoudSnapping(bpMode)
    ? ' An answer saying "requested line N, bound to line M" means the debugger moved the breakpoint: it stops at the bound line.'
    : '';
  // Content addressing applies only where this host reads the debuggee's source
  // (issue #1326); gated by bpMode (#271) so restricted modes hide features
  // they do not serve.
  const addressingScopeSentence = supportsStatementAnchors(bpMode)
    ? ' statement and expectedContent are checked against readable files for targets verified to be on this host. If the target is not verified to be on this host, the attach path cannot be resolved here, or file names a class, pass file and the target\'s own line: expectedContent is then skipped with a warning, and statement is refused.'
    : supportsExpectedContent(bpMode)
      ? ' expectedContent is checked against readable files for targets verified to be on this host. If the target is not verified to be on this host, the attach path cannot be resolved here, or file names a class, pass file and the target\'s own line: expectedContent is then skipped with a warning.'
      : '';
  // Breakpoints resolve on the target's filesystem in an attach; a function
  // breakpoint needs no path, but it is named only where the mode serves it.
  const attachPathForms = supportsStatementAnchors(bpMode)
    ? 'use the paths the target sees (get_stack_trace shows them), function breakpoints, or a mapping'
    : 'use the paths the target sees (get_stack_trace shows them) or a mapping';

  return [
    { name: 'create_debug_session', description: 'Create a new debugging session. Passing port, processId or an adapterConfig target for this language attaches in the same call with every argument attach_to_process takes. A bare host does not trigger attach. Omit targets for launch mode. Attaching requests a pause by default (stopOnEntry, see attach_to_process); the answer\'s state and warning say whether one was requested and whether it landed', inputSchema: { type: 'object', properties: { language: { type: 'string', enum: supportedLanguages, description: 'Programming language for debugging' }, name: { type: 'string', description: 'Optional session name' }, executablePath: {type: 'string', description: 'Path to language executable (optional, will auto-detect if not provided)'}, host: { type: 'string', description: 'Attach mode only: host to attach to (the adapter defaults it, usually 127.0.0.1). Does not trigger attach mode by itself' }, port: { type: 'number', description: 'Debug port to attach to (triggers attach mode)' }, processId: { type: ['number', 'string'], description: 'Process ID for local attach, language-specific (triggers attach mode)' }, sourcePaths: { type: 'array', items: { type: 'string' }, description: 'Attach mode only: source paths for code mapping' }, justMyCode: { type: 'boolean', description: 'Attach mode only: only debug user code (skip library code)' }, breakOnExceptions: { type: 'string', enum: ['uncaught', 'all', 'none'], description: 'Attach mode only: break when exceptions are thrown: "uncaught" pauses at uncaught exceptions at the crash site; "all" also pauses on caught/raised exceptions (language-dependent). Default "none" — attach sessions never apply a language default (unlike launch)' }, stopOnEntry: { type: 'boolean', description: 'Attach mode only: same as attach_to_process.stopOnEntry — omitted means true, a pause is requested after attach (it can land late, reported as pending:true). Pass false to attach to a live service without stopping it' }, timeout: { type: 'number', description: 'Attach mode only: connection timeout in milliseconds, forwarded as-is; js-debug honours it (its own default is 10 s) and COBOL uses it as its manifest-build budget, the other adapters ignore it. A value longer than verifyTimeout means the verify deadline is what you hit' }, verifyTimeout: { type: 'number', description: 'Attach mode only: how long to wait (ms) for the debugger to report at least one thread after attaching before failing the attach (default: 20000, max: 600000)' }, adapterConfig: { type: 'object', description: 'Attach mode only: adapter-specific attach configuration merged into the attach config (see attach_to_process). A supported processId, port or declared target alias triggers attach. Host aliases alone and keys shared with launch (port or attachSimplePort on some adapters) keep launch mode. Pass port at the top level to attach. Launch mode warns about all unused adapterConfig keys. Pass launch options in start_debugging.adapterLaunchConfig', additionalProperties: true } }, required: ['language'] } },
    { name: 'list_supported_languages', description: 'List all supported debugging languages with metadata', inputSchema: { type: 'object', properties: {} } },
    { name: 'list_debug_sessions', description: 'List all active debugging sessions. State "unknown" means a resume was unconfirmed. Use pause_execution or wait_for_stop before inspection. Paused sessions include lastStop with the reason for the most recent stop (e.g. "breakpoint" vs "exception")', inputSchema: { type: 'object', properties: {} } },
    { name: 'set_breakpoint', description: `Set a breakpoint. Setting breakpoints on non-executable lines (structural, declarative) may lead to unexpected behavior. A breakpoint can answer verified: false before the launch, or until the module or class holding its line is loaded; that is normal.${addressingScopeSentence}${snapSentence}`, inputSchema: { type: 'object', properties: { sessionId: { type: 'string' }, file: { type: 'string', description: 'Path to the source file or Java FQCN. For Java, passing a fully-qualified class name (e.g. "com.example.MyClass" or "com.example.Outer$Inner") is preferred — it works reliably with all classloaders including custom classloaders. Alternatively, use absolute file paths.' }, line: { type: 'number', description: 'Line number where to set breakpoint. Executable statements (assignments, function calls, conditionals, returns) work best. Structural lines (function/class definitions), declarative lines (imports), or non-executable lines (comments, blank lines) may cause unexpected stepping behavior' }, ...setBreakpointExtraProps, condition: { type: 'string', description: 'Optional expression: only break (or log) when it evaluates truthy' }, logMessage: { type: 'string', description: 'Create a logpoint: instead of pausing, log this message when the line is hit. Expressions in {curly braces} are interpolated (e.g. "order={orderId} total={total}"). A field is an expression in the program\'s language. For Python, f-string field syntax ({x!r}, {total:.2f}, {x=}) is accepted where the server checked the message on the program\'s own interpreter, which is a launched session: the answer then shows logMessageSent, what debugpy received, and logMessageCheck, what was found. Elsewhere the message goes to debugpy as written, which evaluates each field as a plain expression, and the answer says it was not checked. debugpy\'s own reading wins whenever it can run the message: {{x}} is a set and %% is %. For Rust and C/C++ (CodeLLDB), fields use CodeLLDB\'s {expr} and {expr,fmt} syntax (fmt: c, h, x, o, d, b, f, p, u, s, y, Y, [N]; plus /py expr, and /nat expr on C/C++): colon format specs ({result:?}, {x:#x}), {{x}}, empty {}, and bare calls under Simple mode panic CodeLLDB 1.12.3 and are refused up front with a working form. Messages arrive in get_output without pausing, but each hit costs time (11.7 µs in Python to 4.9 ms in Dart), so logpoints are not for tight loops; and in Python, JavaScript and Dart a function that holds a line breakpoint of any kind, a logpoint included, runs slower as a whole while it holds it. Supported by the Python, JavaScript, Go, Rust, C/C++, COBOL ({WS-NAME} data references), Dart and mock adapters; not by Java, .NET, or Ruby' }, suspendPolicy: { type: 'string', enum: ['all', 'thread'], description: 'Suspend policy when breakpoint is hit: "all" suspends all threads (default), "thread" only suspends the event thread. Only supported by the Java/JDI adapter.' } }, required: setBreakpointRequired } },
    { name: 'list_breakpoints', description: 'List all breakpoints in a session with their verified state and adapter-assigned ids. Session-global function breakpoints appear separately as functionBreakpoints (omitted when filtering by file). Works before launch (queued, verified=false), while running, paused or in state "unknown", and after the program exits', inputSchema: { type: 'object', properties: { sessionId: { type: 'string' }, file: { type: 'string', description: 'Optional: only list breakpoints in this file' } }, required: ['sessionId'] } },
    { name: 'remove_breakpoint', description: 'Remove a breakpoint by breakpointId (returned by set_breakpoint / list_breakpoints), by function name, or by file + line (removes all breakpoints at that location). Takes effect immediately while the program is running, paused or in state "unknown"; also works after the program exits, before a relaunch', inputSchema: { type: 'object', properties: { sessionId: { type: 'string' }, breakpointId: { type: 'string', description: 'Breakpoint id from set_breakpoint or list_breakpoints. Takes precedence over file + line' }, function: { type: 'string', description: 'Alternative addressing: remove all function breakpoints with this symbol name. Applies the same per-language rewrite as set_breakpoint (e.g. a bare Go "main" matches the stored "main.main"); the response reports the effective name as functionName and, when rewritten, the original as requestedName' }, file: { type: 'string', description: 'Alternative addressing: source file path (use together with line)' }, line: { type: 'number', description: 'Alternative addressing: line number (use together with file)' } }, required: ['sessionId'] } },
    { name: 'clear_breakpoints', description: 'Remove all breakpoints in a session, or all breakpoints in one file. Clearing zero breakpoints is success. Takes effect immediately while the program is running, paused or in state "unknown"', inputSchema: { type: 'object', properties: { sessionId: { type: 'string' }, file: { type: 'string', description: 'Optional: only clear breakpoints in this file' } }, required: ['sessionId'] } },
    { name: 'start_debugging', description: 'Start debugging a script. Answers when the launched program stops, when it ends, or after a short hold — whichever comes first, and the same way in every language: "paused" with a reason and, as wait_for_stop answers a stop, the location and its source context when the stop has a frame, and any note (a breakpoint reached as the program starts is answered here), "stopped" with the exit code, or "running" with pending:true when the program has not stopped yet; the message says what is armed. The hold is not a limit on the program — nothing is cancelled when it passes and breakpoints stay armed: call wait_for_stop to block until the program stops or ends (for a server, after sending the request that reaches your breakpoint). A stopOnEntry launch is answered at its entry stop', inputSchema: {
        type: 'object', 
        properties: { 
          sessionId: { type: 'string' }, 
          scriptPath: { type: 'string', description: scriptPathDescription }, 
          args: { type: 'array', items: { type: 'string' } }, 
          dapLaunchArgs: {
            type: 'object',
            description: 'DAP launch arguments. Beyond the three below, adapter keys pass through (program, cwd, env, …). Python: module runs `python -m <module>` instead of scriptPath (the pytest shape: module "pytest", args [<test file>::<test>, "-x"]) and code runs a code string; scriptPath then only names the file the launch is about, and cwd — which `python -m` puts on sys.path — defaults to the directory above the top-most package containing scriptPath',
            properties: {
              stopOnEntry: { type: 'boolean', description: 'Pause at the first line before running. Default false — the opposite of attach, where it defaults to true' },
              justMyCode: { type: 'boolean', description: 'Only debug user code (default true). JavaScript launch: true skips node_modules and Node internals when stepping (step_into follows a call through them into your own code when its walk reaches it within 512 engine steps, or else steps out and says so; no time bound, so a step lands in the same place on every host, and a long walk where an engine step is slow answers pending first, saying it is walking); false lands every step where the engine lands, inside dependencies and Node internals. A pause lands where the program is either way' },
              noDebug: { type: 'boolean', description: 'DAP\'s launch-without-debugging flag (default false). Where the adapter honours it (js-debug, debugpy, Delve, CodeLLDB and the Dart SDK adapters) no breakpoint binds, no exception filter arms, no entry stop lands and no breakpoint, exception or entry stop ever arrives (a pause may still land where the runtime allows one) — the response warns when breakpoints, an explicit breakOnExceptions or stopOnEntry are set alongside it, and while the launch runs the session reports debuggerDisabled and every later surface says the debugger is off. rdbg, netcoredbg and the Java bridge ignore the flag, and the rust launch never forwards it: their debugger stays on and the response says so' }
            },
            additionalProperties: true
          },
          dryRunSpawn: {
            type: 'boolean',
            description: 'Check the launch without starting anything: resolves the adapter and the program (compiling a source-file program where the language needs it), runs the launch transform, and answers with the adapter command the launch would run plus any configuration warnings. The session is left exactly as it was: the answer\'s state is the session\'s current state, a running or paused program keeps running, and the previous run\'s output, exit code and last stop stay readable. Not available for attach-shaped configs'
          },
          breakOnExceptions: { type: 'string', enum: ['uncaught', 'all', 'none'], description: 'Break when exceptions are thrown: "uncaught" pauses at uncaught exceptions at the crash site instead of terminating the session; "all" also pauses on caught/raised exceptions (language-dependent). Launch sessions default to "uncaught" (Ruby is the exception — rdbg has no uncaught-only filter, so it stays "none"); pass "none" to opt out and let crashing scripts run to termination. On Windows a C/C++ program still ends at an uncaught exception: CodeLLDB reports no stop there' },
          testRunner: {
            type: 'string',
            description: 'Run scriptPath under a test runner the language declares a preset for (list_supported_languages shows testRunners per language; python: "pytest"). The preset builds the launch — for pytest: python -m pytest <scriptPath>[::testTarget] -x, run from pytest\'s rootdir (the nearest pytest.ini, pyproject.toml with a [tool.pytest.ini_options] table, tox.ini or setup.cfg with a pytest section above the file, else setup.py), with pytest-xdist and pytest-cov turned off — -p no:<plugin>, or the plugin\'s inert switch (-n0 / --no-cov) when the project\'s own addopts turns it on — unless your args ask for them, and the debugger armed to pause on the first failing assert or escaping exception with the test frame live (uncaught + userUnhandled). At that stop the answer\'s snapshot, when there is one, is the autopsy (' + SNAPSHOT_POINTER_CLAUSE + '). The same filters can also pause at an exception that is handled after all, so a passing test can pause too: where an exception leaves one of the program\'s frames into generated or library code although a frame further down handles it (a raise in a dataclass\'s __post_init__, or an attrs post-init or validator, inside pytest.raises is the common case), at pytest.skip(), and, where pydevd traces frames (Python 3.11 and older, or debugpy before 1.8.6), at an exception pytest.raises expects. continue_execution goes on; breakOnExceptions: "none" turns off every exception stop, the failing test\'s included. Your args are appended as pytest arguments. An undeclared runner is refused by name before anything starts'
          },
          testTarget: {
            type: 'string',
            description: 'With testRunner: the test inside scriptPath to run — "test_name", "Class::test_name", "test_name[param]" — or a full node id of that file. Omit to run the whole file'
          },
          adapterLaunchConfig: {
            type: 'object',
            description: 'Optional adapter-specific launch configuration overrides',
            additionalProperties: true
          }
        },
        required: ['sessionId', 'scriptPath']
      }
    },
    { name: 'restart_debugging', description: 'Restart the debuggee: terminate the current program (if still running) and relaunch it with the same configuration as the last start_debugging. All current breakpoints are re-applied automatically. The get_output buffer starts fresh — read from since=0 after a restart. A Flutter session hot-restarts in place instead, an attached one included: same process, output buffer kept, and the answer carries hotRestart: true. Works while running, paused, in state "unknown", or after the program has exited. Not available for sessions never launched, or for attach sessions of the other adapters (detach and re-attach). Answers like start_debugging, including "running" with pending:true when the relaunch has not stopped within the same short hold (then call wait_for_stop)', inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } }, required: ['sessionId'] } },
    { name: 'attach_to_process', description: `Attach to a running process for debugging. After the handshake the target is verified by polling for threads; if none are reported within verifyTimeout (~20s default) the attach fails and the proxy is torn down. A debugger that lists no threads while the target runs (CodeLLDB: C/C++, COBOL; Delve: Go) is verified instead by its answer that the target runs, once it has accepted the attach. When a requested post-attach pause is accepted but no stopped event arrives within its bounded wait, returns state "running" with pending:true; the late event alone changes the session to "paused" — call wait_for_stop to block until it does. The target is started under its debugger or named by processId: Python python -m debugpy --listen <host:port>; Ruby rdbg --open --port <N>; Node.js node --inspect (host, port), or a local node process by processId; Java -agentlib:jdwp=transport=dt_socket,server=y,address=127.0.0.1:<port> (a JVM in a Docker container reached through a published port needs * in place of 127.0.0.1, with -p 127.0.0.1:<port>:<port>); Go by processId (local Delve); C/C++, COBOL and .NET by processId; Dart and Flutter a VM service (adapterConfig.vmServiceUri or vmServiceInfoFile; a Flutter app on an Android device: adapterConfig.deviceId). list_supported_languages shows each language's forms (attachBy). Breakpoint paths are resolved on the target's filesystem: ${attachPathForms} (Python: adapterConfig.pathMappings [{localRoot, remoteRoot}]; Ruby: adapterConfig.localfsMap "<target dir>:<local dir>"). Kubernetes pods (port-forward or an ephemeral sidecar, per-language presets): docs/kubernetes.md in the mcp-debugger repo`, inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Debug session ID' },
          port: { type: 'number', description: 'Debug port to attach to' },
          host: { type: 'string', description: 'Host to attach to; the adapter defaults it, usually 127.0.0.1' },
          processId: { type: ['number', 'string'], description: 'Process ID (for local attach, language-specific)' },
          timeout: { type: 'number', description: 'Connection timeout in milliseconds, forwarded as-is; js-debug honours it (its own default is 10 s) and COBOL uses it as its manifest-build budget, the other adapters ignore it. A value longer than verifyTimeout means the verify deadline is what you hit' },
          verifyTimeout: { type: 'number', description: 'How long to wait (ms) for the debugger to report at least one thread after attaching before failing the attach (default: 20000, max: 600000). Decrease for fast failure-by-design probes; increase for targets that are exceptionally slow to become debuggable' },
          sourcePaths: { type: 'array', items: { type: 'string' }, description: 'Source paths for code mapping' },
          stopOnEntry: { type: 'boolean', description: 'Request a pause after attaching. Default true when omitted (thread verification, then a pause request, which is not sent when the target has not answered the breakpoint request — the warning says so; if the stop lands after the response you get pending:true and the target still freezes on its next dispatch). Pass false to attach without stopping — required when attaching to a live service' },
          justMyCode: { type: 'boolean', description: 'Only debug user code (skip library code)' },
          breakOnExceptions: { type: 'string', enum: ['uncaught', 'all', 'none'], description: 'Break when exceptions are thrown: "uncaught" pauses at uncaught exceptions at the crash site; "all" also pauses on caught/raised exceptions (language-dependent). Default "none" — attach sessions never apply a language default (unlike launch)' },
          adapterConfig: { type: 'object', description: 'Adapter-specific attach configuration merged into the attach config before the adapter transforms it (e.g. C/C++/LLDB: program — the binary path for symbol resolution when /proc/<pid>/maps paths are not openable, as in a kubectl-debug ephemeral container — or initCommands like "settings set target.exec-search-paths /proc/<pid>/root"). Reserved keys request/__attachMode are ignored; set stopOnEntry via the top-level parameter. Keys the adapter does not recognize are still forwarded to the debugger and named in the response warning — a near-miss of a supported key gets a did-you-mean suggestion. js-debug pins its attach orchestration keys (address/port/continueOnAttach/attachExistingChildren) over caller values. JavaScript: by default an attach does not debug the processes the target starts afterwards. adapterConfig: { autoAttachChildProcesses: true } debugs them as child sessions for a target reached through a local endpoint. Child processes must be able to connect to a socket the debugger creates with its own umask. In practice this means the same user, root, or a shared group with a group-writable socket (umask 002). On Linux the server refuses the option for a different non-root UID when the umask removes group and other write. For a forwarded port it checks only the local listener. If the debugger and forwarder run as the same user but the target runs as another user, the option is applied and children without socket access wait indefinitely. It leaves the option enabled when ownership is unknown, including remote endpoints, macOS and Windows. Children without access can wait indefinitely. Enabling it changes the target: each process the target starts from then on is made to load a file from this server (through NODE_OPTIONS) and to wait at startup until the debugger has attached to it. So such a process can fail to start if the target cannot load this server\'s file (for example, through a localhost port forward), starts late when the target forks faster than the debugger attaches, and can be left waiting if it is forked during a detach (#1286).', additionalProperties: true }
        },
        required: ['sessionId']
      }
    },
    { name: 'detach_from_process', description: 'Detach from a process the session attached to, asking the debugger to release it; the answer\'s released means the adapter confirmed the detach, processEnded means an exit was observed. A plain detach from a launched program is refused (use close_debug_session, or terminateProcess: true)', inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Debug session ID' },
          terminateProcess: { type: 'boolean', description: 'Whether to request termination on detach (default: false)' }
        },
        required: ['sessionId']
      }
    },
    { name: 'expose_session', description: 'Expose a debug session as a read-only DAP mirror endpoint on 127.0.0.1 so an IDE (e.g. VS Code) can attach as a second debug client and inspect live state: threads, stack, scopes, variables, evaluate. Returns host, port, and a session token the IDE must include as "mirrorToken" in its attach configuration. The mirror never drives execution — continue/step/pause and breakpoint changes are rejected; control stays with this MCP session. Requires an active session (launched or attached); works while running, paused or in state "unknown". Calling it again returns the same endpoint. The endpoint closes on unexpose_session, close_debug_session, restart, or debuggee exit. Relay host, port and token to the person who will look: in VS Code, a launch.json attach configuration with "debugServer": <port>, "mirrorToken": "<token>" and the language\'s debug type. Call unexpose_session when they are done', inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } }, required: ['sessionId'] } },
    { name: 'unexpose_session', description: 'Close a session\'s DAP mirror endpoint and disconnect any attached IDE clients. Succeeds as a no-op if the session is not exposed', inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } }, required: ['sessionId'] } },
    { name: 'close_debug_session', description: 'Close a debugging session, with its child sessions. The debugger is asked to end a program the session launched, and to detach from a process it attached to and leave it running. The answer reports the request and what the adapter confirmed. released confirms a detach, processEnded an observed program exit. A detach does not establish whether the process still runs. Close every session when done, even after a failure', inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } }, required: ['sessionId'] } },
    { name: 'step_over', description: 'Step over the current line. Allowed from paused or unknown. An unanswered step returns pending:true with state "unknown" at grace expiry. Waits briefly for the program to stop; if the step is still executing after ~5s (e.g. stepping over a long-running call), returns success with state "running" and pending:true — the step is still in effect and the session becomes "paused" when it completes (call wait_for_stop to block until then, or pause_execution to interrupt).' + STOP_SNAPSHOT_POINTER, inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } }, required: ['sessionId'] } },
    { name: 'step_into', description: 'Step into the current call. Allowed from paused or unknown. An unanswered step returns pending:true with state "unknown" at grace expiry. Waits briefly for the program to stop; if the step is still executing after ~5s, returns success with state "running" and pending:true — the session becomes "paused" when the step completes (call wait_for_stop to block until then).' + STOP_SNAPSHOT_POINTER, inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } }, required: ['sessionId'] } },
    { name: 'step_out', description: 'Step out of the current function. Allowed from paused or unknown. An unanswered step returns pending:true with state "unknown" at grace expiry. Waits briefly for the program to stop; if the step is still executing after ~5s (e.g. the rest of the function is long-running), returns success with state "running" and pending:true — the session becomes "paused" when the step completes (call wait_for_stop to block until then).' + STOP_SNAPSHOT_POINTER, inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } }, required: ['sessionId'] } },
    { name: 'continue_execution', description: 'Resume execution from paused or unknown without waiting for the next stop. An unanswered resume leaves state "unknown" until a stop, end or confirmed resume. If already paused again at acknowledgement, the answer includes lastStop and, when available, the location and a snapshot. Otherwise, call wait_for_stop to block until the program stops again or ends — it reports why (lastStop, e.g. "breakpoint" vs "exception") and where; list_debug_sessions and get_stack_trace show the same without waiting. Use get_output to read the program\'s stdout/stderr', inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } }, required: ['sessionId'] } },
    { name: 'wait_for_stop', description: 'Block until the session next pauses or ends, then say why and where. Call it after continue_execution (which does not wait) and whenever a tool answers pending:true, instead of polling list_debug_sessions. Answers at once when the session is already paused (state "paused" with lastStop — the same record list_debug_sessions shows — and the top frame, when there is one, as location) or already over (the terminal state, with exitCode when the debuggee reported one); note says when the answer is anchored on a thread other than the one the stop was reported on, or when no frame of the shown stack is program code. If neither happens within the timeout it answers state "running" or "unknown" with pending:true: nothing was cancelled, breakpoints and exception filters stay armed — call it again to keep waiting, or pause_execution to interrupt. A session whose program spawned child sessions (Python and JavaScript launches, on by default: dapLaunchArgs subProcess: false or autoAttachChildProcesses: false opts a launch out; a JavaScript attach needs adapterConfig: { autoAttachChildProcesses: true }, whose costs the attach_to_process description states) is waited on as a tree: sessionId names the session the answer is about — the session itself when it is paused, else the first paused descendant, else the session itself when it has ended — and children lists every descendant with its state; an ended child alone never completes the parent\'s wait. A non-zero exit with program output also carries outputTail.' + stopSnapshotRule(varAccessExplicit), inputSchema: { type: 'object', properties: { sessionId: { type: 'string' }, timeout: { type: 'number', description: 'Max time (ms) to wait for the stop (default: 30000, max: 600000). Not a limit on the program — it keeps running under the debugger either way. Note: your MCP client may enforce its own overall request timeout; keep this below it and call again on pending:true' } }, required: ['sessionId'] } },
    { name: 'pause_execution', description: 'Pause a running program or send pause when state is "unknown". Without a stop, unknown stays unknown. Waits briefly for the stop; if the program cannot stop within ~5s (e.g. blocked in native code, or an idle server waiting for input), returns success with pending:true and the session reports "paused" the next time the program runs code (call wait_for_stop to block until then). An observed stop answers with stopReason, the first visible frame, when there is one, as location (with its source context), and note when the stop was reported on a thread with no program frame — a sibling thread in program code is shown instead, or, when none has one, the note says no program frame is active. Fails with an actionable error if the session has no debuggable target to pause (e.g. a js attach whose target session was never adopted or has ended).' + STOP_SNAPSHOT_POINTER, inputSchema: { type: 'object', properties: { sessionId: { type: 'string' }, threadId: { type: 'number', description: 'Thread ID to pause. If omitted or 0, pauses all threads.' } }, required: ['sessionId'] } },
    { name: 'list_threads', description: 'List all threads in the debugged process. Delve (Go) and CodeLLDB (C/C++, Rust, COBOL) answer with a placeholder instead of threads while the program runs: it is left out, and the answer is threads: [] with a note saying the debugger reported the program running', inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } }, required: ['sessionId'] } },
    { name: 'get_variables', description: 'Get variables (scope is variablesReference: number). Use a current reference. If the stop changes during the read, returns empty variables with state and note. A reference the adapter refuses (from an earlier stop, unknown, or no longer readable) answers success:false with the adapter\'s text as error. Responses are size-guarded: oversized values are cut (truncated:true) and very large scopes return a capped list with a truncation notice — pass names:[...] to fetch specific variables in full.' + REDACTION_RULE, inputSchema: { type: 'object', properties: { sessionId: { type: 'string' }, scope: { type: 'number', description: "The variablesReference number from a StackFrame or Variable" }, names: namesProp }, required: getVariablesRequired } },
    { name: 'get_local_variables', description: 'Get local variables for the shared inspection anchor. If the stop changes, retries once, then returns empty variables with state and note. If the stopped thread is frameless, a sibling with policy-recognized user frames is preferred, adopted, and disclosed in note. At a breakpoint or step inside a frame the stack display hides as internal (a node_modules dependency), the anchor is that frame — the one the program stopped in — and note says so. A JavaScript frame with no Local/block scope returns empty with guidance instead of mislabeling Global bindings. Responses are size-guarded; pass names:[...] to fetch specific variables in full.' + REDACTION_POINTER, inputSchema: { type: 'object', properties: { sessionId: { type: 'string' }, includeSpecial: { type: 'boolean', description: 'Include special/internal variables like this, __proto__, __builtins__, etc. Default: false' }, names: namesProp }, required: getLocalVariablesRequired } },
    { name: 'get_stack_trace', description: 'Get stack trace. If the program moves before the stack is accepted and no fresh stack is available, returns state, empty stackFrames and a note. Otherwise the response includes stopReason — why the session is paused. For an implicit frameless stopped thread, a sibling with policy-recognized user frames is preferred and adopted, with the switch disclosed in note. Internal/runtime frames are filtered by default; when any are hidden the response carries hiddenFrames and a note. When the frame the program is paused in is itself internal, pausedFrame names it (kept: whether it was retained as stackFrames[0]) and the note says so. The note also says when the top frame\'s file is newer than the compiled file the debugger binds it through (a stale build)', inputSchema: { type: 'object', properties: { sessionId: { type: 'string' }, includeInternals: { type: 'boolean', description: 'Include internal/framework frames (e.g., Node.js internals, node_modules dependencies, async separators). Default: false for cleaner output.' }, threadId: { type: 'number', description: 'Inspect this exact thread (ids from list_threads). Explicit selection is authoritative and is never silently switched' } }, required: ['sessionId'] } },
    { name: 'get_scopes', description: 'Get scopes for a stack frame. Use a current frameId. If the stop changes during the read, returns empty scopes with state and note. A frameId the adapter refuses (from an earlier stop, or unknown) answers success:false with the adapter\'s text as error.', inputSchema: { type: 'object', properties: { sessionId: { type: 'string' }, frameId: { type: 'number', description: "The ID of the stack frame from a stackTrace response" } }, required: ['sessionId', 'frameId'] } },
    { name: 'evaluate_expression', description: 'Evaluate expression in the current debug context. Without frameId, uses the same adopted top frame as stack and locals — at a breakpoint or step that is the frame the program stopped in even when the stack display would hide it — and discloses an automatic thread switch or a hidden paused frame in anchorNote; frame names the frame used when verified. Evaluation runs at most once. If the stop changes during evaluation, anchorNote explains why frame is omitted. Expressions can read and modify program state. Waits up to 30s by default.' + REDACTION_POINTER, inputSchema: { type: 'object', properties: { sessionId: { type: 'string' }, expression: { type: 'string' }, frameId: { type: 'number', description: 'Optional authoritative stack frame ID from get_stack_trace. When provided, no automatic frame/thread selection occurs' }, timeout: { type: 'number', description: 'Max time (ms) to wait for the evaluation to complete (default: 30000, max: 600000). On expiry the request fails but the expression may keep executing in the debuggee. Note: your MCP client may enforce its own overall request timeout' } }, required: ['sessionId', 'expression'] } },
    { name: 'get_source_context', description: 'Get source context around a specific line in a file', inputSchema: { type: 'object', properties: { sessionId: { type: 'string' }, file: { type: 'string', description: fileDescription }, line: { type: 'integer', minimum: 1, description: 'Line number to get context for' }, linesContext: { type: 'integer', minimum: 0, description: 'Number of lines before and after to include (default: 5)' } }, required: ['sessionId', 'file', 'line'] } },
    { name: 'get_output', description: 'Get debuggee output (stdout/stderr/console) captured for a session. By default, 3+ consecutive complete events with matching text, category and breakpointId appear once with repeat and lastTimestamp (collapseRepeats=false for raw events). JavaScript and COBOL logpoint lines carry breakpointId. Other languages omit it. Buffered per launch (last 1000 entries; adapter telemetry and known adapter-internal diagnostics — e.g. LLDB DWARF-parser noise — filtered out). Works while the program is running and after it finishes, until the session is closed. Use tail=N for the latest N entries. oldestSeq and newestSeq give the retained range when nonempty. Pass since=nextSince from the previous response to fetch only new output. A session with child sessions lists them in children: the lines of a logpoint are on the session of the process that hit it, read with get_output on that sessionId.' + REDACTION_POINTER, inputSchema: { type: 'object', properties: { sessionId: { type: 'string' }, since: { type: 'number', description: 'Only return entries with seq greater than this cursor (use nextSince from the previous response). Default: 0 = from the start of the buffer' }, limit: { type: 'number', description: 'Maximum entries to return (default: 100, max: 1000). hasMore:true in the response means more entries are available' }, tail: { type: 'number', minimum: 1, description: 'Return the newest N entries in order (1 to 1000). Overrides since and limit' }, collapseRepeats: { type: 'boolean', default: true, description: 'Collapse repeats before applying limit, or within the latest tail entries. Cursors always count raw entries.' } }, required: ['sessionId'] } },
    { name: 'hot_reload', description: 'Apply changed code to the running program and keep its state — the adapter\'s own live update. Flutter: the SDK adapter\'s hot reload (the app must have started; the reassemble runs build(), so a breakpoint there is reported by this call as the stop, with its location and snapshot when they can be read; widget state, counters and timers survive; a reload sent to a paused program lands when it resumes). Java: class redefinition (JDI HotSwap) — scans classesDir for .class files modified after sinceTimestamp, redefines every loaded copy of each (one per class loader that loaded it), re-plants breakpoints, and returns the newest file timestamp (pass it as sinceTimestamp next time for an incremental update) with what happened: redefined lists the classes every copy of which was redefined, copies lists each copy with its class loader, whether it was redefined, and replantError when its breakpoints could not be planted again, copiesRedefined counts the copies redefined, partiallyRedefined lists the classes some copies of which refused (they run the new code in some loaders and the old in others), and failed names what was not redefined with its error: a class file that could not be read, or a copy that refused, with its loader. Statement-anchored breakpoints are re-resolved against the new source after the update (anchorResolution reports moved/stale), except when the target is not verified to be on this host, where the file on this host is not read and they keep their lines (stale, notReresolved). Refused by name on the other languages. redefine_classes is a deprecated alias of this tool.', inputSchema: { type: 'object', properties: { sessionId: { type: 'string' }, classesDir: { type: 'string', description: 'Java only: absolute path to the compiled classes directory (e.g. build/classes/java/main/)' }, sinceTimestamp: { type: 'number', description: 'Java only: Unix timestamp (ms). Only redefine .class files modified after this time. 0 or omitted = all files.' }, timeout: { type: 'number', description: 'Max time (ms) to wait for the update to complete (default: 30000, max: 600000). Increase when hot-swapping many classes at once' } }, required: ['sessionId'] } },
  ];
}
