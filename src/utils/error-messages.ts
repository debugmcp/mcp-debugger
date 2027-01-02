/**
 * Centralized error messages for timeout-related errors in the debug server.
 * This ensures consistency between implementation and tests.
 */

/**
 * How far debug-proxy initialization got before the deadline fired, tracked by
 * ProxyManager from the worker's progress statuses (issue #493). Drives the
 * stage-aware proxyInitTimeout message and rides on the timeout Error object
 * so the structured facts reach the tool result.
 */
export interface ProxyInitProgress {
  /** PID of the spawned adapter process; absent in connect mode (no process). */
  adapterPid?: number;
  /** The DAP transport (TCP) to the adapter connected successfully. */
  transportConnected: boolean;
  /** The DAP handshake request that was sent and has not been answered. */
  pendingCommand?: string;
  /**
   * Present when the worker spawned no adapter and dialed a DAP server that
   * was already listening — a debugpy or rdbg attach (issue #1139). The
   * endpoint is the caller's own host and port, so a stall there is not "an
   * adapter that started": the wording names the endpoint instead.
   */
  directConnect?: DirectConnectEndpoint;
}

/** The endpoint of a direct-connect attach, as the worker dialed it. */
export interface DirectConnectEndpoint {
  host: string;
  port: number;
  /** The policy's phrase for what should be listening there ("a debugpy listener (…)"). */
  listener?: string;
}

/**
 * The second sentence of every direct-connect failure where the endpoint
 * never spoke DAP (issue #1139): nothing of ours was started, so the likeliest
 * cause is the endpoint itself.
 */
const notADebugServer = (endpoint: DirectConnectEndpoint): string =>
  'Nothing was started for this attach: the server connected to what is already listening on that port, ' +
  `so check that it is ${endpoint.listener ?? "the debugger's own listener"} and not another service.`;

/**
 * Why no uncaught exception will stop a running program (issues #1009, #1032),
 * settled once per launch or attach by the session layer's exception arming:
 * the caller opted out with breakOnExceptions 'none'; the adapter has no
 * uncaught-only filter and its engine does not stop on its own (rdbg;
 * CodeLLDB on Windows); or the adapter has one and none was requested (an
 * attach with no mode). Undefined means the crash stop is still coming.
 */
export type NoUncaughtStop = 'opted-out' | 'unavailable' | 'not-requested';

/** The parenthetical the unarmed answers give for each reason. */
function noUncaughtStopClause(why: NoUncaughtStop): string {
  switch (why) {
    case 'opted-out':
      return "breakOnExceptions: 'none' runs a crash to the program's exit";
    case 'unavailable':
      return "this adapter has no uncaught-exception filter, so a crash runs to the program's exit";
    case 'not-requested':
      return "none was requested, so a crash runs to the program's exit";
  }
}

/**
 * The refusal lead-in for each operation that takes a session's in-flight
 * claim (issue #711). Declared here, next to the message builder that reads
 * it, so `InFlightGuard` can import the operation union instead of restating
 * it — the guard lives in the session layer and this module must not depend
 * on that direction.
 */
const IN_FLIGHT = {
  launch: 'A launch is already in progress for this session (start_debugging has not returned yet)',
  restart: 'A restart is already in progress for this session (restart_debugging has not returned yet)',
  attach: 'An attach is already in progress for this session (attach_to_process has not returned yet)',
  detach: 'A detach is already in progress for this session (detach_from_process has not returned yet)',
  close: 'This session is being closed (close_debug_session has not returned yet)'
} as const;

/**
 * The operations one session may hold a claim for: the launch-shaped ones
 * (issue #711), and close_debug_session, which takes it while it releases an
 * attached target (issue #1325).
 */
export type InFlightOperation = keyof typeof IN_FLIGHT;

/**
 * The why a session whose current launch runs with the debugger off appends
 * to every answer that would otherwise read in debugger terms (issue #749) —
 * a module constant so the composed messages below can build on it.
 */
const DEBUGGER_OFF_FOR_LAUNCH =
  'the debugger is off for this launch (noDebug is true): breakpoints cannot bind and no stop is expected; ' +
  'drop noDebug and launch again to debug';

/**
 * The clause naming logpoints the adapter runs on (issue #865): they never
 * stop the program, so a launch or wait_for_stop answer names them apart
 * from what is armed to stop it, with where their messages go.
 */
const loggingClause = (loggingSummary: string): string =>
  `${loggingSummary} ${loggingSummary.startsWith('1 ') ? 'is' : 'are'} armed (read get_output for the messages)`;

/** The attach addressing forms a factory declares — `AttachAddressing` in @debugmcp/shared, re-spelled here on purpose: this module imports nothing (issue #903). */
type AttachForm = 'processId' | 'port' | 'adapterConfig';

/** Attach locality values (`AttachLocality` in @debugmcp/shared), re-spelled here so this module imports nothing. */
type AttachTargetLocality = 'pid' | 'loopback' | 'remote' | 'unknown' | undefined;

/** Why a thread list is empty (`ThreadsUnlisted` in @debugmcp/shared, issue #1643), re-spelled here so this module imports nothing. */
type ThreadsUnlistedReason = 'running' | 'unavailable';

type ContentUncheckableSource =
  | { reason: 'target-path'; locality: AttachTargetLocality; file: string; detail?: string }
  | { reason: 'non-file-identifier'; file: string };

/** Why the file on this host is not read as the target's source: a remote or unverified target. */
function describeForeignTarget(locality: AttachTargetLocality): string {
  return locality === 'remote'
    ? `this is a remote attach, and the file on this host may differ from the target's source`
    : `the target is not verified to be on this host`;
}

function describeUncheckedExpectedContentReason(source: ContentUncheckableSource): string {
  if (source.reason === 'non-file-identifier') {
    return `"${source.file}" is a source identifier, not a file this server can read`;
  }
  if (source.locality === 'pid' || source.locality === 'loopback') {
    return `this attach's path is not usable on this host${source.detail ? ` (${source.detail})` : ''}`;
  }
  return describeForeignTarget(source.locality);
}

function describeContentUncheckableTarget(
  locality: AttachTargetLocality,
  file: string,
  detail?: string
): string {
  if (locality === 'remote') {
    return `a remote attach session (the debuggee's loaded source may differ from the file on the mcp-debugger host)`;
  }
  if (locality === 'pid' || locality === 'loopback') {
    return `this attach session ("${file}" is not usable on the mcp-debugger host${detail ? `: ${detail}` : ''}, so its content cannot be checked)`;
  }
  return `a target that is not verified to be on this host (the debuggee's loaded source may differ from the file on the mcp-debugger host)`;
}

const ATTACH_FORM_WORDS: Record<AttachForm, string> = {
  processId: 'processId (the PID of a process on this host)',
  port: 'port (with host for a remote endpoint)',
  adapterConfig: 'a debugger URI under adapterConfig'
};

/** "processId (…) or port (…)" — the forms a language accepts, for a refusal. */
const describeAttachForms = (accepted: readonly AttachForm[]): string =>
  accepted.map((form) => ATTACH_FORM_WORDS[form]).join(' or ');

const DAP_TIMEOUT_WARNING = 'The operation may still take effect.';

export const ErrorMessages = {
  withUnknownState: (message: string) => {
    const warning = '. ' + DAP_TIMEOUT_WARNING;
    if (message.endsWith(warning)) {
      return `${message.slice(0, -warning.length)}, leaving the state unknown because ${DAP_TIMEOUT_WARNING.toLowerCase()}`;
    }
    return `${message.replace(/\.$/, '')}, state unknown`;
  },

  dapRequestTimedOut: (command: string, duration: string) =>
    `Request '${command}' timed out after ${duration}. ${DAP_TIMEOUT_WARNING}`,

  /**
   * Error message for DAP request timeouts
   * Occurs when: A Debug Adapter Protocol request doesn't receive a response within the timeout period
   * Used in: src/proxy/proxy-manager.ts
   * Default timeout: 35 seconds
   * @param command - The DAP command that timed out (e.g., 'stackTrace', 'variables')
   * @param timeout - The timeout duration in seconds
   */
  dapRequestTimeout: (command: string, timeout: number) =>
    `Debug adapter did not respond to '${command}' request within ${timeout}s. ` +
    `${DAP_TIMEOUT_WARNING} ` +
    // One sentence for every kind of session (issue #1213). It used to say
    // "Try restart_debugging" to all of them, and restart_debugging replays a
    // launch: it refuses an attach session and a child session. The layer
    // that words this cannot tell the kinds apart reliably (launch arguments
    // can be attach-shaped, and a child's requests travel on its root's
    // worker), so it names each way back and whose it is.
    `If you need to start the program again, use restart_debugging if this session was started with start_debugging, ` +
    `attach_to_process if it was attached (restart_debugging refuses an attach session); ` +
    `a child session comes back with its parent. ` +
    `If the problem persists, check the debug adapter logs.`,

  /**
   * Error message for a DAP request sent under a Deadline that had
   * no answer at the deadline's backstop
   * Occurs when: The worker answered neither within the deadline nor within the grace after it
   * Used in: src/proxy/proxy-manager.ts
   * @param command - The DAP command (e.g., 'stackTrace', 'threads')
   * @param budgetMs - The deadline the request was sent under, in ms
   * @param graceMs - The grace after it (PARENT_GRACE_MS)
   */
  dapRequestNoAnswerWithin: (command: string, budgetMs: number, graceMs: number) =>
    `Debug adapter did not respond to '${command}' request within ${Math.round(budgetMs)} ms ` +
    `(the deadline it was sent under, and a ${graceMs} ms grace after it). ` +
    `${DAP_TIMEOUT_WARNING} ` +
    `If the problem persists, check the debug adapter logs.`,

  /**
   * Hint appended to timeout failures on operations that accept a per-request
   * 'timeout' tool argument (evaluate_expression, hot_reload)
   * Occurs when: A DAP request times out but the operation may simply need more time than the default allows
   * Used in: src/session/session-manager-operations.ts
   */
  dapRequestTimeoutHint: () =>
    `If it is safe to retry, you can use a larger 'timeout' (ms) argument.`,

  /**
   * Error message for proxy initialization timeouts
   * Occurs when: The debug proxy process fails to initialize within the timeout period
   * Used in: src/proxy/proxy-manager.ts
   * Default timeout: 30 seconds
   *
   * The first sentence is an invariant prefix (pinned by tests and quoted in
   * docs); the rest reflects how far initialization actually got (issue #493).
   * The install-hint wording survives only for the case it correctly
   * describes: nothing ever spawned or connected. Blaming a missing install
   * when the adapter demonstrably connected and answered events sent agents
   * to verify healthy toolchains with nowhere to go afterwards.
   *
   *
   * A direct-connect attach (issue #1139) has its own wording on every
   * branch: the server started nothing, so "the adapter started", "retrying
   * usually succeeds" and "check that the adapter is installed" are all
   * false there. While `initialize` is unanswered the endpoint has not
   * spoken DAP at all, and the likeliest cause is that it is not a debug
   * server — the wrong port; once it has answered, it is one, and the stall
   * is its own.
   *
   * @param timeout - The timeout duration in seconds
   * @param progress - How far initialization got (issue #493); omit for the generic message
   */
  proxyInitTimeout: (timeout: number, progress?: ProxyInitProgress, attach = true) => {
    const base = `Debug proxy initialization did not complete within ${timeout}s.`;
    const direct = progress?.directConnect;
    if (direct) {
      const endpoint = `${direct.host}:${direct.port}`;
      if (!attach) return `${base} The launch handshake with ${endpoint} did not complete.`;
      if (!progress.transportConnected) {
        return `${base} No connection to ${endpoint} was established. Nothing was started for this attach: ` +
          `check the host and port, and that ${direct.listener ?? 'the debug server'} is listening there and reachable from this machine.`;
      }
      if (progress.pendingCommand === 'initialize') {
        return `${base} ${endpoint} accepted the connection but never answered the DAP "initialize" request. ` +
          `${notADebugServer(direct)} Retrying the same port stalls the same way.`;
      }
      if (progress.pendingCommand) {
        return `${base} ${endpoint} answered the start of the DAP handshake, but the "${progress.pendingCommand}" request ` +
          'never received a response. Nothing was started for this attach: this is a stall in the debug server listening ' +
          'on that port, not a missing install. If it recurs, capture a DAP trace (DAP_TRACE=1) of the failing attach.';
      }
      return `${base} Connected to ${endpoint} and the DAP handshake began, but initialization stalled before completing. ` +
        'Nothing was started for this attach: the debug server listening on that port is what stalled.';
    }
    if (progress?.transportConnected) {
      const pidNote = progress.adapterPid !== undefined
        ? ` The adapter process is running (PID ${progress.adapterPid}).`
        : '';
      if (progress.pendingCommand) {
        return `${base} Connected to the debug adapter, but the "${progress.pendingCommand}" request ` +
          `never received a response.${pidNote} This is an adapter-side protocol stall, not a missing ` +
          `install — the adapter started and accepted the connection. Retrying usually succeeds; ` +
          `if it recurs, capture a DAP trace (DAP_TRACE=1) of the failing launch.`;
      }
      return `${base} Connected to the debug adapter and the DAP handshake began, but initialization ` +
        `stalled before completing.${pidNote}`;
    }
    if (progress?.adapterPid !== undefined) {
      return `${base} The adapter process spawned (PID ${progress.adapterPid}) but the DAP connection ` +
        `was never established. Check that the adapter's port is reachable and nothing is blocking ` +
        `loopback TCP connections.`;
    }
    return `${base} ` +
      `This may indicate that the debug adapter failed to start or is not properly configured. ` +
      `Check that the required debug adapter is installed and accessible.`;
  },
  
  /**
   * A direct-connect attach whose endpoint never answered `initialize` and
   * did not stall either (issue #1139): it hung up, or the request failed on
   * the wire. What an HTTP server does with a DAP frame — the issue's own
   * example, the application's port given instead of the debugger's. The
   * worker's init-failure report used to read "DAP client disconnected
   * [Executable: python | adapter PID=none exitCode=n/a]".
   * Used in: src/proxy/dap-proxy-worker.ts (describeInitFailure)
   * @param endpoint - What the worker dialed
   * @param detail - The failure as the DAP client reported it
   */
  directConnectInitializeUnanswered: (endpoint: DirectConnectEndpoint, detail: string, attach = true) =>
    `${endpoint.host}:${endpoint.port} never answered the DAP "initialize" request (${detail}). ${attach ? notADebugServer(endpoint) : 'Check that the endpoint speaks DAP.'}`,

  /**
   * A direct-connect attach whose connection ended during the handshake,
   * worded by the parent (issue #1152). There is no adapter process and no
   * worker failure to describe: what ended is the endpoint the caller
   * named. The parent used to answer "Proxy exited during initialization"
   * with the worker's stderr, whenever the worker's exit reached it before
   * the worker's own report.
   * Used in: src/proxy/proxy-manager.ts (startInitializationSequence)
   * @param endpoint - What the worker dialed
   * @param endedByDebugServer - The endpoint sent DAP `terminated` before the connection closed
   */
  directConnectEndedDuringHandshake: (endpoint: DirectConnectEndpoint, endedByDebugServer: boolean, attach = true) => {
    const at = `${endpoint.host}:${endpoint.port}`;
    const listener = endpoint.listener ?? 'the debug server';
    if (!attach) return `The connection to ${at} ended during the DAP handshake, before initialization completed.`;
    return endedByDebugServer
      ? `${at} ended the debug session during the DAP handshake: it sent "terminated" and the connection closed. ` +
        `Nothing was started for this attach, so there is nothing to retry on this side: check that ${listener} is still running there and accepts a client.`
      : `The connection to ${at} ended during the DAP handshake, before initialization completed. ` +
        `Nothing was started for this attach: check that ${listener} is still listening there.`;
  },
  /**
   * The note on a stack whose top frames the exception has already left (issue #1143)
   * Occurs when: an exception stop lists the traceback's frames above the
   * frame execution is paused in (pydevd at a user-unhandled stop): frame 0
   * carries `unwound: true`. Locals and evaluate read the raise site; a step
   * continues from the live frame.
   * Used in: src/session/inspection/frame-anchor-resolver.ts
   * @param raised - The function the exception was raised in (frame 0)
   * @param live - The first frame still on the call stack, when the answer shows one
   */
  exceptionRaisedInUnwoundFrame: (raised: string, live?: { name: string; where: string }) =>
    `The exception was raised in '${raised}', which has already unwound: its variables are readable.` +
    (live ? ` Execution is paused in '${live.name}' (${live.where}); a step continues from there.` : ''),

  proxyStepSuperseded: 'Another request superseded the step before a landing was confirmed. Check the current state of the session with list_debug_sessions. Use get_stack_trace if paused or wait_for_stop if running.',

  /**
   * Informational message for step operations still executing after the grace window (issues #849, #1178).
   * Occurs when: A step operation (stepOver, stepInto, stepOut) doesn't receive a 'stopped' event
   * within the grace window — either because the step runs long-lived user code or because the
   * debug engine dropped the step in an unsupported control-flow shape. Never promises a pause.
   * Used in: src/session/execution/execution-controller.ts
   * Default grace window: 5 seconds
   * @param graceSeconds - The grace window duration in seconds
   */
  stepStillRunning: (graceSeconds: number) =>
    `Step dispatched; the program is still executing after ${graceSeconds}s ` +
    `(e.g. stepping over a long-running call). The session remains 'running' and becomes 'paused' ` +
    `if the step completes; some debug engines can drop a step (see docs/KNOWN_ISSUES.md). ` +
    `Call wait_for_stop to wait, or pause_execution to interrupt.`,

  /**
   * Error message when the debug adapter declines a step request without resuming execution (issue #1179).
   * Used in: src/session/execution/execution-controller.ts
   */
  stepRefused: (
    adapterError: string,
    where?: { file: string; line: number },
    hint?: string
  ) =>
    `The debug adapter refused the step: ${adapterError}. Nothing ran; the program is still paused` +
    `${where ? ` at ${where.file}:${where.line}` : ''}.` +
    (hint ? ` ${hint}` : ''),

  /**
   * The lead of a pending step's answer when the proxy's JavaScript stepper has a record of the step (issue #1130)
   * Occurs when: the grace window ends and the latest record the stepper sent
   * of this step says what it is doing (walking through skipped code) or how
   * it ended (the program was resumed), and the adapter policy words that
   * record. Such a step is known not to be "stepping over a long-running
   * call", and nothing promises it will pause, so this lead says only what the
   * server knows: the step has not landed, the session is running, and how to
   * wait for it or interrupt it (measured: pause_execution during a walk that
   * is taking engine steps is answered as the caller's pause; while the
   * program is blocked in native code or idle under a pending step_into, it
   * stops inside the server's own wake evaluation instead, issue #1208). The
   * policy's sentence follows it. A step with no record keeps
   * `stepStillRunning`.
   * Used in: src/session/execution/execution-controller.ts
   * @param graceSeconds - The grace window duration in seconds
   */
  stepNotLanded: (graceSeconds: number) =>
    `Step dispatched; it has not landed after ${graceSeconds}s. The session is 'running': ` +
    'wait_for_stop blocks until the program next stops or ends, and pause_execution interrupts it.',

  /**
   * A step whose recorded stop is a breakpoint or an exception rather than
   * the step (issue #678). Neutral by design: js-debug and debugpy both report
   * 'breakpoint' when a step lands on a line that carries one (the routine
   * case), and the same reason comes back when js-debug resumed a lost step
   * and the next request re-hit the breakpoint (the case that motivated the
   * disclosure: the response used to read "Stepped over" at the very line the
   * step left from). So the wording only names the reason and points at
   * stopReason; `backAtOrigin` adds the lost-step signature — the stop is on
   * the very line the step was issued from (also true of a single-line loop)
   * — when the caller knows the origin. `location` keeps its display
   * semantics (the first visible frame, #672); nothing is claimed about it.
   * Used in: src/session/execution/execution-controller.ts
   *
   * @param stepped - The step's own wording ('Stepped over', ...)
   * @param reason - The recorded stop reason (e.g. 'breakpoint', 'exception')
   * @param opts.backAtOrigin - The stop is on the file+line the step left from
   */
  stepStoppedOn: (stepped: string, reason: string, opts?: { backAtOrigin?: boolean }) =>
    `${stepped}; stopped on '${reason}' rather than on the step itself (see stopReason).` +
    (opts?.backAtOrigin ? ' The program is back at the line the step was issued from.' : ''),

  /**
   * A step_over the core repeated because the adapter stops once per token
   * position (issues #879, #1190, the Dart SDK adapter): chooses the wording
   * from why the repeat loop stopped so an ended session, a same-line caller
   * return, or a location-less stop never claims the line changed.
   * Used in: src/session/execution/execution-controller.ts
   * @param stepped - The step flavour's own completion message ("Stepped over")
   * @param steps - How many DAP steps were sent
   */
  stepRepeatedOnSameLine: (
    stepped: string,
    steps: number,
    opts?: { stillOnLine?: boolean; callerOnSameLine?: boolean; locationUnknown?: boolean }
  ) => {
    if (opts?.stillOnLine) {
      return (
        `${stepped} ${steps} times and is still on the same line: this adapter stops once per expression on a line. ` +
        'step_over again to go on, or set a breakpoint on the next line.'
      );
    }
    if (opts?.callerOnSameLine) {
      return `${stepped} in ${steps} steps: this adapter stops once per expression on a line; stopped on the same line in a caller frame.`;
    }
    if (opts?.locationUnknown) {
      return `${stepped} (${steps} steps sent; this adapter stops once per expression on a line).`;
    }
    return `${stepped} in ${steps} steps: this adapter stops once per expression on a line, so the step was repeated until the line changed.`;
  },

  /**
   * A token-repeating step_over whose repeated step ended the session (issue #1190).
   */
  stepRepeatedThenEnded: (endedMessage: string, steps: number) =>
    `${endedMessage} (${steps} steps were sent because this adapter stops once per expression on a line.)`,

  /**
   * The sentence on a step_into that reached no code of the program (issue #1130)
   * Occurs when: the proxy's JavaScript stepper walked into the call on the
   * line, was still in skipped code when the walk reached its limit of
   * engine steps taken in skipped code (the walk's only bound: where a step
   * lands is the program's to decide, never the clock's), stepped out and
   * landed in the frame the step started in: usually where the call
   * returned to (on the same line, when the line goes on), further down when
   * V8 lost the step out (a `require` line, issue #1161). It says what is
   * known: the walk took all of its engine steps. Not that the call reaches
   * nothing of the program's: code the call runs further in, or only
   * schedules, ran during the step out. The remedy is worded for a launch
   * and an attach alike.
   * Used in: src/proxy/js-stepper.ts (the `text` of the step's stopped
   * event), appended to the step's message by
   * src/session/execution/execution-controller.ts
   * @param limit - The engine steps a walk may take in skipped code, all of which this one took
   */
  stepIntoReachedNoProgramCode: (limit: number) =>
    `step_into walked ${limit} engine steps into the call, its limit, and was still in skipped code ` +
    '(Node internals, node_modules, or files on skipFiles), so it stepped out. Code of yours that the ' +
    'call runs further in, or only schedules (a timer or promise callback), did not stop the step: a breakpoint ' +
    'there stops in it. To stop inside the skipped code instead, turn ' +
    'stepping through it off: justMyCode: false on a launch, smartStep: false on a launch or an attach.',

  /**
   * The sentence on a step that is still in skipped code after every engine
   * step its chain may take (issue #1130)
   * Occurs when: the proxy's JavaScript stepper reached its command cap.
   * It stops where it is rather than run on.
   * Used in: src/proxy/js-stepper.ts
   * @param commands - How many engine steps the chain took
   */
  stepStillInSkippedCode: (commands: number) =>
    `The step is still in skipped code after ${commands} engine steps, so it stopped here rather than run on. ` +
    'step_out or continue_execution goes on; a breakpoint in your own code is the reliable way back.',

  /**
   * Informational message for pause requests not yet honored within the grace window
   * Occurs when: A pause request is acknowledged but no 'stopped' event arrives within the grace
   * window — the target may be blocked in native code or a syscall, which is not an error
   * Used in: src/session/session-manager-operations.ts
   * Default grace window: 5 seconds
   * @param graceSeconds - The grace window duration in seconds
   */
  pausePending: (graceSeconds: number) =>
    `Pause requested; no 'stopped' event within ${graceSeconds}s ` +
    `(the program may be blocked in native code or a syscall). The pause is still in effect: ` +
    `the session will report 'paused' once the stop lands. Call wait_for_stop to block until then.`,

  pauseEarlierStop: 'The program is still at its earlier stop. The debugger reported no new stop.',

  /**
   * Informational message when a pause sent from an already-paused partial stop
   * (`allThreadsStopped: false`) is accepted by the engine, but no new `stopped`
   * event arrives within the grace window (issue #1599). The session is still
   * paused on the earlier stop (`wait_for_stop` returns it immediately), so the
   * wording must not claim the session will become paused or advise waiting.
   */
  pausePartialUnconfirmed: (graceSeconds: number, stop?: { reason?: string; threadId?: number }) => {
    const earlier = stop?.reason
      ? typeof stop.threadId === 'number'
        ? `The earlier ${stop.reason} stop on thread ${stop.threadId} is still the current stop`
        : `The earlier ${stop.reason} stop is still the current stop`
      : 'The earlier stop is still the current stop';
    return (
      `Pause accepted, but the engine reported no new stop within ${graceSeconds}s. ` +
      `${earlier} (wait_for_stop returns it immediately), and other threads may still be running. ` +
      'Call pause_execution again to retry.'
    );
  },

  /**
   * The compiled file a location binds through — the generated `.js` a
   * source map names, or the class file, DLL or binary the launch runs — is
   * older than the source the caller named (issues #938/#950). Hedged on
   * purpose: mtime says "older", not "different". The set_breakpoint warning
   * and the stop-answer note are this one sentence, for every adapter.
   * Used in: src/server/handlers/shared.ts (describeStaleBuild)
   */
  staleGeneratedFile: (evidence: {
    sourceFile: string;
    sourceMtimeMs: number;
    generatedFile: string;
    generatedMtimeMs: number;
  }) =>
    `The compiled file the debugger binds this location through may be stale: ${evidence.generatedFile} ` +
    `(modified ${new Date(evidence.generatedMtimeMs).toISOString()}) is older than ${evidence.sourceFile} ` +
    `(modified ${new Date(evidence.sourceMtimeMs).toISOString()}). The line and content shown come from the ` +
    'newer source and may not be the statement that runs. Rebuild, then relaunch or re-attach.',

  /**
   * A stop landed where no frame of the shown stack is program code (issue
   * #904): js-debug's pause on an idle server lands on a sourceless
   * `<anonymous>` frame between event-loop dispatches (issue #900); a Windows
   * pause on a native helper thread that no sibling could replace. Worded
   * for every adapter — what the frame is, the language guide says.
   *
   * The pointer at the full stack is offered only when the thread has frames
   * the answer has not shown (issue #1141): `get_stack_trace` says this
   * sentence exactly when it hid nothing, where "includeInternals: true lists
   * the frames" told a caller who had passed it to pass it; and a one-frame
   * stack has no more to list than the frame the sentence already names.
   * Used in: src/session/inspection/stop-location.ts,
   *   src/server/handlers/inspection-tools.ts
   *
   * Two wordings (issue #1131). When every frame is one the adapter's policy
   * calls internal, they are runtime frames and the stop is outside the
   * caller's code. When some frame is counted out only because the debugger
   * has no source for it (a symbol label, no file at all), the sentence says
   * that and no more: such a frame may be a runtime's or a library's, and it
   * may be the caller's own code built without debug information, which is
   * something they can fix.
   * @param threadId - The thread the answer is anchored on, when known
   * @param frameCount - How many frames the thread reported
   * @param top - The frame shown
   * @param opts.framesUnseen - The thread has frames this answer did not show
   * @param opts.hasBreakpoints - A pausing line/logpoint or function breakpoint is set
   * @param opts.sourceless - Some frame is not internal by the policy's rules; it has no source
   */
  stopWithoutProgramFrame: (
    threadId: number | undefined,
    frameCount: number,
    top: { name: string; file: string; line: number },
    opts?: { framesUnseen?: boolean; sourceless?: boolean; hasBreakpoints?: boolean }
  ) => {
    const where = `No program frame is active${typeof threadId === 'number' ? ` on thread ${threadId}` : ''}: `;
    const shown = `(top: '${top.name}' ${top.file}:${top.line}).`;
    const pointer = opts?.framesUnseen ? '; get_stack_trace with includeInternals: true lists the frames.' : '.';
    if (opts?.sourceless) {
      return (
        where +
        `${frameCount === 1 ? 'the only frame has no source' : `all ${frameCount} frames are internal/runtime or have no source`} ` +
        `${shown} Code without source is a runtime's or a library's, or your own built without debug information. ` +
        `continue_execution and trigger activity${opts?.hasBreakpoints ? '' : ', or set a breakpoint in a source file'}${pointer}`
      );
    }
    return (
      where +
      `${frameCount === 1 ? 'the only frame is' : `all ${frameCount} frames are`} internal/runtime ` +
      `${shown} The stop landed outside your code: ` +
      `continue_execution and trigger activity${opts?.hasBreakpoints ? '' : ', or set a breakpoint'}${pointer}`
    );
  },

  /**
   * An explicit breakOnExceptions mode the adapter cannot honour (issue #1032):
   * the policy's table resolves it to no filter and the engine does not stop
   * at an uncaught exception on its own, so the request is a no-op the caller
   * must hear about — the worker skips setExceptionBreakpoints with a log
   * line only. Lands on the launch answer's warning surface. The policy
   * default never earns it: the pending answer already says what a crash does.
   * Used in: src/session/launch/debug-launcher.ts
   * @param mode - The mode the caller asked for
   * @param language - The session language
   * @param supportedModes - The modes the policy resolves to at least one filter
   */
  exceptionModeArmsNothing: (mode: string, language: string, supportedModes: readonly string[]) =>
    `breakOnExceptions '${mode}' arms no exception filter on the ${language} adapter ` +
    `(it has no ${mode === 'uncaught' ? 'uncaught-only' : 'matching'} filter), so an exception runs to the program's exit` +
    (supportedModes.length > 0 ? `; the mode(s) it supports: ${supportedModes.map(m => `'${m}'`).join(', ')}` : '') +
    '.',

  /**
   * wait_for_stop reached its timeout with the session still live (issue
   * #849). Not an error, and nothing was cancelled — said outright, because
   * "did the timeout disarm my breakpoint?" is the first thing a pending
   * answer makes a caller wonder. Four wordings: the program is running with
   * something armed that it has not reached; it is running with nothing armed,
   * where promising a pause would send the caller round a loop that cannot
   * end that way — so it says what can still end the wait instead; it is
   * running with the debugger off for the launch (issue #749), where no stop
   * is expected and the wait is for its exit; the launch or attach has not
   * completed yet.
   * Used in: src/session/execution/execution-controller.ts
   * @param seconds - The wait that ran out, in seconds
   * @param state - The live state the session is still in
   * @param why.armedSummary - What is armed ("2 breakpoint(s)"); absent when nothing is
   * @param why.attachBreakpointClause - Conditional child-process scope advice from the run facts
   * @param why.debuggerOffWhy - The debugger-off sentence, when it applies
   */
  waitForStopPending: (
    seconds: number,
    state: 'running' | 'initializing',
    why: {
      armedSummary?: string;
      attachBreakpointClause?: string;
      noProgramTargetYetClause?: string;
      debuggerOffWhy?: string;
      loggingSummary?: string;
      noUncaughtStop?: NoUncaughtStop;
      inFlightStep?: { kind: 'step_over' | 'step_into' | 'step_out'; ageSeconds: number };
    } = {}
  ) => {
    if (state === 'initializing') {
      return `The session is still starting after ${seconds}s (its launch or attach has not completed). ` +
        (why.noProgramTargetYetClause ? `${why.noProgramTargetYetClause} ` : '') +
        `Call wait_for_stop again to keep waiting.`;
    }
    if (why.debuggerOffWhy) {
      return `The program is still running after ${seconds}s — ${why.debuggerOffWhy}. ` +
        `Call wait_for_stop again to wait for it to end.`;
    }
    if (why.noProgramTargetYetClause) {
      return `The program is still running after ${seconds}s. ` +
        `${why.noProgramTargetYetClause} ` +
        `Call wait_for_stop again to keep waiting.`;
    }
    // Logpoints the adapter runs on never stop the program, so they are
    // named apart from what is armed to stop it (issue #865): a caller who
    // set one reads "no breakpoint is armed" as "it was not registered".
    const logging = why.loggingSummary ? `; ${loggingClause(why.loggingSummary)}` : '';
    const stepClause = why.inFlightStep
      ? `; a ${why.inFlightStep.kind} sent ${why.inFlightStep.ageSeconds}s ago has not paused`
      : '';
    if (why.armedSummary) {
      const pauseCondition = why.inFlightStep
        ? `if that step or an armed stop lands (some debug engines can drop a step — see docs/KNOWN_ISSUES.md)`
        : `when the program gets there`;
      return `The program is still running after ${seconds}s without reaching ${why.armedSummary}${logging}${stepClause}. ` +
        `Nothing was cancelled: what is armed stays armed, and the session becomes 'paused' ${pauseCondition}. ` +
        `Call wait_for_stop again to keep waiting, or pause_execution to interrupt it.` +
        (why.attachBreakpointClause ? ` ${why.attachBreakpointClause}` : '');
    }
    const stepFallback = why.inFlightStep
      ? `unless that ${why.inFlightStep.kind} (or a pause) lands — some debug engines can drop a step (see docs/KNOWN_ISSUES.md) —`
      : `unless a step or a pause is still in flight,`;
    // No uncaught exception will stop the program (issues #1009, #1032): the
    // caller opted out, the adapter cannot, or nobody asked — a crash runs to
    // the exit, and promising a stop for it would describe a default this
    // launch does not have.
    if (why.noUncaughtStop) {
      return `The program is still running after ${seconds}s${logging}${stepClause}, and nothing is armed to stop it ` +
        `(no ${why.loggingSummary ? 'pausing ' : ''}breakpoint, and no exception filter — ${noUncaughtStopClause(why.noUncaughtStop)}): ` +
        `${stepFallback} it will only report its exit. ` +
        `Call wait_for_stop again to wait for it, or pause_execution to interrupt it.`;
    }
    return `The program is still running after ${seconds}s${logging}${stepClause}, and no ${why.loggingSummary ? 'pausing ' : ''}breakpoint ` +
      `or caught-exception filter is armed to stop it: ${stepFallback} it will stop ` +
      `only for an uncaught exception the debugger catches by default, or report its exit. Call wait_for_stop ` +
      `again to wait for either, or pause_execution to interrupt it.`;
  },

  /**
   * wait_for_stop on a session that has no debuggee yet (issue #849).
   * Used in: src/session/execution/execution-controller.ts
   */
  /**
   * hot_reload on a language whose policy has no live update (issue #876).
   * Used in: src/session/live-update/live-update-controller.ts
   */
  hotReloadNotSupported: (language: string) =>
    `hot_reload is not supported by the ${language} adapter: it has no live code update (Flutter hot reload and Java class redefinition are the ones today). Edit, then restart_debugging.`,

  waitForStopNotStarted: () =>
    'Nothing to wait for: this session has not been started. Call start_debugging (or attach_to_process) first.',

  /**
   * The session a wait_for_stop was waiting on was closed underneath it
   * (issue #849).
   * Used in: src/session/execution/execution-controller.ts
   */
  sessionClosedWhileWaiting: (sessionId: string) =>
    `Session ${sessionId} was closed while waiting for a stop.`,

  /**
   * A launch answered while the program is still running (issues #815, #823,
   * #826): the short hold for its first stop elapsed with no stop and no
   * exit. Not an error, and nothing was cancelled — the stop, if one comes,
   * is collected with wait_for_stop (issue #849). No duration in the text:
   * how long the launch holds is a tunable, not part of the contract. Three
   * wordings: with something armed, what has not been reached and that it
   * stays armed; with nothing armed, why no stop is coming and what can
   * still end the wait; with the debugger off for the launch (issue #749),
   * that no stop is expected.
   * Used in: src/session/launch/debug-launcher.ts
   * @param armedSummary - The armed clauses ("2 breakpoint(s) and an entry stop"); undefined when nothing is armed
   * @param debuggerOffWhy - The debugger-off sentence, when it applies
   * @param loggingSummary - Logpoints the adapter runs on ("1 logpoint(s) that log without stopping"), named apart
   *   because they never stop the program (issue #865); undefined when there are none
   * @param noUncaughtStop - Why no uncaught exception will stop the program (issues #1009, #1032):
   *   the caller opted out, the adapter has no such filter, or none was requested — the unarmed
   *   answer then promises only the exit; undefined when the crash stop is still coming
   */
  launchStillRunning: (armedSummary: string | undefined, debuggerOffWhy?: string, loggingSummary?: string, noUncaughtStop?: NoUncaughtStop) => {
    if (debuggerOffWhy) {
      return `The program is running — ${debuggerOffWhy}. ` +
        `Call wait_for_stop to wait for it to end, or read get_output.`;
    }
    const logging = loggingSummary ? `; ${loggingClause(loggingSummary)}` : '';
    if (armedSummary) {
      return `The program is running and has not reached ${armedSummary} yet${logging}. ` +
        `Nothing was cancelled: what is armed stays armed, and the session will report 'paused' when the program ` +
        `gets there — call wait_for_stop to block until then, or pause_execution to interrupt.`;
    }
    // "no breakpoints" to a caller who set a logpoint reads as "it was not
    // registered" — the first thing checked when a logpoint seems silent.
    if (noUncaughtStop) {
      return `The program is running${logging}${loggingSummary ? ',' : ''} and nothing is armed to stop it ` +
        `(no ${loggingSummary ? 'pausing ' : ''}breakpoints, no entry stop, and no exception filter — ` +
        `${noUncaughtStopClause(noUncaughtStop)}): it will only report its exit. Call wait_for_stop to wait for it, ` +
        `read get_output, or set breakpoints — they take effect on the running program.`;
    }
    return `The program is running${logging}${loggingSummary ? ',' : ''} and nothing is armed to stop it ` +
      `(no ${loggingSummary ? 'pausing ' : ''}breakpoints, no entry stop, no caught-exception filter): it will stop only ` +
      `for an uncaught exception the debugger catches by default, or report its exit. Call wait_for_stop to wait for ` +
      `either, read get_output, or set breakpoints — they take effect on the running program.`;
  },

  /**
   * A launch answered while the launched root is still running AND an adopted
   * child session is already paused (issue #1150): never say "has not reached
   * N breakpoint(s) yet", name the paused child session directly, and point at
   * `pausedChild` so the caller saves a `wait_for_stop` turn.
   */
  launchRunningWithPausedChild: (
    childName: string,
    childSessionId: string,
    reason: string,
    location?: { file: string; line: number },
    hasSnapshot = false
  ) => {
    const where = location ? ` at ${location.file}:${location.line}` : '';
    const snapshotHint = hasSnapshot ? ' (pausedChild carries its stop snapshot)' : '';
    return (
      `The launched process is running, and child session '${childName}' (${childSessionId}) is already paused (${reason})${where}. ` +
      `Inspect, step, or continue session ${childSessionId} directly${snapshotHint}.`
    );
  },

  /**
   * A launch answered while the launched root is still running AND an adopted
   * child session has already ended in an error state (issue #1150).
   */
  launchRunningWithErroredChild: (
    childName: string,
    childSessionId: string,
    detail?: string
  ) =>
    `The launched process is running, while child session '${childName}' (${childSessionId}) ended in an error state${detail ? `: ${detail}` : ''}. ` +
    `Close session ${childSessionId} with close_debug_session to wait past it on the root.`,


  /**
   * The why a session whose current launch runs with the debugger off appends
   * to every answer that would otherwise read in debugger terms (issue #749):
   * `dapLaunchArgs.noDebug` on an adapter that honours it (issue #710) —
   * an unverified breakpoint, a pause that never lands, "not paused" from
   * stepping and inspection. Names the fact and the remedy, never the
   * adapter's own answer, which stays as it came. "No stop is expected"
   * rather than "cannot come": js-debug still lands a pause under the flag.
   * Used in: src/session/debugger-off.ts (`debuggerOffWhy`, the one gate every
   *   surface reads it through — the handlers and controllers never name it)
   */
  debuggerOffForLaunch: DEBUGGER_OFF_FOR_LAUNCH,

  /**
   * The same why for a session that is paused (issue #749): a stop did land
   * — js-debug lands a pause under noDebug — so only the binding clause is
   * still true of it.
   * Used in: src/session/debugger-off.ts
   */
  debuggerOffForLaunchPaused:
    'the debugger is off for this launch (noDebug is true): breakpoints cannot bind; ' +
    'drop noDebug and launch again to debug',

  /**
   * The pending-pause message for a session whose launch runs with the
   * debugger off (issue #749): the pause was sent and accepted, no stop came
   * within the grace window, and — unlike `pausePending` — no stop is
   * promised, since none is expected. An adapter policy's explanation
   * rides along when there is one.
   * Used in: src/session/execution/execution-controller.ts
   * @param graceSeconds - The grace window duration in seconds
   * @param policyHint - The adapter policy's explanation, when it has one
   */
  pausePendingDebuggerOff: (graceSeconds: number, policyHint?: string) =>
    `Pause requested; no 'stopped' event within ${graceSeconds}s — ${DEBUGGER_OFF_FOR_LAUNCH}. ` +
    `wait_for_stop reports a stop if one lands anyway.` +
    (policyHint ? ` ${policyHint}` : ''),

  /**
   * An adapter's own answer with the debugger-off why beside it (issue
   * #749): a refused pause, or one that found no debug target yet.
   * Used in: src/session/execution/execution-controller.ts
   */
  withDebuggerOffWhy: (adapterMessage: string, why: string) => `${adapterMessage} (${why})`,

  /**
   * The step/continue refusal for a session that is not paused, with the
   * why when the launch runs with the debugger off (issue #749).
   * Used in: src/session/execution/execution-controller.ts
   */
  notPaused: (why?: string) => (why ? `Not paused: ${why}` : 'Not paused'),

  /**
   * The evaluate refusal for a session that is not paused, with the why
   * when the launch runs with the debugger off (issue #749).
   * Used in: src/session/inspection/expression-evaluator.ts
   */
  cannotEvaluateNotPaused: (why?: string) =>
    why
      ? `Cannot evaluate: debugger not paused (${why})`
      : 'Cannot evaluate: debugger not paused. Ensure the debugger is stopped at a breakpoint.',

  /**
   * The empty stack trace's note for a session that is not paused, with the
   * why when the launch runs with the debugger off (issue #749).
   * Used in: src/session/inspection/frame-anchor-resolver.ts
   */
  stackTraceNotPaused: (state: string, why?: string) =>
    `Session is not paused (state: ${state}); stack traces are only available while paused${why ? `; ${why}` : ''}.`,

  /**
   * The note on a thread list the debugger answered with a placeholder
   * instead of threads (issue #1643): what it returned at that moment, in the
   * engine's own meaning. `running`: Delve and CodeLLDB list no threads while
   * the program runs. `unavailable`: Delve could not list goroutines just now.
   * Used in: src/server/handlers/execution-tools.ts (list_threads) and
   * src/session/attach/attach-controller.ts (an attach that left the target running)
   */
  threadsUnlisted: (reason: ThreadsUnlistedReason) =>
    reason === 'running'
      ? 'The debugger reported the program running and listed no threads. To inspect threads, pause_execution, then call list_threads again.'
      : 'The debugger listed no threads just now: it answered with a placeholder, not a thread. Call list_threads again, or pause_execution first.',

  /**
   * The `message` an inspection tool puts beside the bare
   * `Session is terminated: <id>` error (issue #1141), worded by what the
   * session is, because the remedy differs: a launched program is run again
   * with restart_debugging; an attach session has no launch to replay and
   * restart_debugging refuses it, so it is attached again; a child session
   * was started by its parent and can do neither.
   * Used in: src/server/handlers/shared.ts (endedSessionExtras)
   * @param kind - What the ended session is
   * @param parentSessionId - The parent's id, for a child session
   */
  endedSessionNothingToInspect: (kind: 'launch' | 'attach' | 'child', parentSessionId?: string) => {
    switch (kind) {
      case 'attach':
        return 'The debugger is no longer attached to the target (it ended, or was detached), so no frames or variables exist. ' +
          'Use attach_to_process to attach again.';
      case 'child':
        return 'The process this child session debugged has ended or was released, so no frames or variables exist. ' +
          `A child session cannot be restarted on its own${parentSessionId ? `: its parent is ${parentSessionId}` : ''}.`;
      case 'launch':
        return 'The program has terminated, so no frames or variables exist. Use restart_debugging to run it again.';
    }
  },

  /**
   * get_local_variables with no frame and the session not paused, with the
   * why when the launch runs with the debugger off (issue #749).
   * Used in: src/server/handlers/inspection-tools.ts
   */
  noStackFramesNotPaused: (why?: string) =>
    why ? `No stack frames available; ${why}.` : 'No stack frames available. The debugger may not be paused.',

  /**
   * Suffix appended to the attach message when the post-attach pause was
   * requested (explicitly or by the default) but no 'stopped' event arrived
   * within the bounded wait, so the response reports state "running" with
   * pending:true while the target will still freeze on its next dispatch
   * (issue #654: attaching to a live server without stopOnEntry:false froze
   * it seconds later with nothing in the response saying a pause was coming)
   * Used in: src/session/attach/attach-controller.ts, src/server/handlers/session-tools.ts
   */
  attachPausePending:
    'post-attach pause pending — the target stops when it next executes code; call wait_for_stop to block until it does ' +
    '(pass stopOnEntry: false to attach without pausing)',

  /**
   * Warning when attach skipped its pause because the breakpoint re-send was
   * not answered by the session that owns the runtime (issue #1146)
   * Occurs when: The adapter may still be working in the target; a pause
   * armed now could fire inside that work, where it is lost or freezes the target
   * Used in: src/session/attach/attach-controller.ts
   */
  attachPauseNotRequested:
    'The post-attach pause was not requested: the debug adapter\'s target session had not answered the breakpoint request, ' +
    'and a pause armed while the adapter is still working in the program can fire inside the adapter\'s own code. ' +
    'The program is running. The server cannot see when the adapter finishes; a breakpoint turning verified in list_breakpoints ' +
    'is the sign that it has. pause_execution pauses the program',

  /**
   * Warning when a breakpoint request reached the adapter but the session
   * that owns the runtime did not answer it in time (issue #1146)
   * Occurs when: A child-mirroring adapter (js-debug) answers on its parent
   * session only; the target's own answer is still outstanding
   * Used in: src/session/breakpoints/breakpoint-controller.ts
   * @param what - The file, or files, the request was for
   */
  breakpointTargetUnanswered: (what: string) =>
    `The debug adapter's target session did not answer the breakpoint request for ${what} in time, ` +
    `so whether the breakpoints are set in the program is not known; list_breakpoints turns to verified if the target reports one bound`,

  /**
   * Warning when a breakpoint request is held back for an armed pause (issue #1146)
   * Occurs when: A pause is pending on the session (the program has run no
   * code since it was requested) and the adapter's breakpoint work can run
   * code in the program, where that pause would fire
   * Used in: src/session/breakpoints/breakpoint-controller.ts
   */
  breakpointHeldForPendingPause:
    'Held: a pause is pending on this session, so this breakpoint request is sent when the program stops. ' +
    'Sending it now would make the debug adapter run its own code in the program, and the pending pause would fire inside that',

  /**
   * Error message for attach verification failures
   * Occurs when: After an attach handshake, the debugger does not report any
   * threads within the verification window — either the attach is dead
   * (issue #124) or the target is slow to become debuggable (issue #143)
   * Used in: src/session/session-manager-operations.ts
   * Default window: 20 seconds, overridable per call via 'verifyTimeout'
   * @param timeoutMs - The verification window in milliseconds
   * @param lastFailure - The last observed failure while polling 'threads'
   */
  attachVerifyFailed: (timeoutMs: number, lastFailure: string) =>
    `Attach did not become debuggable: no threads reported within ${timeoutMs}ms ` +
    `(last failure: ${lastFailure}). If the target is just slow to become debuggable ` +
    `(e.g. a busy or warming JVM), retry with a larger 'verifyTimeout' (ms) on attach_to_process.`,

  /**
   * Error message for an attach the debug adapter itself ended
   * Occurs when: The adapter rejects the attach after reporting itself
   * configured (e.g. CodeLLDB on ptrace EPERM), exits, or drops the DAP
   * socket (js-debug after "Could not connect to debug target") while the
   * attach is being verified — a retry with a larger timeout cannot help.
   * The caller prefixes "Failed to attach: ".
   * Used in: src/session/attach/attach-controller.ts
   * @param failure - The adapter's error, or how it ended plus its last stderr line (issue #897)
   */
  attachAdapterFailed: (failure: string) =>
    `The debug adapter ended the session during attach verification: ${failure}`,

  /**
   * Error message for an attach request the debug adapter answered with its
   * own error response (issue #896)
   * Occurs when: The handshake's DAP 'attach' is refused — js-debug naming
   * the inspector it could not reach — so verification cannot succeed and
   * the attach fails at once with the adapter's reason.
   * The caller prefixes "Failed to attach: ".
   * Used in: src/session/attach/attach-controller.ts
   * @param language - The session language
   * @param reason - The adapter's own text
   */
  attachRejected: (language: string, reason: string) =>
    `The ${language} debug adapter rejected the attach request: ${reason}`,

  /**
   * Error message for adapter ready timeouts
   * Occurs when: Waiting for the debug adapter to be configured times out
   * Used in: src/session/session-manager.ts (logged as warning)
   * Default timeout: 30 seconds
   * @param timeout - The timeout duration in seconds
   */
  adapterReadyTimeout: (timeout: number) =>
    `Timed out waiting for debug adapter to be ready after ${timeout}s. ` +
    `The adapter may have failed to start properly. ` +
    `Check the debug logs for more details.`,

  /**
   * Error message for attach on a language whose adapter has no attach implementation
   * Occurs when: attach_to_process is called for a language whose adapter declares
   * modes.attach === 'none' (e.g. rust, mock)
   * Used in: src/session/session-manager-operations.ts
   * @param language - The session's language
   */
  attachModeNotSupported: (language: string) =>
    `Attach mode is not implemented for '${language}'. ` +
    `Use start_debugging to launch the program instead. ` +
    `See list_supported_languages for per-mode availability.`,

  /**
   * Error message for an attach request that uses an addressing form the
   * language's adapter does not accept (issue #903)
   * Occurs when: attach_to_process names processId, port or a remote host for
   * a language whose factory metadata (modes.attachBy) does not list that
   * form — before any session state changes, so the session stays usable
   * Used in: src/session/attach/attach-addressing.ts
   * @param language - The session's language
   * @param form - The request key that is not accepted
   * @param accepted - The forms the language declares
   * @param hint - The adapter's remedy for this form, when it declares one
   */
  attachAddressingNotAccepted: (
    language: string,
    form: 'processId' | 'port' | 'host',
    accepted: readonly AttachForm[],
    hint?: string
  ) =>
    `'${language}' does not attach by ${form}${hint ? ` — ${hint}` : ''}. ` +
    `Its attach_to_process takes: ${describeAttachForms(accepted)}.`,

  attachProcessIdType: (key: string, value: unknown) => {
    const limit = 64;
    let received: string;
    if (typeof value === 'string') {
      // Bound both the input to JSON escaping and the resulting preview.
      const quoted = JSON.stringify(value.slice(0, limit));
      received = quoted.length > limit ? quoted.slice(0, limit - 2) + '…"' : quoted;
    } else {
      received = Array.isArray(value) ? 'an array' : typeof value === 'object' ? 'an object' : String(value).slice(0, limit);
    }
    return `${key} must be a positive safe integer; received ${received}`;
  },

  attachHostAliasType: (key: string) => `adapterConfig.${key} must be a string. Pass a hostname or IP address.`,

  /**
   * Error message for an attach request that names no addressing at all
   * (issue #903)
   * Occurs when: attach_to_process carries neither processId nor port for a
   * language whose only forms are those two — the adapter would otherwise
   * fail later with its own defaults (JDWP "Port is required", say)
   * Used in: src/session/attach/attach-addressing.ts
   * @param language - The session's language
   * @param accepted - The forms the language declares
   */
  attachAddressingMissing: (language: string, accepted: readonly AttachForm[]) =>
    `'${language}' attach needs ${describeAttachForms(accepted)}; ` +
    `the request named neither processId nor port.`,

  /**
   * The attach answer's message when commands the factory declares as
   * choosing the target (`attachTargetCommandKeys`, issue #1654) were given:
   * the engine debugs what they connect to, so the PID is not named as fact.
   * Used in: src/session/attach/attach-controller.ts
   * @param keys - The declared keys the request gave a value
   */
  attachedToTargetChosenBy: (keys: readonly string[]) =>
    `Attached to the target chosen by ${keys.join(' and ')}`,

  /**
   * Warning beside that message, on the attach answer and on a direct
   * start_debugging attach (issue #1654). Names the keys, never the commands.
   * Used in: src/session/attach/attach-controller.ts, src/session/launch/proxy-launcher.ts
   * @param keys - The declared keys the request gave a value
   * @param processId - The processId the request addressed, if any
   */
  attachTargetChosenByCommands: (keys: readonly string[], processId: number | undefined) =>
    `${keys.join(' and ')} chose the attach target: ` +
    `${processId !== undefined ? `process PID ${processId}` : 'the processId given'} may not be the process being debugged, ` +
    `and the target's host is not known, so set_breakpoint does not check statement or expectedContent against files on this host`,

  /** A launch command list selects the target. Never echo the command text. */
  launchTargetChosenByCommands: (keys: readonly string[]) =>
    keys.join(' and ') + ' chose the launch target. The target is not verified to be on this host, ' +
    'so set_breakpoint refuses statement and skips expectedContent checks against host files. ' +
    'The stale-build warning is withheld and line context is labelled with its host file.',

  /**
   * Refusal of an attach whose language's factory declaration could not be
   * read, twice (issue #1654): no factory, or a factory whose metadata throws.
   * Without it the core cannot tell which keys choose the target. Given before
   * the session changes state.
   * Used in: src/session/attach/attach-addressing.ts (readAttachModes)
   * @param language - The session's language
   */
  attachDeclarationUnreadable: (language: string) =>
    `Attach not started: the '${language}' adapter's declaration of the attach forms and keys it accepts could not be read, ` +
    `so the target this request names cannot be checked. ` +
    `list_supported_languages shows the adapter's status; the session is unchanged, and the attach can be retried.`,

  /**
   * Why a statement anchor was not re-resolved against the file on this host
   * (issue #1654): the run's target is not verified local.
   * Used in: src/session/breakpoints/anchor-resolution.ts
   * @param locality - The run's recorded target locality
   */
  anchorNotReresolved: (locality: AttachTargetLocality) =>
    `not re-resolved: ${describeForeignTarget(locality)}`,

  /**
   * Error message for an attach whose adapterConfig repeats an addressing key
   * of the top-level request with another value (issue #1537, review round 2)
   * Occurs when: attach_to_process carries processId, port or host at the top
   * level and a different one under adapterConfig — adapterConfig is merged
   * over the top-level arguments, so the attach would reach another target
   * than the one the answer names
   * Used in: src/session/attach/attach-addressing.ts (resolveAttachAddress)
   * @param key - The addressing key
   * @param topLevel - The top-level value, as JSON
   * @param inAdapterConfig - The adapterConfig value, as JSON
   */
  attachAddressingConflict: (key: string, topLevel: string, inAdapterConfig: string) =>
    `${key} ${topLevel} and adapterConfig.${key} ${inAdapterConfig} name different targets: ` +
    `adapterConfig is merged over the top-level arguments, so the attach would not reach the target the request names. ` +
    `Pass ${key} once.`,

  attachAliasConflict: (
    left: { name: string; value: unknown },
    right: { name: string; value: unknown },
    different: boolean
  ) => `${left.name} ${JSON.stringify(left.value)} and ${right.name} ${JSON.stringify(right.value)} ` +
    (different ? 'name different targets' : 'name the target in ways that cannot be checked against each other') +
    '. Pass only one.',

  /**
   * Error message for a processId attach that also names a host that is not
   * this machine (issue #903)
   * Occurs when: attach_to_process carries processId and a non-loopback host —
   * a PID is a process on this host, so no language can honour both
   * Used in: src/session/attach/attach-addressing.ts
   * @param language - The session's language
   * @param host - The host the request named
   * @param acceptsPort - Whether the language also attaches by host and port
   */
  attachProcessIdWithRemoteHost: (language: string, host: string, acceptsPort: boolean) =>
    `processId names a process on this host, but host ${host} is not loopback. ` +
    (acceptsPort
      ? `Drop host to attach to the local PID, or attach '${language}' by host and port without processId.`
      : `Drop host: '${language}' attaches to a local PID only.`),

  /**
   * Error message for a launch-shaped tool, or the DAP mirror, called on a
   * child session (the session tree, issue #1081)
   * Occurs when: start_debugging, restart_debugging, attach_to_process,
   * detach_from_process, expose_session or unexpose_session names a session
   * the server created for a process the debuggee started — it was started
   * by its parent, has no launch of its own to run, replay or end, and the
   * mirror follows the root's connection — before any session state changes,
   * the way attachAddressingNotAccepted refuses an undeclared form
   * Used in: src/server/handlers/shared.ts (childSessionRefusal)
   * @param tool - The tool the request named
   * @param sessionId - The child session's id
   * @param parentSessionId - The session that spawned it
   */
  childSessionRefused: (tool: string, sessionId: string, parentSessionId: string) =>
    `\`${tool}\` cannot be used on session ${sessionId}: it is a child session; ` +
    `it was started by its parent (${parentSessionId}). ` +
    `Use the parent's id, or close_debug_session on the child.`,

  /**
   * Refusal of a second source breakpoint on a file and line the session
   * already holds one on, for an engine that keeps one source breakpoint per
   * file and line (issue #1593). Refused before the store changes and before
   * anything is sent, pre-launch and live alike. When the existing breakpoint
   * bound to a different line than it was asked for, names the bound line too
   * so `line`-mode callers can match it to `list_breakpoints`.
   * Used in: src/session/breakpoints/breakpoint-controller.ts
   * @param file - The source file path
   * @param line - The 1-based asked-for line number
   * @param existingBreakpointId - The id of the breakpoint already on that line
   * @param boundLine - Optional 1-based bound line currently held by the existing breakpoint
   */
  duplicateBreakpointOnLine: (
    file: string,
    line: number,
    existingBreakpointId: string,
    boundLine?: number
  ) => {
    const boundNote = boundLine !== undefined && boundLine !== line ? ` (bound at line ${boundLine})` : '';
    return `A source breakpoint already exists at ${file}:${line}${boundNote}. Remove ${existingBreakpointId} with remove_breakpoint before setting a replacement.`;
  },

  /**
   * Message stamped on a later breakpoint held back from a per-file wire batch
   * when a non-unique batch is encountered on a one-breakpoint-per-line engine
   * (issue #1593). Never silently drops the entry.
   * Used in: src/session/breakpoints/breakpoint-controller.ts,
   *   src/proxy/dap-proxy-worker.ts, src/proxy/child-connections.ts
   * @param file - The source file path
   * @param line - The 1-based asked-for line number
   * @param existingBreakpointId - The id of the earlier breakpoint occupying that line, when known
   */
  heldBackDuplicateBreakpointOnLine: (file: string, line: number, existingBreakpointId?: string) =>
    existingBreakpointId !== undefined
      ? `Not sent to the debug engine: ${file}:${line} is already held by breakpoint ${existingBreakpointId}. Remove ${existingBreakpointId} with remove_breakpoint first.`
      : `Not sent to the debug engine: ${file}:${line} is already held by an earlier breakpoint in this file.`,

  /**
   * Synchronous `set_breakpoint` refusal when a policy's `logpoints.validate`
   * rejects a `logMessage` (or compiled logpoint `condition`) up front —
   * JavaScript's logpoint compiler (issue #853) and CodeLLDB 1.12.3's
   * aborting-message guard (issue #1358).
   * Used in: src/server.ts (validateLogPointSupport)
   */
  invalidLogpoint: (reason: string) => `Invalid logpoint: ${reason}`,

  /**
   * Synchronous `set_breakpoint` refusal when a policy's
   * `logpoints.validateCondition` rejects a standalone breakpoint `condition`
   * that would panic the pinned adapter at breakpoint-set time (CodeLLDB 1.12.3
   * `.N` tuple-index `u32` overflow, issue #1358).
   * Used in: src/server.ts (validateBreakpointCondition)
   */
  invalidBreakpointCondition: (reason: string) => `Invalid breakpoint condition: ${reason}`,

  /**
   * Warning when `set_breakpoint` receives `line` + `expectedContent` on a
   * session or source identifier whose content is not checked on this host
   * (issue #1326): states only what was requested and why `expectedContent` was
   * skipped, leaving binding outcomes (queued, refused, unverified, moved,
   * cross-file `boundFile`/`boundLine`, verified) to the response fields that
   * carry them.
   */
  expectedContentNotCheckedWarning: (
    source: ContentUncheckableSource & { requestedLine: number }
  ) =>
    `expectedContent was not checked: ${describeUncheckedExpectedContentReason(source)}. ` +
    `The breakpoint was requested at ${source.file}:${source.requestedLine} by line addressing; ` +
    `verified, line, boundFile, boundLine and message say whether and where it is bound.`,

  /**
   * State-dependent refusal when `set_breakpoint` receives `statement` (with no
   * fallback `line`) where the server cannot read the authoritative source
   * (issues #497, #903, #1326). Returned as `{success: false, error, state}`.
   */
  statementAddressingNotSupported: (source: ContentUncheckableSource & { hasNearLine?: boolean }) => {
    const omitWhat = source.hasNearLine ? 'without statement or nearLine' : 'without statement';
    return source.reason === 'target-path'
      ? `statement addressing is not supported for ${describeContentUncheckableTarget(source.locality, source.file, source.detail)}; ` +
        `use line addressing (file and line, ${omitWhat}) instead.`
      : `statement addressing requires a source file readable by the mcp-debugger server; ` +
        `"${source.file}" is a class name or remote path — use line addressing (file and line, ${omitWhat}) instead.`;
  },

  /**
   * A function breakpoint on a child session of an adapter that arms them
   * through a channel only the session's own program has (js-debug: the CDP
   * bridge of the launched or attached process, issue #295). The child's
   * connection has no such channel and the adapter has no request for
   * them, so nothing is sent and the breakpoint is reported as it is: not
   * armed (issue #1219).
   */
  functionBreakpointsNotArmedInChildSession: () =>
    `Function breakpoints are not armed in a child session: this adapter arms them only in the process the ` +
    `session launched or attached to. Set a line breakpoint in the child's code instead.`,

  /**
   * Refusal of a plain detach on a session that launched its program (issue #1151)
   * Occurs when: detach_from_process is called without terminateProcess on a
   * session whose program it launched. A launched program ends with its
   * session in every adapter, so there is no detach that leaves it running;
   * the answer used to claim one. Refused before any state changes.
   * Used in: src/session/attach/attach-controller.ts
   */
  detachOwnedProgramRefused: () =>
    'detach_from_process leaves a program running, and this program was launched by this session: ' +
    'a launched program ends with its session, so there is nothing to detach from and nothing was changed. ' +
    'To end it now, call close_debug_session, or detach_from_process with terminateProcess: true. ' +
    'To debug a program that must keep running afterwards, start it outside the debugger and use attach_to_process',

  /**
   * Hint appended to launch-toolchain failures on attach-capable languages
   * Occurs when: resolving the language executable for a launch fails, but the
   * adapter supports attach (which may not need the local toolchain at all)
   * Used in: src/session/session-manager-operations.ts
   * @param language - The session's language
   */
  attachMayStillWork: (language: string) =>
    `Attach mode may still be available for '${language}': start the target under its ` +
    `debug server (e.g. rdbg --open, python -m debugpy --listen) and use attach_to_process.`,

  /**
   * Error message for launches gated on a known-unavailable adapter (issue #360)
   * Occurs when: create_debug_session/start_debugging target a language whose
   * toolchain probe already reports unavailable — proceeding would "succeed"
   * while silently running nothing
   * Used in: src/session/session-manager-operations.ts, src/server.ts
   * @param language - The session's language
   * @param reason - The availability reason from the factory validation
   */
  launchUnavailable: (language: string, reason: string) =>
    `Cannot start a '${language}' debug session: ${reason} ` +
    `See list_supported_languages for per-mode availability, or run ` +
    `'mcp-debugger doctor ${language}' on the server host for a diagnosis.`,

  /**
   * Refusal for a start_debugging testRunner preset the language's factory
   * metadata (modes.testRunners) does not declare (issue #985)
   * Occurs when: start_debugging names a testRunner the adapter has no preset
   * for — before any session state changes, so the session stays usable
   * Used in: src/session/launch/test-runner-gate.ts
   * @param language - The session's language
   * @param runner - The testRunner asked for
   * @param available - The presets the language declares (empty when none)
   */
  testRunnerNotAccepted: (language: string, runner: string, available: readonly string[]) =>
    available.length > 0
      ? `'${language}' has no test-runner preset '${runner}'. Its start_debugging testRunner takes: ${available.join(', ')}.`
      : `'${language}' has no test-runner preset (testRunner '${runner}' was asked for). ` +
        `Launch the test file or the runner directly: start_debugging with scriptPath and args, ` +
        `or the launch keys the adapter reads in dapLaunchArgs.`,

  /**
   * Refusal for a start_debugging testTarget without a testRunner (issue #985)
   * Occurs when: the selector names a test inside scriptPath but no runner
   * says how to run it
   * Used in: src/session/launch/test-runner-gate.ts
   */
  testTargetWithoutRunner: () =>
    `testTarget names a test inside scriptPath, but no testRunner says which runner runs it — pass testRunner (for example "pytest").`,

  /**
   * Refusal for a start_debugging testTarget that is not a string (issue #985)
   * Occurs when: the selector arrives as a number, array or object — the
   * transform would drop it and run the whole file instead of the one test
   * Used in: src/session/launch/test-runner-gate.ts
   * @param received - typeof the value sent
   */
  testTargetNotAString: (received: string) =>
    `testTarget must be a string — a test name, "Class::test_name", "test_name[param]" or a node id of scriptPath — got ${received}.`,

  /**
   * Refusal for a dry run of an attach-shaped start_debugging
   * Occurs when: dryRunSpawn is true and dapLaunchArgs carries request:'attach'
   * or __attachMode. Preparing an attach acts on the target process (js-debug
   * signals it to open an inspector port, netcoredbg probes its architecture),
   * which a dry run must not do (issue #812)
   * Used in: src/session/launch/debug-launcher.ts
   */
  dryRunAttachShaped: () =>
    'A dry run cannot check an attach-shaped configuration: preparing an attach acts on the target process ' +
    '(js-debug signals it to open an inspector port, netcoredbg probes its architecture). ' +
    'Use attach_to_process, or drop dryRunSpawn.',

  /**
   * A launch-shaped call arrived while another one on the same session had
   * not returned yet (issue #711). `held` is the operation in flight.
   *
   * "Wait for it to complete" is the right advice for every pairing but one:
   * restart_debugging on a session whose attach is still in flight will not
   * become available when the attach finishes — restart replays a launch
   * configuration and an attach session has none. That pairing gets the
   * terminal answer the post-attach `session.run.attachMode` check would give,
   * which `attachMode` is written too late (after the attach's first awaits)
   * to deliver on its own.
   */
  operationInFlight: (held: InFlightOperation, requestedTool: string) => {
    const inFlight = IN_FLIGHT[held];
    if (held === 'attach' && requestedTool === 'restart_debugging') {
      return `${inFlight}, and restart_debugging is never available for an attach session: ` +
        `there is no launch configuration to replay. Detach and re-attach instead.`;
    }
    // Waiting cannot help either (issue #1325): the close removes the session.
    if (held === 'close') {
      return `${inFlight}, so ${requestedTool} has no session to act on once it returns. ` +
        `Create a new session instead.`;
    }
    return `${inFlight}; wait for it to complete before calling ${requestedTool}.`;
  },

  /**
   * Reason strings for per-mode availability reporting in list_supported_languages
   * Used in: src/utils/language-availability.ts and tests
   */
  modeUnavailableReason: {
    disabled: (language: string) =>
      `Language '${language}' is disabled in this runtime via DEBUG_MCP_DISABLE_LANGUAGES.`,
    notInstalled: (packageName: string) =>
      `Adapter package ${packageName} is not installed.`,
    attachNotImplemented: (language: string) =>
      `The '${language}' adapter does not implement attach mode.`,
    /** Launch-gate fallback when validation failed with an empty errors list */
    launchFallback: (language: string) =>
      `The '${language}' debug adapter is not available in this runtime.`,
    /**
     * The adapter package is on disk but importing it failed, and the failure
     * carried no words of its own (issue #795). The usual reason is the
     * loader's own message, which already says what to do.
     */
    loadFailed: (packageName: string) =>
      `Adapter package ${packageName} is present but could not be loaded.`,
  },

  /**
   * AdapterLoader's verdicts on a failed dynamic import (issue #795). Each is
   * the whole user-facing sentence, so the tool result, the server log and
   * docs/tool-reference.md quote one source.
   */
  adapterLoad: {
    notInstalled: (language: string, packageName: string) =>
      `Failed to load adapter for '${language}' from package '${packageName}'. Adapter not installed. Install with: npm install ${packageName}`,
    /**
     * @param detail the import's own words (Node's `Cannot find package 'x' imported from …`)
     * @param dependency the bare specifier the import could not find, when it named one
     */
    importFailed: (language: string, packageName: string, detail: string, dependency?: string) =>
      `Failed to load adapter for '${language}' from package '${packageName}'. The package is installed but importing it failed: ${detail}` +
      `${dependency ? ` — its dependency '${dependency}' is missing or broken` : ''}. Reinstall it (npm install ${packageName}) or rebuild it.`,
    failed: (language: string, packageName: string, detail: string) =>
      `Failed to load adapter for '${language}' from package '${packageName}'. Error: ${detail}. If the package is installed, try reinstalling or rebuilding.`,
  },
};
