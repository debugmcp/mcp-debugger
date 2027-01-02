/**
 * Attach-mode sessions: `attach_to_process` and `detach_from_process`, and
 * the session's ending by `close_debug_session`, which a detach joins and
 * which joins a detach (issue #1325: one confirmed release per session,
 * whatever overlaps).
 *
 * An attach is a launch whose configuration says `request: 'attach'`, so the
 * proxy comes up through the same ProxyLauncher. What is attach-specific is
 * everything around it: the verifyTimeout override, the fail-fast gate for
 * languages that declare no attach mode, the policy handshake, and — because
 * a completed handshake proves nothing about the target — the thread
 * verification and post-attach pause in attach-verification.ts before PAUSED
 * is reported. A failure after the proxy exists tears it down
 * session-preservingly and reports the proxy-log pointers alongside the error.
 */
import { withChildWarnings, type EndingFields, inactiveDetach, failedDetach, endingFor, joinedDetach } from '../endings/composer.js';
import { EndingEvidence } from '../endings/evidence.js';
import type { ManagedSession } from '../session-store.js';
import type { DebugProtocol } from '@vscode/debugprotocol';
import { bindStop, type BoundStopReader } from '../inspection/bound-stop-reader.js';
import { resolveDapTimeoutOverride } from '../dap-request-helpers.js';
import {
  SessionState,
  SessionLifecycleState,
  isTerminalSessionState,
  isLoopbackHost,
  type ExceptionBreakMode
} from '@debugmcp/shared';
import { attachAliasValue, attachPortHost, classifyAttachAddressing, endpointPort, parseAttachUri, readAttachModes } from './attach-addressing.js';
import { ErrorMessages } from '../../utils/error-messages.js';
import { dapSourcePath } from '../../utils/dap-source.js';
import { DapResponseError } from '../../proxy/dap-response-error.js';
import type {
  AttachResultData,
  CloseSessionOutcome,
  CustomLaunchRequestArguments,
  DebugResult,
  DetachResultData
} from '../session-manager-core.js';
import type { AttachContext } from '../operations-context.js';
import type { BreakpointController } from '../breakpoints/breakpoint-controller.js';
import { logpointChecksField } from '../breakpoints/logpoint-checks.js';
import { buildWithheldBreakpointLaunchWarning } from '../breakpoints/launch-warnings.js';
import { failProxySetup, sessionRemovedDuringTeardown } from '../launch/proxy-failure-diagnostics.js';
import type { ProxyLauncher } from '../launch/proxy-launcher.js';
import { recordExceptionArming } from '../launch/launch-arming.js';
import { verifyAttachThreads } from './attach-verification.js';
import { ATTACH_ANCHOR_BOUNDS, selectStopAnchor } from '../inspection/stop-anchor.js';
import { landingFields } from '../inspection/stop-location.js';
import { arrival } from '../inspection/arrival.js';
import { pauseAllThreadId, type PauseCoordinator } from '../execution/pause-coordinator.js';
import { refuseChildSession, type EndingRecord, type InFlightGuard, type SessionEnding } from '../in-flight-guard.js';
import { releaseAttachedTarget, type TargetRelease } from './target-release.js';

/** The attach_to_process arguments as the session layer receives them. */
export interface AttachRequest {
  port?: number;
  host?: string;
  processId?: number | string;
  timeout?: number;
  sourcePaths?: string[];
  stopOnEntry?: boolean;
  justMyCode?: boolean;
  verifyTimeout?: number;
  breakOnExceptions?: ExceptionBreakMode;
  adapterConfig?: Record<string, unknown>;
}

/**
 * The thread of a stop the debugger has already reported for this attach, when the
 * session is paused on it. A separate function on purpose: inside attachToProcess the
 * flow analysis still holds the state the controller set itself, while the stop
 * handler has moved it on since.
 */
function observedAttachStopThread(session: ManagedSession): number | undefined {
  return session.state === SessionState.PAUSED ? session.lastStop?.threadId : undefined;
}

export class AttachController {
  constructor(
    private readonly ctx: AttachContext,
    private readonly proxyLauncher: ProxyLauncher,
    private readonly breakpoints: BreakpointController,
    private readonly pauseCoordinator: PauseCoordinator,
    /** Shared with the launcher: one launch-shaped call per session at a time (#711) */
    private readonly inFlight: InFlightGuard
  ) {}

  /**
   * Attach to a running process for debugging. Claims the session for the
   * whole call (issue #711): a concurrent start_debugging,
   * restart_debugging or attach_to_process is refused instead of tearing
   * down the proxy this attach is still bringing up. Claimed before the
   * first await so a same-tick call cannot race it.
   */
  async attachToProcess(
    sessionId: string,
    attachConfig: AttachRequest
  ): Promise<DebugResult<AttachResultData>> {
    // An attach may change the session's target: until it records where the
    // new one lives, the run reads as not verified local (issue #1654).
    return this.inFlight.run(sessionId, 'attach', 'attach_to_process', this.ctx, () =>
      this.attach(sessionId, attachConfig),
      () => true
    );
  }

  /** The attach sequence proper; the caller holds the session's in-flight claim. */
  private async attach(
    sessionId: string,
    attachConfig: AttachRequest
  ): Promise<DebugResult<AttachResultData>> {
    const session = this.ctx.getSession(sessionId);
    this.ctx.logger.info(
      `[SessionManager] Attempting to attach to process for session ${sessionId}`,
      attachConfig
    );

    // The verification-window override is consumed by the thread-discovery
    // loop below, not by the adapter — strip it from the config that becomes
    // the DAP attach arguments. Validate before any state mutation.
    // breakOnExceptions maps to setExceptionBreakpoints, not attach args —
    // strip it too and thread it through the proxy config instead.
    // adapterConfig is merged by ProxyLauncher.start (the same slot launch uses
    // for adapterLaunchConfig, issue #336) — strip it here so the wrapper key
    // itself cannot leak into the DAP attach arguments.
    const { verifyTimeout, breakOnExceptions, adapterConfig, ...adapterAttachConfig } = attachConfig;
    if (adapterConfig && adapterConfig.stopOnEntry !== undefined) {
      this.ctx.logger.warn(
        '[SessionManager] adapterConfig.stopOnEntry reaches the adapter (and is what the stop-reason reading of the ' +
          'attach\'s initial stop follows) but does not affect post-attach pause verification; prefer the top-level ' +
          'stopOnEntry parameter'
      );
    }
    // Same rules as every per-request 'timeout' override: positive finite
    // milliseconds, clamped to the shared maximum (issue #142).
    const verifyTimeoutCheck = resolveDapTimeoutOverride(
      verifyTimeout,
      'SessionManager',
      this.ctx.logger,
      'verifyTimeout'
    );
    if (verifyTimeoutCheck.error) {
      return { success: false, state: session.state, error: verifyTimeoutCheck.error };
    }
    const verifyTimeoutOverride = verifyTimeoutCheck.timeoutMs;
    const hasMetadata = typeof this.ctx.adapterRegistry.getFactoryMetadata === 'function';
    // A declaration that could not be read is not one that declares nothing
    // (issue #1654): the attach is refused by name, before state changes.
    const declaration = hasMetadata
      ? await readAttachModes(session.language, (language) => this.ctx.adapterRegistry.getFactoryMetadata(language))
      : { ok: true as const, modes: undefined };
    if (!declaration.ok) {
      this.ctx.logger.warn(`[SessionManager] ${declaration.error}`);
      return { success: false, state: session.state, error: declaration.error };
    }
    const factoryMeta = { modes: declaration.modes };
    const aliases = factoryMeta.modes?.attachAliases;

    // Languages whose adapter declares no attach implementation fail fast,
    // before any state mutation (issue #331). Only an explicit 'none'
    // declaration is enforced — absent metadata falls through to the
    // adapter's natural behavior.
    // getFactoryMetadata is on IAdapterRegistry (issue #435 part 4); the
    // runtime guard stays for partial registry doubles, but skipping the
    // gate must never be silent — that is the fail-open degradation the
    // typed surface exists to expose.
    if (factoryMeta?.modes?.attach === 'none') {
      return {
        success: false,
        state: session.state,
        error: ErrorMessages.attachModeNotSupported(session.language)
      };
    }
    const verdict = classifyAttachAddressing(session.language, attachConfig, factoryMeta?.modes);
    if (!verdict.ok) {
      return { success: false, state: session.state, error: verdict.error };
    }
    if (!hasMetadata) {
      this.ctx.logger.warn(
        `[SessionManager] adapterRegistry has no getFactoryMetadata; skipping the attach-'none' ` +
          `enforcement gate for '${session.language}'.`
      );
    } else if (factoryMeta?.modes !== undefined && !verdict.declared) {
      this.ctx.logger.warn(
        `[SessionManager] '${session.language}' declares no modes.attachBy; the attach-addressing gate is skipped.`
      );
    }
    const processId = verdict.resolvedProcessId;
    const targetLocality = verdict.locality;
    // Commands under adapterConfig chose the target (issue #1654): the PID is
    // not what the engine attaches to, and no endpoint of this request is.
    const targetChosenBy = verdict.targetChosenBy;

    if (session.proxyManager) {
      this.ctx.logger.warn(
        `[SessionManager] Session ${sessionId} already has an active proxy. Terminating before attaching.`
      );
    }
    // A live run or a child is replaced here; no state is written for it.
    // Its children are counted before the teardown closes them, and the
    // replacement is noted once the teardown has detached the run's listeners.
    const replacing = this.ctx.stateShadow.replacementFacts(session);
    await this.ctx.stopProxyPreservingSession(session);
    this.ctx.stateShadow.noteReplacement(session, 'attach.replace', replacing);

    // Update to INITIALIZING state and set lifecycle to ACTIVE
    const previousEnding = session.ending;
    // The addressing verdict already accounts for a PID supplied alongside a port.
    const requestedPort = attachConfig.port ?? adapterConfig?.port ?? attachAliasValue(adapterConfig, aliases, 'port');
    // A PID names the target; so do target commands, which no port of this
    // request can then make local again (issue #1654).
    const portAttach = requestedPort !== undefined && processId === undefined && targetChosenBy === undefined;
    this.ctx.updateState(session, SessionState.INITIALIZING, { site: 'attach', event: 'start' });
    session.run.attachMode = true;
    // A breakpoint can arrive during adapter acquisition. A bare port does
    // not establish loopback until the transform tells us what it dials.
    session.run.targetLocality = portAttach ? 'unknown' : targetLocality;
    this.ctx.updateSession(sessionId, {
      sessionLifecycle: SessionLifecycleState.ACTIVE,
    });
    this.ctx.stateShadow.lifecycle(session, SessionLifecycleState.ACTIVE, 'attach');
    session.failureDiagnostics = undefined;
    // Same per-attempt reset as startDebugging: an attach that fails before a
    // proxy exists emits no stop, so a stop left over from a prior run would
    // be reported as this attempt's once the session lands in ERROR (#720).
    session.lastStop = undefined;
    session.snapshotDiffBase = undefined;
    // The previous run's proxy error and exit are not this attempt's either
    // (issue #896): assertTargetPresent below reports lastProxyError.
    session.lastProxyError = undefined;
    session.lastProxyExit = undefined;
    // An attach debugs regardless of any earlier noDebug launch (issue #749).
    session.run.launchDebuggerOff = undefined;

    try {
      // For attach mode, we use a placeholder scriptPath
      // The actual attach logic will be handled by the adapter via dapLaunchArgs
      const placeholderPath = 'attach://remote';

      // Pass attach config through dapLaunchArgs with special request type.
      // stopOnEntry as the adapter will receive it: adapterConfig wins the
      // merge the proxy launcher applies (issue #336), and the core's mode
      // facts — the stop-reason reading of the attach's initial stop (issue
      // #817) and the RUNNING projection — must follow the value that reached
      // the debugger, not a top-level default the adapter never saw. The
      // verification gate below keeps reading the top-level parameter.
      const attachLaunchArgs = {
        ...adapterAttachConfig,
        ...(processId !== undefined && { processId }),
        ...(typeof adapterConfig?.stopOnEntry === 'boolean' ? { stopOnEntry: adapterConfig.stopOnEntry } : {}),
        request: 'attach',
        __attachMode: true  // Internal flag to signal attach mode
      };

      // Attach never receives a policy default (issue #244) — record the
      // user's value (possibly undefined) for read-back symmetry.
      session.run.effectiveBreakOnExceptions = breakOnExceptions;
      const policy = this.ctx.selectPolicy(session.language);

      const attachConfigData = await this.proxyLauncher.start(session, {
        scriptPath: placeholderPath,
        dapLaunchArgs: attachLaunchArgs as Partial<CustomLaunchRequestArguments>,
        adapterLaunchConfig: adapterConfig,
        attachVerdict: verdict,
        breakOnExceptions,
        onAttachConfig: config => {
          // Commands chose the target: no endpoint the transform dials makes it local (issue #1654).
          if (targetChosenBy) return;
          const uri = parseAttachUri(attachAliasValue(config, aliases, 'uri'));
          if (!portAttach && !uri?.hostname) return;
          const host = attachPortHost(attachConfig, config, aliases);
          session.run.targetLocality = host
            ? isLoopbackHost(host) ? 'loopback' : 'remote'
            : 'unknown';
        }
      });
      const portHost = attachPortHost(attachConfig, attachConfigData, aliases);
      const endpoint = aliases ? attachAliasValue(attachConfigData, aliases, 'uri') : attachConfigData.vmServiceUri;
      const port = endpointPort(parseAttachUri(endpoint)) ?? attachConfigData.port ?? requestedPort;
      // What the mode arms on this policy, and whether an uncaught exception
      // will stop the target at all (issue #1032) — the same record a launch
      // keeps, so a wait_for_stop on an attached target reads one truth: with
      // no mode the filter the adapter has was simply not requested.
      recordExceptionArming(session, policy, breakOnExceptions, attachConfigData);

      // Perform language-specific handshake if required, mirroring
      // startDebugging. For js-debug the whole DAP sequence — initialize,
      // configurationDone and the DAP 'attach' request itself — is driven
      // here because the proxy worker skips its built-in attach flow for
      // command-queueing policies. Policies without performHandshake are
      // untouched: their attach is performed by the proxy worker.
      if (policy.performHandshake) {
        try {
          await policy.performHandshake({
            proxyManager: session.proxyManager,
            sessionId: session.id,
            dapLaunchArgs: attachLaunchArgs as Partial<CustomLaunchRequestArguments>,
            scriptPath: placeholderPath,
            scriptArgs: undefined,
            breakpoints: session.breakpoints,
            launchConfig: attachConfigData,
            breakOnExceptions,
            resolveSourcePath: dapSourcePath
          });
        } catch (handshakeErr) {
          // The adapter's own answer to the attach request is final (issue
          // #896): js-debug names the inspector it could not reach, and no
          // thread will ever be reported — fail now, in its words. Anything
          // else (a transport failure, a policy fault) keeps the tolerant
          // path: verification decides, and a dropped socket is reported
          // there with the adapter's last stderr line (issue #897).
          if (handshakeErr instanceof DapResponseError && handshakeErr.command === 'attach') {
            throw new Error(ErrorMessages.attachRejected(session.language, handshakeErr.message));
          }
          this.ctx.logger.warn(
            `[SessionManager] Language handshake for attach returned with warning/error: ${
              handshakeErr instanceof Error ? handshakeErr.message : String(handshakeErr)
            }`
          );
        }
      }

      // Async initialization can observe a stop, exit, or a concurrent close.
      // Never resurrect a target that ended while this attach was in flight.
      const assertTargetPresent = (): void => {
        this.ctx.getSession(sessionId);
        if (isTerminalSessionState(session.state) || !session.proxyManager) {
          throw new Error(session.lastProxyError ?? 'Debug target ended during attach');
        }
      };
      assertTargetPresent();
      let attachPausePending = false;

      // Verify the attach actually produced a debuggable target before
      // reporting success (#758): poll DAP 'threads' until the debugger reports
      // at least one thread. A debugger that cannot enumerate any threads after
      // attach is not usable — reporting success would be a lie (issue #124:
      // JS attach reported success + "paused" while the js-debug child
      // session never connected to the target).
      if (!session.proxyManager) {
        throw new Error('Proxy manager is not available after attach initialization');
      }
      const proxyManager = session.proxyManager;

      const verifyTimeoutMs = verifyTimeoutOverride ?? this.ctx.tunables.attachVerifyTimeoutMs;
      const pollIntervalMs = this.ctx.tunables.attachVerifyIntervalMs;
      const verification = await verifyAttachThreads(this.ctx, {
        proxyManager,
        verifyTimeoutMs,
        pollIntervalMs
      });

      if (!verification.ok) {
        const { proxyGone, lastFailure } = verification;
        const reason = proxyGone
          ? ErrorMessages.attachAdapterFailed(lastFailure)
          : ErrorMessages.attachVerifyFailed(verifyTimeoutMs, lastFailure);
        this.ctx.logger.error(`[SessionManager] ${reason} — tearing down proxy for session ${sessionId}`);
        // Thrown with the proxy still attached: the catch below tears it
        // down through failProxySetup — the session-preserving teardown,
        // which also records lastProxyPid for the leaked-worker check
        // (#502). Nulling the handle here first would make that teardown
        // skip its live-proxy branch.
        throw new Error(reason);
      }
      assertTargetPresent();
      const threads: DebugProtocol.Thread[] = verification.threads;
      // The engine listed no thread because the target runs (issue #1643),
      // after accepting the attach: no thread is chosen or cached, and a stop
      // that raced the reading still anchors the attach below.
      const runningUnlisted = verification.unlisted === 'running';

      // The debugger's own stop names the thread to anchor on. A debugger that
      // stops the target on attach (CodeLLDB; the COBOL shim then re-anchors that
      // stop on the thread inside the program, issue #759) has already reported
      // it by the time the threads are listed, and on Windows the first listed
      // thread is routinely a thread-pool worker. Only without such a stop does
      // the name heuristic apply: a thread named "main" (common in JVM
      // debugging), else the first thread.
      const stoppedThreadId = observedAttachStopThread(session);
      const stoppedThread = typeof stoppedThreadId === 'number' ? threads.find(t => t.id === stoppedThreadId) : undefined;
      // The reported stop thread is not always the program's: CodeLLDB reports the
      // attach stop on the break-in thread Windows injects (an ntdll stack), so
      // among the listed threads prefer the first whose stack reaches the program,
      // the reported one first — the verdict the frame-anchor resolver shares
      // (issue #904). A target with no observed stop is running and is never
      // unwound: each rejected unwind would cost up to its own timeout.
      const observed = bindStop(this.ctx, sessionId, session);
      const programThread = stoppedThread && observed
        ? await this.threadReachingProgram(session, observed, threads, stoppedThread.id, verifyTimeoutMs)
        : undefined;
      assertTargetPresent();
      const mainThread = threads.find(t => t.name === 'main');
      // A stop can race the thread-list response; retain its ID even when it
      // is absent from that snapshot (#758).
      const observedThread = stoppedThread ?? (stoppedThreadId !== undefined
        ? { id: stoppedThreadId, name: 'stopped thread' }
        : undefined);
      const chosen: DebugProtocol.Thread | undefined = programThread ?? observedThread ?? mainThread ?? threads[0];
      const discoveredThreadId = chosen?.id;
      if (chosen && discoveredThreadId !== undefined) {
        const rule = programThread
          ? programThread.id === stoppedThreadId ? 'the thread of the observed attach stop' : `the first thread whose stack reaches user code (the stop was reported on ${stoppedThreadId})`
          : observedThread ? 'the thread of the observed attach stop' : mainThread ? 'named main' : 'the first listed';
        this.ctx.logger.info(
          `[SessionManager] Discovered ${threads.length} threads. Using threadId=${discoveredThreadId} (name=${chosen.name}, ${rule})`
        );
        if (observed) observed.setCurrentThreadId(discoveredThreadId);
        else if (session.state !== SessionState.PAUSED) proxyManager.setCurrentThreadId(discoveredThreadId);
        this.ctx.logger.info(`[SessionManager] Set threadId=${discoveredThreadId} for attach mode`);
      } else {
        this.ctx.logger.info(
          '[SessionManager] The debugger reported the target running and listed no thread (issue #1643): no thread is set for attach mode'
        );
      }

      assertTargetPresent();
      // stopOnEntry controls our pause request, not stops the target itself
      // produced while verification was in flight (e.g. a queued breakpoint).
      if (session.state !== SessionState.UNKNOWN && (session.state !== SessionState.PAUSED || !session.lastStop)) {
        this.ctx.updateState(session, SessionState.RUNNING, { site: 'attach.verified', event: 'attach-verified' });
      }

      // Attach parity with the post-launch belt-and-braces re-sync (issues
      // #236/#439, here for #500): breakpoints set before attach_to_process
      // were sent during the handshake, whose responses the policy may
      // discard — and for js-debug the child session only answered its
      // pending stub while adoption was in flight. Re-sending now, with the
      // debuggee-owning session provably live, delivers the authoritative
      // verification. forceFreshEcho: js-debug answers a no-change re-send
      // with an empty echo, and pre-attach breakpoints were already
      // registered via its pending-target queue — without a fresh echo their
      // verified state is unrecoverable (issue #500).
      // A refused re-send is stamped on the records by the send itself; its
      // warning joins the attach result below (issue #754).
      //
      // It runs BEFORE the pause is requested (issue #1146). A pause is armed
      // in the target from the moment it is sent, and it fires in whatever
      // code runs there next. For js-debug this re-send is such code: the
      // fresh echo clears the file and sets it again, js-debug reinstalls
      // its source-map handler when its breakpoint count rises from zero,
      // and that install evaluates a script in every execution context. An
      // armed pause landed inside that evaluation: js-debug then resumed it
      // without reporting it, or Node spun a core and answered nothing more.
      const resync = await this.breakpoints.resyncAll(session, { forceFreshEcho: true });
      assertTargetPresent();
      // The session that owns the runtime never answered the re-send: the
      // adapter may still be working in the target, so no pause is armed.
      let attachPauseSkipped = false;

      if (attachConfig.stopOnEntry !== false) {
        // Some debuggers (rdbg; js-debug attaches with continueOnAttach) do
        // not suspend a running target on attach; issue an explicit pause so
        // the PAUSED state we report is real, and wait for the stop to be
        // observed before reporting it. Sent after thread verification so it
        // reaches the debuggee-owning session (for js-debug the pause is
        // routed to the child session, which exists once threads are
        // reported). A rejected pause means the target is already stopped
        // (e.g. started suspended) — fine, no stop event will follow.
        const attachBehavior = this.ctx.selectPolicy(session.language).getAttachBehavior?.();
        if (attachBehavior?.pauseAfterAttach && resync.unanswered) {
          attachPauseSkipped = true;
          this.ctx.logger.warn(
            `[SessionManager] Post-attach pause not requested for session ${sessionId}: the breakpoint re-send was not answered by the target session (issue #1146)`
          );
        } else if (attachBehavior?.pauseAfterAttach) {
          // Zero, the pause tool's own "no thread known", when the target runs
          // with no thread listed (issue #1643).
          const pauseThreadId = pauseAllThreadId(attachBehavior) ?? discoveredThreadId ?? 0;
          const pauseOutcome = await this.pauseCoordinator.requestPause({
            session,
            proxyManager,
            threadId: pauseThreadId,
            timeoutMs: this.ctx.tunables.attachPauseStopTimeoutMs,
            source: 'attach'
          });
          if (pauseOutcome.status === 'observed') {
            this.ctx.logger.info(
              `[SessionManager] Observed post-attach pause (threadId=${pauseThreadId})`
            );
          } else if (pauseOutcome.status === 'pending') {
            attachPausePending = true;
            this.ctx.logger.warn(
              `[SessionManager] No 'stopped' event within ${this.ctx.tunables.attachPauseStopTimeoutMs}ms after post-attach pause; returning RUNNING with pending=true`
            );
          } else if (pauseOutcome.status === 'rejected') {
            this.ctx.logger.info(
              `[SessionManager] Post-attach pause not needed/accepted: ${pauseOutcome.error instanceof Error ? pauseOutcome.error.message : String(pauseOutcome.error)}`
            );
          }
        }
      }

      assertTargetPresent();
      // Unverified-at-attach function breakpoints get the same launch-style
      // warning (issue #308); bind-late adapters (js/java) stay suppressed
      // inside the builder.
      // Withheld when the re-send itself failed, refused or never answered
      // (issue #754): the cause is in the resync warning, the symptom would
      // restate it.
      const attachFnBpWarning = resync.functionBreakpointsFailed
        ? undefined
        : this.breakpoints.functionBreakpointLaunchWarning(session);

      // Where the attach's stop landed, when it has one (issue #904): the
      // resolver's verdict on the reported thread. An idle js-debug target
      // pauses on a sourceless frame (issue #900), and only a note can say
      // that the frame is not the program's.
      const { landing, snapshot } = session.state === SessionState.PAUSED
        ? await arrival(this.ctx, sessionId, session, 'attach', observed, observed ? discoveredThreadId : undefined)
        : { landing: undefined, snapshot: undefined };
      assertTargetPresent();

      // Named the way the request addressed it: a PID, a host:port, or a
      // debugger URI under adapterConfig (dart, js-debug) — never
      // "localhost:undefined" for a URI attach (issue #903).
      const uri = aliases
        ? endpoint
        : ['vmServiceUri', 'websocketAddress']
          .map((key) => adapterConfig?.[key])
          .find((value): value is string => typeof value === 'string' && value !== '');
      const attachedTo = targetChosenBy
        ? ErrorMessages.attachedToTargetChosenBy(targetChosenBy)
        : processId
        ? `Attached to process PID ${processId}`
        : portAttach
          ? portHost
            ? `Attached to process at ${portHost}:${port}`
            : `Attached to process on port ${port}`
          : uri !== undefined
            ? `Attached to process at ${uri}`
            : 'Attached to process';
      // A late-landing pause must be named in the message, not only flagged:
      // pending:true next to state "running" reads as "nothing happened" to
      // an agent, and the target still freezes on its next dispatch (#654).
      // Landing parity with the other stop answers (issue #982): location,
      // threadId and note — not just the note (issue #900's shape) — plus the
      // snapshot.
      const attachData: AttachResultData = {
        message: attachPausePending
          ? `${attachedTo}; ${ErrorMessages.attachPausePending}`
          : attachedTo,
        ...(attachPausePending ? { pending: true } : {}),
        ...(landing ? landingFields(landing) : {}),
        // What the debugger returned instead of threads, only for an attach
        // that leaves the target running: a stop that raced the reading wins,
        // and its landing speaks (issue #1643).
        ...(runningUnlisted && !landing && !attachPausePending && session.state === SessionState.RUNNING
          ? { note: ErrorMessages.threadsUnlisted('running') }
          : {}),
        ...(snapshot ? { snapshot } : {}),
        ...(session.run.attachFootprint ? { attachFootprint: session.run.attachFootprint } : {}),
        // What the attach's logpoint check said (issue #1334): not checked, and why.
        ...logpointChecksField(session.breakpoints.values())
      };
      // Surface adapterConfig keys the adapter's attach transform dropped
      // (issue #450) and keys forwarded to the adapter unrecognized (issue
      // #466) — "unknown attach keys should either work or warn".
      const droppedKeys = session.run.attachDroppedConfigKeys;
      const forwardedKeys = session.run.attachForwardedUnknownConfigKeys;
      const transformNotices = session.run.attachTransformNotices;
      session.run.attachDroppedConfigKeys = undefined;
      session.run.attachForwardedUnknownConfigKeys = undefined;
      session.run.attachTransformNotices = undefined;
      const attachWithheldWarning = buildWithheldBreakpointLaunchWarning(session);
      // What the attach did not observe comes first: which process it debugs.
      const warningParts: string[] = [
        ...(targetChosenBy ? [ErrorMessages.attachTargetChosenByCommands(targetChosenBy, processId)] : []),
        ...resync.warnings
      ];
      if (attachWithheldWarning) {
        warningParts.push(attachWithheldWarning);
      }
      if (attachPauseSkipped) {
        warningParts.push(ErrorMessages.attachPauseNotRequested);
      }
      if (attachFnBpWarning) {
        warningParts.push(attachFnBpWarning);
      }
      // The adapter's own attach-transform notes (issue #908): Dart's no-auth
      // URI built from host:port, COBOL's build options given without sources.
      if (transformNotices && transformNotices.length > 0) {
        warningParts.push(...transformNotices);
      }
      if (droppedKeys && droppedKeys.length > 0) {
        warningParts.push(
          `adapterConfig key(s) not supported by the ${session.language} attach request were ignored: ${droppedKeys.join(', ')}`
        );
      }
      if (forwardedKeys && forwardedKeys.length > 0) {
        warningParts.push(
          `adapterConfig key(s) not recognized by mcp-debugger were forwarded to the ${session.language} adapter as-is: ${forwardedKeys.join(', ')}`
        );
      }
      if (warningParts.length > 0) {
        attachData.warning = warningParts.join('; ');
      }

      return {
        success: true,
        state: session.state,
        data: attachData
      };
    } catch (error) {
      this.ctx.logger.error(`[SessionManager] Failed to attach to process for session ${sessionId}:`, error);
      // Never leave a live proxy chain behind a failed attach — e.g.
      // ProxyManager.start()'s init timeout rejects after the worker was
      // spawned (issue #337), and the verify failure above throws with the
      // proxy still attached so this is its one teardown. Then surface the
      // same structured diagnostics the launch path returns (issue #551) and
      // log the same full failure record it logs, proxy-log tail included
      // (issue #561) — an attach that dies during proxy initialization used
      // to leave the adapter's own complaint unreadable.
      //
      // A close that arrived while this attach was in flight has sent the
      // session's release and owns the teardown (issue #1325): stopping the
      // worker here would close the connection before the adapter's answer,
      // which is how a target-owned adapter loses the target's port. Wait for
      // that close; its teardown leaves nothing for this one to stop. (An
      // attach that succeeds instead answers while the close waits; the
      // close's ending then refuses the next launch-shaped call.)
      const closing = this.inFlight.ending(sessionId);
      if (closing) {
        await closing.over;
      }
      const diagnosticData = await failProxySetup(this.ctx, session, error, 'attachToProcess');
      session.failureDiagnostics = Object.keys(diagnosticData).length > 0
        ? diagnosticData
        : undefined;
      const message = error instanceof Error ? error.message : String(error);
      // A close that landed during the teardown removed the session; the
      // state write would throw. Report the failure as-is.
      const state = sessionRemovedDuringTeardown(this.ctx, sessionId)
        ? SessionState.STOPPED
        : isTerminalSessionState(session.state) ? session.state : SessionState.ERROR;
      if (state === SessionState.ERROR) {
        // Preparation can fail before this run installs its proxy handlers.
        if (!session.ending || session.ending === previousEnding) session.ending = new EndingEvidence();
        session.ending.observe({ kind: 'error', message });
        this.ctx.updateState(session, SessionState.ERROR, { site: 'attach.failed', event: 'start-failed' });
      }
      if (state === SessionState.STOPPED && session.ending !== previousEnding) {
        session.ending?.observe({ kind: 'start-failed', message });
      }
      // What the attach left in the target before it failed (issue #1261).
      const data: AttachResultData = {
        ...diagnosticData,
        ...(session.run.attachFootprint ? { attachFootprint: session.run.attachFootprint } : {})
      };
      return {
        success: false,
        state,
        error: `Failed to attach: ${message}`,
        ...(Object.keys(data).length > 0 ? { data } : {})
      };
    }
  }

  /**
   * Among `threads`, the first whose stack reaches the program — the reported stop
   * thread first, then a thread named `main`, then the others in listed order — by
   * the shared stop-anchor verdict (issue #904) under the attach bounds (16 unwinds,
   * each with its own short timeout, all within 10 s or the verify window if shorter).
   * Undefined when none reaches (the caller keeps the reported thread).
   */
  private async threadReachingProgram(
    session: ManagedSession,
    proxyManager: BoundStopReader,
    threads: DebugProtocol.Thread[],
    stoppedThreadId: number,
    timeoutMs: number
  ): Promise<DebugProtocol.Thread | undefined> {
    const verdict = await selectStopAnchor({
      stoppedThreadId,
      threads,
      policy: this.ctx.selectPolicy(session.language),
      bounds: { ...ATTACH_ANCHOR_BOUNDS, budgetMs: Math.min(timeoutMs, ATTACH_ANCHOR_BOUNDS.budgetMs) },
      unwind: async (threadId, { timeoutMs: unwindTimeoutMs }) => {
        const response = await proxyManager.sendDapRequest<DebugProtocol.StackTraceResponse>(
          'stackTrace',
          { threadId, startFrame: 0, levels: 32 },
          // A refused unwind skips the thread; it must not drop the anchor.
          { timeoutMs: unwindTimeoutMs, probe: true }
        );
        return response?.body?.stackFrames ?? [];
      },
      log: (message) => this.ctx.logger.debug(`[SessionManager ${session.id}] attach anchor scan: ${message}`)
    });
    return verdict.programThreadId === undefined
      ? undefined
      : threads.find((t) => t.id === verdict.programThreadId);
  }

  /**
   * Detach from the debugged process without terminating it. Claims the
   * session for the whole call (issue #711): a detach tears the proxy down,
   * so it must not run while a launch, restart or attach is still being
   * awaited — a detach during a parked `start_debugging` used to stop the
   * worker out from under the readiness wait, which then read the worker's
   * exit as the program running to completion and returned `success: true`
   * for a process the caller had just detached from. Claimed before the
   * proxy check and before the first await, so a same-tick call cannot race
   * it, and a launch arriving mid-detach is refused likewise. It is the
   * session's ending too (issue #1325): a close or a plain detach that
   * arrives while it runs joins it rather than send a second `disconnect`.
   */
  async detachFromProcess(
    sessionId: string,
    terminateProcess: boolean = false
  ): Promise<DebugResult<DetachResultData>> {
    // Ownership first (issue #1151), before the in-flight claim and before
    // anything is touched: a session ends a program it launched, so a detach
    // that would leave it running is refused by name.
    const session = this.ctx.getSession(sessionId);
    // A child first: the ownership below is its root's, and the sentence
    // about an owned program would be about the wrong session.
    const child = refuseChildSession(session, 'detach_from_process');
    if (child) {
      return { success: false, state: session.state, error: child };
    }
    if (!terminateProcess && session.proxyManager && session.run.programOwnership === 'owned') {
      return { success: false, state: session.state, error: ErrorMessages.detachOwnedProgramRefused() };
    }
    // One ending per session at a time (issue #1325): a detach that arrives
    // while a close or a plain detach releases the target sends nothing.
    const inFlight = this.inFlight.ending(sessionId);
    if (inFlight) {
      return this.detachJoining(session, terminateProcess, inFlight);
    }
    const refusal = this.inFlight.tryAcquire(sessionId, 'detach', 'detach_from_process');
    if (refusal) {
      this.ctx.logger.warn(`[SessionManager] ${refusal}`);
      return { success: false, state: session.state, error: refusal };
    }
    return this.inFlight.runEnding(sessionId, { operation: 'detach', terminate: terminateProcess, claimed: true }, () =>
      this.detach(sessionId, terminateProcess)
    );
  }

  /**
   * A detach that arrived while another ending of the session was in flight
   * (issue #1325). A plain detach joins a close or a plain detach: it waits
   * for it and answers from what that ending observed, so the target gets
   * one `disconnect`. A terminating detach is not a release, so it neither
   * joins one nor is joined by one: it is refused, as it was before, and
   * sends nothing. When the ending it joined failed before it observed
   * anything, this detach goes ahead on its own, after it.
   */
  private async detachJoining(
    session: ManagedSession,
    terminateProcess: boolean,
    inFlight: SessionEnding
  ): Promise<DebugResult<DetachResultData>> {
    if (terminateProcess || inFlight.terminate) {
      const refusal = ErrorMessages.operationInFlight(inFlight.operation, 'detach_from_process');
      this.ctx.logger.warn(`[SessionManager] ${refusal}`);
      return { success: false, state: session.state, error: refusal };
    }
    this.ctx.logger.info(
      `[SessionManager] detach_from_process for session ${session.id} joins the ${inFlight.operation} in progress (issue #1325)`
    );
    const record = await inFlight.over;
    if (record.detached) {
      return record.detached;
    }
    if (record.closed) {
      return detachAnswerFromClose(record.closed);
    }
    return this.detachFromProcess(session.id, terminateProcess);
  }

  /**
   * close_debug_session (issue #1325): the session's ending, joined like a
   * detach. A close that arrives while another close or a detach is in
   * flight waits for it: the close it joined is its answer; after a detach
   * whose release was confirmed (released, or the program's exit reported)
   * it removes what is left and sends no second release, whether or not that
   * detach's own cleanup succeeded (when it did not, this close stops the
   * worker the detach could not), and answers from what that release
   * observed. After a detach whose release was not confirmed, or that failed
   * before its release, it makes its own release, as a close that joined
   * nothing does, and answers from that. While it runs, every
   * attach, launch or restart is refused (`InFlightGuard.tryAcquire`) rather
   * than stopping the worker under its release, and it takes the session's
   * claim as well when that is free. A close is never refused: with a
   * launch-shaped call in flight (an attach still being made) it goes ahead
   * without the claim, as it always has.
   */
  async closeSession(sessionId: string): Promise<CloseSessionOutcome> {
    return this.close(sessionId, undefined);
  }

  /** closeSession, with the confirmed release a detach this close joined already sent, if it sent one. */
  private async close(sessionId: string, releaseSent: TargetRelease | undefined): Promise<CloseSessionOutcome> {
    const inFlight = this.inFlight.ending(sessionId);
    if (inFlight) {
      this.ctx.logger.info(
        `[SessionManager] close_debug_session for session ${sessionId} joins the ${inFlight.operation} in progress (issue #1325)`
      );
      const record = await inFlight.over;
      if (record.closed) {
        return record.closed;
      }
      // Only a confirmed release is handed on: an unconfirmed one may never
      // have reached the adapter (refused before it was forwarded), and this
      // close then sends its own, as one that joined nothing does.
      return this.close(sessionId, record.release?.fate === 'unconfirmed' ? undefined : record.release);
    }
    const claimed = this.inFlight.tryAcquire(sessionId, 'close', 'close_debug_session') === undefined;
    return this.inFlight.runEnding(sessionId, { operation: 'close', claimed }, async () => {
      const closed = await this.ctx.closeSessionReporting(
        sessionId,
        releaseSent ? { releaseSent } : { releaseBeforeStop: true }
      );
      return { answer: closed, record: { operation: 'close', closed } };
    });
  }

  /** The detach proper; the caller holds the session's in-flight claim and its ending. */
  private async detach(
    sessionId: string,
    terminateProcess: boolean
  ): Promise<{ answer: DebugResult<DetachResultData>; record: EndingRecord }> {
    const session = this.ctx.getSession(sessionId);
    this.ctx.logger.info(
      `[SessionManager] Detaching from process for session ${sessionId}, terminateProcess: ${terminateProcess}`
    );

    // What a close or detach that joins this one reads (issue #1325): only
    // what this detach observed. A release it sent stays in the record when
    // its cleanup fails afterwards: a confirmed one is on the wire, and a
    // close that joined must not send another (an unconfirmed one it does
    // not take as sent); the answer says the cleanup failed.
    const answered = (
      answer: DebugResult<DetachResultData>,
      observed: Pick<EndingRecord, 'release' | 'closed'> = {}
    ): { answer: DebugResult<DetachResultData>; record: EndingRecord } => ({
      answer,
      record: { operation: 'detach', detached: answer, ...observed }
    });

    const record = session.ending;
    // A late detach has nothing to send. A retained natural ending
    // can still explain why the session is no longer active.
    if (!session.proxyManager || !session.proxyManager.isRunning()) {
      if (record?.first) {
        const data = endingFor(record, { tool: 'detach', inactive: true, terminate: terminateProcess,
          borrowed: session.run.attachMode, diagnosis: session.lastProxyError ?? session.programEndExplanation?.note });
        return answered({ success: false, state: session.state, error: data.message, data });
      }
      return answered({
        success: false,
        state: session.state,
        error: inactiveDetach
      });
    }

    const detachNote = session.run.attachMode === true && session.run.childDebuggingOptedOut === undefined &&
      (session.run.targetLocality === 'pid' || session.run.targetLocality === 'loopback')
      ? this.ctx.selectPolicy(session.language).childAdoption?.attachLeavesTargetChanged
      : undefined;
    let resumedBeforeDetach: boolean | undefined;
    let resumeFailure: { error?: string; reason?: string } | undefined;
    // The session tree (issue #1081): a terminating detach closes the
    // subtree. A plain detach requests child detaches deepest first, then detaches the parent.
    let childrenClosed = 0;
    let childrenReleased = 0;
    const answers = new Map<string, EndingFields>();
    let observed: Pick<EndingRecord, 'release' | 'closed'> = {};
    const finishClose = this.ctx.beginSubtreeClose(sessionId);

    try {
      if (terminateProcess) {
        // End children before disconnecting the root, and override an
        // attach root's usual keep-the-target-running close semantics.
        const closed = await this.ctx.closeSessionReporting(sessionId, { terminateDebuggee: true });
        childrenClosed = closed.childrenClosed ?? 0;
        observed = { closed };
      } else {
        const proxyManager = session.proxyManager;
        record?.requestStop('release');
        childrenReleased = await this.ctx.releaseDescendants(session, answers);

        // Disconnect without terminating - send DAP disconnect request. In
        // attach mode the worker resumes a stopped target ahead of it where
        // the policy asks (issue #763: CodeLLDB on Windows kills a target
        // detached right after a step) and reports the outcome as the
        // 'pre_detach_resume' status, read back below for the result. What
        // the adapter did with it (issue #1148) is the worker's report: the
        // request's own failure says nothing when `terminated` came in reply.
        // The same release close_debug_session sends (issue #1325).
        const release = await releaseAttachedTarget(proxyManager, this.ctx.logger);
        observed = { release };
        const resume = proxyManager.getPreDetachResume();
        if (resume) {
          resumedBeforeDetach = resume.resumed;
          if (!resume.resumed) {
            resumeFailure = {
              error: resume.error,
              reason: this.ctx.selectPolicy(session.language).getAttachBehavior?.()?.resumeBeforeDetachReason
            };
          }
        }

        // Stop the proxy manager — it may already be gone if the disconnect
        // request triggered a 'terminated' event that cleared proxyManager.
        if (session.proxyManager) {
          await this.ctx.stopView(session, session.proxyManager);
        }

        this.ctx.updateState(session, SessionState.STOPPED, { site: 'detach', event: 'release' });
        this.ctx.updateSession(sessionId, {
          sessionLifecycle: SessionLifecycleState.TERMINATED
        });
        this.ctx.stateShadow.lifecycle(session, SessionLifecycleState.TERMINATED, 'detach');
      }

      const release = observed.release;
      const fate = observed.closed?.endingAnswer ?? withChildWarnings(endingFor(record, {
        tool: 'detach', terminate: terminateProcess, borrowed: session.run.attachMode,
        resumeFailure,
        fallback: { released: release?.fate === 'released', processEnded: release?.fate === 'program-ended',
          unconfirmed: release?.fate === 'unconfirmed' ? release.reason : undefined }
      }), answers);
      const success = !terminateProcess || !!observed.closed?.closed && observed.closed.stopFailed === undefined;
      return answered({
        success,
        state: success ? SessionState.STOPPED : session.state,
        data: {
          ...fate,
          ...(!terminateProcess && !fate.processEnded && detachNote ? { note: detachNote } : {}),
          ...(resumedBeforeDetach !== undefined ? { resumedBeforeDetach } : {}),
          ...(childrenClosed > 0 ? { childrenClosed } : {}),
          ...(childrenReleased > 0 ? { childrenReleased } : {}),
          ...(session.run.attachFootprint ? { attachFootprint: session.run.attachFootprint } : {})
        }
      }, observed);
    } catch (error) {
      this.ctx.logger.error(`[SessionManager] Failed to detach from process for session ${sessionId}:`, error);

      const message = error instanceof Error ? error.message : String(error);
      const data = withChildWarnings(record?.acts.length ? endingFor(record, {
        tool: 'detach', terminate: terminateProcess, borrowed: session.run.attachMode, detachFailure: message
      }) : failedDetach(message), answers);
      return answered({
        success: false,
        state: session.state,
        ...(record?.acts.length || data.detail || data.warning || childrenReleased
          ? { data: childrenReleased ? { ...data, childrenReleased } : data } : {}),
        error: data.message
      }, observed);
    } finally {
      finishClose();
    }
  }
}

/**
 * A plain detach's answer from the close it joined (issue #1325): the
 * release that close sent, worded as a detach states it, plus whose release
 * it was, and what the run's attach left in its target (issue #1261), as
 * every detach answer carries it. A close that released nothing (its session
 * had no live program) leaves nothing for a detach either.
 */
function detachAnswerFromClose(closed: CloseSessionOutcome): DebugResult<DetachResultData> {
  const stopped = SessionState.STOPPED;
  const footprint = closed.attachFootprint ? { attachFootprint: closed.attachFootprint } : {};
  const data = joinedDetach(closed);
  if (data) return { success: closed.stopFailed === undefined, state: stopped, data: { ...data, ...footprint } };
  return { success: false, state: stopped, error: inactiveDetach };
}
