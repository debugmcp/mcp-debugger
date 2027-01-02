/**
 * Session operations facade: the tunables, the OperationsContext wiring, and
 * one-line delegates. No operation body lives here — launch and attach are in
 * src/session/{launch,attach}/ and breakpoint, execution, evaluation, JVM
 * hot-swap and DAP-mirror operations in
 * src/session/{breakpoints,execution,inspection,jvm,mirror}/, all reached
 * through OperationsContext (see operations-context.ts).
 */
import {
  Breakpoint,
  FunctionBreakpoint,
  type ExceptionBreakMode
} from '@debugmcp/shared';
import { SessionManagerData } from './session-manager-data.js';
import type { OperationsContext } from './operations-context.js';
import {
  BreakpointController,
  type FunctionBreakpointNameResolution,
  type FunctionBreakpointRemoval
} from './breakpoints/breakpoint-controller.js';
import { ExecutionController, type ThreadListing } from './execution/execution-controller.js';
import { PauseCoordinator } from './execution/pause-coordinator.js';
import {
  ExpressionEvaluator,
  type EvaluateResult
} from './inspection/expression-evaluator.js';
import {
  LiveUpdateController,
  type HotReloadResult
} from './live-update/live-update-controller.js';
import type { HotReloadArgs } from '@debugmcp/shared';
import { connectionBehaviorOf } from './connection-behavior.js';
import {
  MirrorController,
  type ExposeSessionResult,
  type UnexposeSessionResult
} from './mirror/mirror-controller.js';
import { ProxyLauncher } from './launch/proxy-launcher.js';
import { DebugLauncher } from './launch/debug-launcher.js';
import { AttachController, type AttachRequest } from './attach/attach-controller.js';
import { InFlightGuard } from './in-flight-guard.js';
import { rootOfTree } from './run-facts.js';
import {
  AttachResultData,
  CloseSessionOutcome,
  DetachResultData,
  CustomLaunchRequestArguments,
  DebugResult,
  LaunchResultData,
  PauseResultData,
  StepResultData,
  WaitForStopResultData
} from './session-manager-core.js';

/** Result types for function-breakpoint name resolution and by-name removal (issue #559). */
export type {
  FunctionBreakpointNameResolution,
  FunctionBreakpointRemoval
} from './breakpoints/breakpoint-controller.js';

/** Result type for evaluate expression operations. */
export type { EvaluateResult } from './inspection/expression-evaluator.js';

/** Result type for hot_reload (the adapter's live code update; issue #876). */
export type { HotReloadResult } from './live-update/live-update-controller.js';

/** Result types for expose_session / unexpose_session (issue #217). */
export type {
  ExposeSessionResult,
  UnexposeSessionResult
} from './mirror/mirror-controller.js';

/**
 * Debug operations functionality for session management
 */
export abstract class SessionManagerOperations extends SessionManagerData {
  /**
   * Attach verification window: after an attach handshake completes, DAP
   * 'threads' is polled until the debugger reports at least one thread.
   * If the window elapses without any threads, the attach is reported as a
   * failure instead of a false "paused" success (issue #124).
   * Callers can adjust the window per attach via the 'verifyTimeout' tool
   * argument (issue #143) — smaller for fast failure-by-design probes, larger
   * for targets that are exceptionally slow to become debuggable.
   *
   * The default is deliberately generous: an adapter that dies mid-verify
   * fails fast regardless (the proxyGone latch), so the deadline only ever
   * bites when the adapter is alive but the target is slow to report threads
   * — e.g. js-debug child-session adoption on a heavily loaded host, or a
   * warming JVM — where a false "attach failed" is far worse than a slow
   * genuine failure. The poll exits as soon as threads appear, so healthy
   * attaches never pay for the headroom.
   * Protected so tests can shrink the window.
   */
  protected attachVerifyTimeoutMs = 20000;
  protected attachVerifyIntervalMs = 250;

  /**
   * How long to wait for the 'stopped' event after a post-attach pause
   * (policies with getAttachBehavior().pauseAfterAttach) before reporting
   * PAUSED anyway with a warning. Protected so tests can shrink the window.
   */
  protected attachPauseStopTimeoutMs = 5000;

  /**
   * Grace windows for step and pause operations: how long to wait for the
   * 'stopped' event before returning a truthful "still running" success
   * (data.pending = true). These are NOT deadlines on the debuggee — a step
   * over a long-running call or a pause of a target blocked in native code
   * completes asynchronously via the core handleStopped listener, which has
   * no timeout. Protected so tests can shrink the windows.
   */
  protected stepGraceMs = 5000;
  protected pauseGraceMs = 5000;

  /**
   * The two waits after a launch's handshake (launch-readiness.ts; issues
   * #815, #823, #826). `launchReadyCeilingMs` is how long the adapter gets to
   * report the program launched — or to deliver the entry stop a stopOnEntry
   * launch asked for, which is certain to come — before the launch is
   * answered as never having become ready. `launchHoldMs` is how long a
   * launched program's first stop is then held for before start_debugging
   * answers with the session as it is (RUNNING, data.pending = true): one
   * value for every adapter and whatever is armed, sized from measured
   * launch-to-first-stop latency — at most 172 ms across the nine language
   * adapters on an idle machine, 678 ms with every core saturated — and kept
   * out of the tool contract so it can be retuned. Neither is a deadline on
   * the debuggee: a stop that lands later is reported by handleStopped and
   * collected with wait_for_stop. Protected so tests can shrink the windows.
   */
  protected launchReadyCeilingMs = 30000;
  protected launchHoldMs = 1000;

  /**
   * How long wait_for_stop waits when the caller names no timeout (issue
   * #849). Not a deadline on the debuggee: a wait that runs out answers
   * `pending: true` and can simply be called again. Protected so tests can
   * shrink the window.
   */
  protected waitForStopDefaultMs = 30000;

  /**
   * Bound on the stop snapshot's locals read (issue #982): how long a PAUSED
   * answer waits for scopes+variables before shipping without `locals` (the
   * snapshot note then says what expired). Not a deadline on the debuggee —
   * the underlying DAP request keeps its own timeout and merely outlives the
   * answer. Protected so tests can shrink the window.
   */
  protected snapshotLocalsTimeoutMs = 2000;

  /**
   * The view of this facade that the operation collaborators get. Every member
   * is late bound (arrows for methods, getters for fields and tunables) so that
   * reassigning `selectPolicy` or writing `stepGraceMs` on a live instance —
   * which the tests do — is seen by the collaborators too.
   */
  protected buildOperationsContext(): OperationsContext {
    // An arrow rather than a `this` alias, so each getter below resolves the
    // facade when it is read instead of closing over a snapshot.
    const facade = () => this;
    return {
      get logger() { return facade().logger; },
      targetChangeInFlight: id => this.targetChangeInFlight(id),
      get fileSystem() { return facade().fileSystem; },
      get adapterRegistry() { return facade().adapterRegistry; },
      get proxyManagerFactory() { return facade().proxyManagerFactory; },
      get launchValidationCache() { return facade().launchValidationCache; },
      get logDirBase() { return facade().logDirBase; },
      get defaultDapLaunchArgs() { return facade().defaultDapLaunchArgs; },
      tunables: {
        get attachVerifyTimeoutMs() { return facade().attachVerifyTimeoutMs; },
        get attachVerifyIntervalMs() { return facade().attachVerifyIntervalMs; },
        get attachPauseStopTimeoutMs() { return facade().attachPauseStopTimeoutMs; },
        get stepGraceMs() { return facade().stepGraceMs; },
        get pauseGraceMs() { return facade().pauseGraceMs; },
        get launchReadyCeilingMs() { return facade().launchReadyCeilingMs; },
        get launchHoldMs() { return facade().launchHoldMs; },
        get waitForStopDefaultMs() { return facade().waitForStopDefaultMs; },
        get snapshotLocalsTimeoutMs() { return facade().snapshotLocalsTimeoutMs; }
      },
      getSession: (sessionId) => this._getSessionById(sessionId),
      updateSession: (sessionId, updates) => this.sessionStore.update(sessionId, updates),
      updateState: (session, newState, write) => this._updateSessionState(session, newState, write),
      get stateShadow() { return facade().stateShadow; },
      onStateChange: (sessionId, listener) => this.onSessionStateChange(sessionId, listener),
      onSubtreeChange: (sessionId, listener) => this.onSubtreeStateChange(sessionId, listener),
      descendantsOf: (sessionId) => this.descendantsDepthFirst(sessionId),
      selectPolicy: (language) => this.selectPolicy(language),
      selectStorePolicy: (language) => this.sessionStore.selectPolicy(language),
      clientBehaviorOf: (session) => connectionBehaviorOf(session, this.selectPolicy(session.language)),
      findFreePort: () => this.findFreePort(),
      setupProxyEventHandlers: (session, proxyManager, effectiveLaunchArgs) =>
        this.setupProxyEventHandlers(session, proxyManager, effectiveLaunchArgs),
      stopView: (session, proxyManager) =>
        this.stopView(session, proxyManager),
      stopProxyPreservingSession: (session) => this.stopProxyPreservingSession(session),
      closeSession: (sessionId) => this.closeSession(sessionId),
      closeSessionReporting: (sessionId, options) => this.closeSessionReporting(sessionId, options),
      releaseDescendants: (session, answers) => this.releaseDescendants(session, answers),
      beginSubtreeClose: (sessionId) => this.beginSubtreeClose(sessionId),
      settleInFlightChildReleases: (sessionId, options) => this.settleInFlightChildReleases(sessionId, options),
      getStackTraceDetailed: (sessionId, threadId, includeInternals, opts) =>
        this.getStackTraceDetailed(sessionId, threadId, includeInternals, opts),
      extractLocalsFromResolved: (sessionId, stackResult, opts) =>
        this.extractLocalsFromResolved(sessionId, stackResult, opts),
      redactionEnabled: () => this.redactionEnabled(),
      snapshotEnabled: () => this.snapshotEnabled(),
      variableAccessMode: () => this.variableAccessMode(),
      get logMessageCheckers() { return facade().logMessageCheckers; },
      logpointChecker: (session) => this.logpointCheckerOf(session)
    };
  }

  /**
   * The collaborators the debug operations are split across, as field
   * initializers in dependency order (the launcher and the attach controller
   * take the proxy launcher and the breakpoint controller). Call sites always
   * go through the field (`this.breakpoints.syncBreakpointsForFile(...)`) and
   * never capture a method off it, so a test can spy on any method of any of
   * them. Collaborator-to-collaborator references ARE captured at
   * construction: `DebugLauncher` and `AttachController` hold the
   * `proxyLauncher` / `breakpoints` instances — their methods still resolve
   * at call time, so instance spies work, but reassigning one of these
   * fields after construction is not observed. The launcher and the attach
   * controller share one `InFlightGuard` (issue #711): a launch, restart or
   * attach still being awaited refuses any other launch-shaped call on the
   * session, and `restartDebugging` replays the launch under its own claim
   * (through the launcher's private launch sequence, not this facade's
   * `startDebugging`). The guard also holds the session's ending in flight,
   * a close or a detach, which an overlapping close or detach joins (issue
   * #1325).
   */
  protected readonly opsContext: OperationsContext = this.buildOperationsContext();
  protected readonly inFlight = new InFlightGuard();
  protected readonly breakpoints = new BreakpointController(this.opsContext);
  protected readonly pauseCoordinator = new PauseCoordinator(this.opsContext);
  protected readonly execution = new ExecutionController(this.opsContext, this.pauseCoordinator);
  protected readonly evaluator = new ExpressionEvaluator(this.opsContext, this.frameAnchorResolver);
  protected readonly liveUpdate = new LiveUpdateController(this.opsContext, this.breakpoints);
  protected readonly mirror = new MirrorController(this.opsContext);
  protected readonly proxyLauncher = new ProxyLauncher(this.opsContext);
  protected readonly launcher = new DebugLauncher(
    this.opsContext,
    this.proxyLauncher,
    this.breakpoints,
    this.inFlight
  );
  protected readonly attach = new AttachController(
    this.opsContext,
    this.proxyLauncher,
    this.breakpoints,
    this.pauseCoordinator,
    this.inFlight
  );

  /**
   * Whether a call that may change the target of `sessionId`'s tree holds its
   * claim (issue #1654): an attach or a start/restart that may select a different target.
   * Claims are taken on roots only (a child is refused by name), so a child
   * reads its root's.
   */
  targetChangeInFlight(sessionId: string): boolean {
    const session = this.sessionStore.get(sessionId);
    if (!session) return false;
    const root = rootOfTree(session, (id) => this.sessionStore.get(id));
    return this.inFlight.targetChangeInFlight(root.id);
  }

  /**
   * Start (or dry-run) a launch-mode debug session. Delegates to the launcher,
   * which owns the launch sequence end to end.
   */
  async startDebugging(
    sessionId: string,
    scriptPath: string,
    scriptArgs?: string[],
    dapLaunchArgs?: Partial<CustomLaunchRequestArguments>,
    dryRunSpawn?: boolean,
    adapterLaunchConfig?: Record<string, unknown>,
    breakOnExceptions?: ExceptionBreakMode
  ): Promise<DebugResult<LaunchResultData>> {
    return this.launcher.startDebugging(
      sessionId,
      scriptPath,
      scriptArgs,
      dapLaunchArgs,
      dryRunSpawn,
      adapterLaunchConfig,
      breakOnExceptions
    );
  }

  /**
   * Restart the debuggee by replaying the last real launch (issue #238).
   */
  async restartDebugging(sessionId: string): Promise<DebugResult<LaunchResultData>> {
    return this.launcher.restartDebugging(sessionId);
  }

  /**
   * Set a line breakpoint. Delegates to the breakpoint controller, which owns
   * the store and the DAP re-send.
   */
  async setBreakpoint(
    sessionId: string,
    bp: {
      /** Validated/translated by server.ts before reaching here */
      file: string;
      /** Resolved line (anchors are resolved to a line in the server layer) */
      line: number;
      condition?: string;
      suspendPolicy?: 'all' | 'thread';
      logMessage?: string;
      /** Set only in assert/content addressing modes (loud snapping, #271) */
      requestedLine?: number;
      /** Content anchor for restart re-resolution (content mode, #271) */
      anchor?: { statement: string; nearLine?: number };
    }
  ): Promise<{ breakpoint: Breakpoint; warning?: string }> {
    return this.breakpoints.setBreakpoint(sessionId, bp);
  }

  /**
   * Resolve a function-breakpoint name through the session's adapter policy
   * (issue #559) — the shared answer behind set_breakpoint and
   * remove_breakpoint.
   */
  resolveFunctionBreakpointName(
    sessionId: string,
    requestedName: string
  ): FunctionBreakpointNameResolution {
    return this.breakpoints.resolveFunctionBreakpointName(sessionId, requestedName);
  }

  /**
   * Remove every function breakpoint a name addresses, in one DAP re-send
   * (issue #559).
   */
  async removeFunctionBreakpointsByName(
    sessionId: string,
    requestedName: string
  ): Promise<FunctionBreakpointRemoval> {
    return this.breakpoints.removeFunctionBreakpointsByName(sessionId, requestedName);
  }

  /**
   * Set a function (symbol-addressed) breakpoint (issue #271 phase 3).
   */
  async setFunctionBreakpoint(
    sessionId: string,
    bp: {
      functionName: string;
      condition?: string;
    }
  ): Promise<{ breakpoint: FunctionBreakpoint; warning?: string }> {
    return this.breakpoints.setFunctionBreakpoint(sessionId, bp);
  }

  /**
   * Remove one breakpoint by its id (the id returned by setBreakpoint).
   */
  async removeBreakpoint(
    sessionId: string,
    breakpointId: string
  ): Promise<{ removed?: Breakpoint | FunctionBreakpoint; warning?: string }> {
    return this.breakpoints.removeBreakpoint(sessionId, breakpointId);
  }

  /**
   * Remove ALL breakpoints at a file:line location.
   */
  async removeBreakpointsByLocation(
    sessionId: string,
    file: string,
    line: number
  ): Promise<{ removed: Breakpoint[]; warning?: string }> {
    return this.breakpoints.removeBreakpointsByLocation(sessionId, file, line);
  }

  /**
   * Remove all of the session's breakpoints, or all breakpoints in one file.
   */
  async clearBreakpoints(
    sessionId: string,
    file?: string
  ): Promise<{ cleared: number; files: string[]; warning?: string }> {
    return this.breakpoints.clearBreakpoints(sessionId, file);
  }

  /** Step over the current line. */
  async stepOver(sessionId: string): Promise<DebugResult<StepResultData>> {
    const held = this.breakpointsHeldFor(sessionId);
    if (held) await held;
    return this.execution.stepOver(sessionId);
  }

  /** Step into the call on the current line. */
  async stepInto(sessionId: string): Promise<DebugResult<StepResultData>> {
    const held = this.breakpointsHeldFor(sessionId);
    if (held) await held;
    return this.execution.stepInto(sessionId);
  }

  /** Step out of the current frame. */
  async stepOut(sessionId: string): Promise<DebugResult<StepResultData>> {
    const held = this.breakpointsHeldFor(sessionId);
    if (held) await held;
    return this.execution.stepOut(sessionId);
  }

  /** Resume the debuggee, after any breakpoint requests of the caller's that were held for a pause. */
  async continue(sessionId: string): Promise<DebugResult> {
    // No `await` unless there is something to wait for: even `await
    // undefined` costs a turn of the event loop.
    const held = this.breakpointsHeldFor(sessionId);
    if (held) await held;
    return this.execution.continue(sessionId);
  }

  /**
   * The core's own resume of a stop no caller was shown (an entry stop with
   * `stopOnEntry` off): at once, inside the stop's own call stack, or a
   * waiter sees the stop (issue #849). It does not wait at the caller's gate
   * above. Requests still held go out through the state change it causes,
   * as they would for any running program.
   */
  protected resumeUnseenStop(sessionId: string): Promise<DebugResult> {
    return this.execution.continue(sessionId, { unseen: true });
  }

  /**
   * Before a caller's resume runs the program again: the breakpoint requests
   * that were held for an armed pause and are being sent now that it landed,
   * and any queued behind them (issue #1146). A resume must not outrun them.
   * Synchronous when there is nothing to wait for, which is every case but
   * that one.
   */
  private breakpointsHeldFor(sessionId: string): Promise<void> | undefined {
    return this.breakpoints.heldInFlight(sessionId);
  }

  /** Pause a running debuggee. */
  async pause(sessionId: string, threadId?: number): Promise<DebugResult<PauseResultData>> {
    return this.execution.pause(sessionId, threadId);
  }

  /** List the debuggee's threads, and why none is listed when the engine listed a placeholder (issue #1643). */
  async listThreads(sessionId: string): Promise<ThreadListing> {
    return this.execution.listThreads(sessionId);
  }

  /**
   * Block until the session next pauses or ends, or the timeout passes
   * (issue #849).
   */
  async waitForStop(
    sessionId: string,
    timeoutMs?: number,
    signal?: AbortSignal
  ): Promise<DebugResult<WaitForStopResultData>> {
    return this.execution.waitForStop(sessionId, timeoutMs, signal);
  }

  /**
   * Evaluate an expression in the paused debuggee's frame.
   */
  async evaluateExpression(
    sessionId: string,
    expression: string,
    frameId?: number,
    timeoutMs?: number
  ): Promise<EvaluateResult> {
    return this.evaluator.evaluateExpression(sessionId, expression, frameId, timeoutMs);
  }

  /**
   * Attach to a running process. Delegates to the attach controller, which
   * owns the attach sequence including thread verification.
   */
  async attachToProcess(
    sessionId: string,
    attachConfig: AttachRequest
  ): Promise<DebugResult<AttachResultData>> {
    return this.attach.attachToProcess(sessionId, attachConfig);
  }

  /**
   * Detach from the debugged process without terminating it.
   */
  async detachFromProcess(
    sessionId: string,
    terminateProcess: boolean = false
  ): Promise<DebugResult<DetachResultData>> {
    return this.attach.detachFromProcess(sessionId, terminateProcess);
  }

  /**
   * close_debug_session (issue #1325): the close, as one ending of the
   * session that an overlapping close or detach joins. Delegates to the
   * attach controller, which owns both endings. The server's exit and the
   * idle policy close through closeSessionReporting directly.
   */
  async closeDebugSession(sessionId: string): Promise<CloseSessionOutcome> {
    return this.attach.closeSession(sessionId);
  }

  /**
   * Apply changed code to the running program and keep its state — the adapter's own live
   * update behind `hot_reload` (issue #876): Flutter hot reload, Java class redefinition.
   */
  async hotReload(sessionId: string, args: HotReloadArgs = {}, timeoutMs?: number): Promise<HotReloadResult> {
    return this.liveUpdate.hotReload(sessionId, args, timeoutMs);
  }

  /**
   * Open a read-only DAP mirror endpoint for IDE attach (issue #217).
   */
  async exposeSession(sessionId: string): Promise<ExposeSessionResult> {
    return this.mirror.exposeSession(sessionId);
  }

  /**
   * Close the session's mirror endpoint (issue #217).
   */
  async unexposeSession(sessionId: string): Promise<UnexposeSessionResult> {
    return this.mirror.unexposeSession(sessionId);
  }
}
