/**
 * Core worker class for DAP Proxy functionality.
 * Uses the Adapter Policy pattern to eliminate language-specific hardcoding
 */

import { TERMINAL_SIGNAL_BACKSTOP_MS } from '../dap-core/terminal-timeout.js';
import { movement, resumesAll, resumeScope, StopOrder } from './stop-order.js';
import { ChildProcess } from 'child_process';
import { adapterContext, launchConfigIsAttach } from './proxy-config.js';
import { adapterSpawnCwd } from './adapter-cwd.js';
import { breakpointFileKey, dapSourcePath } from '../utils/dap-source.js';
import { existsSync } from 'fs';
import path from 'path';
import { DebugProtocol } from '@vscode/debugprotocol';
import {
  DapProxyDependencies,
  ParentCommand,
  ProxyInitPayload,
  DapCommandPayload,
  IDapClient,
  ILogger,
  ProxyState,
  StatusMessage,
  DapResponseMessage,
  RequestExpiry,
  DapEventMessage,
  ErrorMessage,
  BreakpointSyncResult,
  MIRROR_EXPOSE_COMMAND,
  MIRROR_UNEXPOSE_COMMAND,
  PROXY_STEP_RECORD_EVENTS,
  CHILD_ADOPT_COMMAND,
  CHILD_RELEASE_COMMAND,
  CHILD_CLOSE_COMMAND,
  type ChildAdoptArgs,
  type ChildCloseArgs,
  type ChildReleaseArgs,
  DAP_REQUEST_NOTE,
  type DapRequestNoteMessage
} from './dap-proxy-interfaces.js';
import type { IDapMirrorServer, MirrorEndpoint } from './dap-mirror-server.js';
import { CallbackRequestTracker } from './dap-proxy-request-tracker.js';
import { EndingLatch, type DecodeEvidence, type ExitSource } from './ending-latch.js';
import { ChildConnections } from './child-connections.js';
import { TreeEndScheduler } from './tree-end-scheduler.js';
import { GenericAdapterManager, AdapterStdioSource, AdapterStdioLineInfo } from './dap-proxy-adapter-manager.js';
import { dapTracePathFor, proxyLogPathFor } from './session-log-layout.js';
import {
  DapConnectionManager,
  PARENT_DEADLINE_TIE_MS,
  type AdapterExitReason,
  type ConnectRetryOptions
} from './dap-proxy-connection-manager.js';
import { 
  validateProxyInitPayload
} from '../utils/type-guards.js';
import { ConnectionEnd, disconnectResult } from './connection-end.js';
import { DapRequestFailure, DapResponseError, type WorkerFailureKind } from './dap-response-error.js';
import { ErrorMessages, type DirectConnectEndpoint } from '../utils/error-messages.js';
import { SilentDapCommandPayload } from './dap-extensions.js';
// Import adapter policies from shared package
import type { AdapterPolicy, AdapterSpecificState, BreakpointFields } from '@debugmcp/shared';
import {
  DefaultAdapterPolicy,
  JsDebugAdapterPolicy,
  partitionUniqueLineBatch,
  PythonAdapterPolicy,
  RustAdapterPolicy,
  GoAdapterPolicy,
  JavaAdapterPolicy,
  RubyAdapterPolicy,
  DotnetAdapterPolicy,
  MockAdapterPolicy,
  getPolicyForLanguage,
  resolveExceptionFilters,
  sanitizePayloadForLogging,
  deadline,
  DeadlineExpired,
  ENGINE_EXPRESSION_COMMANDS,
  uncheckedNoteOf
} from '@debugmcp/shared';

export type DapProxyWorkerHooks = {
  /**
   * Custom exit handler used when the worker encounters a fatal error.
   * Defaults to process.exit for production usage.
   */
  exit?: (code: number) => void;

  /**
   * Factory responsible for configuring DAP frame tracing.
   * Should return the path used for logging if tracing is enabled.
   */
  createTraceFile?: (sessionId: string, logDir: string) => string | undefined;
};

/**
 * Cap for the pre-connect and policy command queues (issue #405). Both are
 * normally drained within one adapter handshake, so a queue this deep means
 * the adapter is wedged — commands past the cap are rejected with an error
 * response on their live requestId (silent eviction would hang the client).
 */
export const MAX_QUEUED_COMMANDS = 256;

/**
 * How long after the 'initialized' event to keep waiting for the initialize
 * response before proceeding without it (issue #492, policies declaring
 * initializeResponseOptional). In every healthy handshake the response
 * precedes the event, so this only delays the recovery path — matched to the
 * Phase-1 initialized wait used by the launch-before-config flow.
 */
export const INITIALIZE_RESPONSE_GRACE_MS = 2000;
/**
 * How long the stdio pipes of an adapter that outlives its debuggee must stay
 * silent, after the debuggee's end was reported, to count as drained (issue
 * #856). Sized from CodeLLDB on Windows printing 9 MB as it exits: the
 * longest pause between two consecutive chunks of that output was 14 ms on an
 * idle machine and 39 ms with all 16 cores busy (and the proxy logging every
 * line at debug level). The clock is also not trusted alone — see
 * waitForAdapterStdioQuiet.
 */
const ADAPTER_STDIO_QUIET_MS = 100;
/**
 * How long the pre-detach resume (issue #763) may wait for the adapter's
 * continue response before the disconnect goes out regardless. Budgeted
 * against the parent's 5 s stop deadline (ProxyManager.stop force-kills the
 * worker after it): resume 2 s + the attach disconnect's 1 s cap + the 500 ms
 * post-detach wait leaves room for the adapter tree-kill. Measured answers
 * arrive in milliseconds; the cap only matters for a wedged adapter.
 */
const PRE_DETACH_RESUME_TIMEOUT_MS = 2000;

/**
 * How long the launch-mode terminate that precedes the disconnect (issue
 * #885) may wait for the adapter's response before the disconnect goes out
 * regardless. Budgeted against the same 5 s stop deadline, which starts when
 * the parent sends the IPC terminate: terminate 2 s + the disconnect's 1 s
 * cap + the 500 ms post-disconnect wait + the adapter tree-kill (~300 ms on
 * Windows, nothing once the adapter has exited) ≈ 3.8 s. Measured: the
 * Flutter adapter answers in 118 ms for a running desktop app and ~1.0 s for
 * one paused at a breakpoint (app.stop, SIGTERM, tool exit), the Dart CLI
 * adapter in ~320 ms; the cap only matters for a wedged tool — a close
 * during an in-flight launch (a Flutter tool still building) can pay it in
 * full, the same end state as before at up to 2 s more latency. Never
 * stacks with the attach-mode resume above — the two sit on opposite
 * branches of the same shutdown.
 */
const TERMINATE_BEFORE_DISCONNECT_TIMEOUT_MS = 2000;

/**
 * How long an unexpected adapter exit waits for the adapter's stderr pipe to
 * close before its tail is reported (issue #897). Node fires the process
 * 'exit' before its stdio has necessarily delivered everything, so the last
 * line of a crash can land a few milliseconds later; the cap is what expires
 * when a pipe stays open (something the adapter started inherited it), and
 * the tail is then whatever had arrived. Only paid when no stdio drain
 * barrier is armed (that barrier already waits for the pipes) and the exit
 * was not an orderly end — a clean program end pays nothing. Terminal
 * signals are queued, so a DAP terminated that arrived behind such an exit
 * is forwarded after the hold too; the parent acts on the first terminal
 * message and processes none behind it.
 */
const ADAPTER_STDERR_SETTLE_MS = 200;

// Local to this worker. Queue reordering preserves the original expiry.
type WorkerCommand = DapCommandPayload & { expiry?: RequestExpiry };

export class DapProxyWorker {
  private ending = new EndingLatch();
  private logger: ILogger | null = null;
  private dapClient: IDapClient | null = null;
  private adapterProcess: ChildProcess | null = null;
  private currentSessionId: string | null = null;
  /**
   * The children the adapter reports (the session tree, issue #1081): held
   * reports and adopted child connections. Only for a policy with the tree
   * contract; null for every other adapter.
   */
  private childConnections: ChildConnections | null = null;
  /**
   * The root connection ended while child connections were live: the
   * worker's shutdown waits for the last of them (issue #1081), since the
   * adapter lives while any client socket is open and the children are
   * still being debugged.
   */
  private rootEndedWhileChildrenLive = false;
  private currentInitPayload: ProxyInitPayload | null = null;
  private state: ProxyState = ProxyState.UNINITIALIZED;
  private isAttachMode: boolean = false;
  // In-flight shutdown latch (issue #502): natural termination starts
  // shutdown() as a floating promise off a DAP event, so a terminate command
  // arriving mid-shutdown must await the same promise — otherwise
  // handleCommand returns while state is still SHUTTING_DOWN and the runner's
  // post-command exit check never fires, stranding the worker alive forever.
  private shutdownPromise: Promise<void> | null = null;
  /** The init-failure report already sent to the parent, so it goes once. */
  private initFailureReported: string | null = null;
  /** Whether the terminal init-failure line has already been written to the proxy log (#1145). */
  private initFailureLogged = false;
  /**
   * The endpoint this worker dialed when it spawned no adapter (connect
   * mode: a debugpy or rdbg attach), with the policy's phrase for what
   * should be listening there; null when an adapter was spawned. Behind the
   * `direct_connect` status and the wording of a failed init (issue #1139).
   */
  private directConnect: DirectConnectEndpoint | null = null;
  /** Whether the endpoint answered `initialize` with a success response (issue #1139). */
  private initializeAnswered = false;
  /** Once-per-session guard for the adapter_capabilities status message (issue #243). */
  private adapterCapabilitiesSent: boolean = false;
  // Exit-code synthesis bookkeeping (issue #247): a real DAP exited event
  // wins over synthesis, and parent+child terminated events synthesize once
  private exitedEventSeen: boolean = false;
  private nativeForwarded = false;

  private exitSynthesisAttempted: boolean = false;
  private readonly rootEnd = new ConnectionEnd<DebugProtocol.Response>();
  private readonly shutdownActs: import('../session/endings/evidence.js').Act[] = [];
  private joiningEnd = false;
  private interruptEnd?: () => void;
  private terminatingAct?: import('../dap-core/types.js').DisconnectAct;
  private endMotion?: { motion: string; motionAnswered?: boolean };
  /** Armed when adapter stdio forwarding is active (issue #222): resolves once both stdio streams close. */
  private adapterStdioDrained: Promise<void> | null = null;
  /**
   * Armed as well when the adapter outlives its debuggee (issue #856), whose
   * pipes do not close when the program ends: every chunk either stream
   * delivers is counted and timed, so the drain can settle on silence.
   */
  private adapterStdioActivity: { chunks: number; lastChunkAt: number } | null = null;
  /**
   * Armed with adapterStdioActivity (issue #860): hands over the last line
   * the program printed without a newline, which the adapter manager's line
   * buffer would otherwise hold until the pipes close at teardown — after
   * the exit has been forwarded. Run once the drain has settled on silence.
   */
  private adapterStdioFlush: (() => void) | null = null;
  /**
   * Reader of the adapter manager's remembered stderr tail (issue #897):
   * sent with the terminal status and with error reports, so the parent —
   * which processes only the first of them before stopping the proxy — can
   * quote the adapter's last word. Null in connect mode (no adapter process).
   */
  private adapterRecentStderr: (() => string[]) | null = null;
  /**
   * Resolves once the adapter's stderr pipe has closed or ended (issue
   * #897); tracked from spawn like the drain barrier, so a close that fires
   * before the exit slot runs is not missed. Already resolved when there is
   * no stderr stream; null in connect mode.
   */
  private adapterStderrClosed: Promise<void> | null = null;
  /** When the first terminal signal arrived: the silence that counts is measured from here. */
  private firstTerminalSignalAt: number | null = null;
  // Terminal signals (exited/terminated DAP events, socket close, adapter
  // process exit) all await the stdio drain barrier; without a queue their
  // continuations resume in an order set by await counts, not arrival — a
  // codeless dap_connection_closed outrunning terminated makes the parent
  // end the session as an error (issue #258). The root's lane of the one
  // scheduler that orders the whole tree's ends (issue #1541): a root end
  // also waits for the end work its child connections had accepted before it.
  private readonly treeEnds = new TreeEndScheduler();
  /** The root session id the tree's end order is keyed by; see `rootLaneKey`. */
  private treeRootId?: string;
  /** True once an exited/terminated DAP event was forwarded to the parent (issue #258). */
  private terminalDapEventForwarded: boolean = false;
  /** True once any terminal signal has been queued (exit, terminated, closure): the program is over (#746). */
  private terminalSignalArrived: boolean = false;
  private loss?: 'dap_connection_closed' | 'adapter_exited';
  // Adapter-exit exitCode synthesis (issue #258): armed by policies whose
  // adapter process exit status IS the debuggee's (rdbg -c). The exit is
  // recorded synchronously so the terminated slot can synthesize a DAP
  // exited event even though rdbg never sends one.
  private adapterExitCodeIsDebuggeeExitCode: boolean = false;
  private adapterExitCode: number | null | undefined = undefined;
  private adapterExitSynthesisAttempted: boolean = false;
  // Console-reported exitCode synthesis (issue #753): armed by policies with
  // debuggeeExitCodeFromOutput. Delve prints the status as a console line —
  // before terminated under noDebug, but in debug mode only in reply to
  // disconnect, which shutdown() sends AFTER terminated is forwarded, i.e.
  // after the parent may have answered a wait. For a policy that
  // declares exitStatusReportedOnDisconnect the terminated slot therefore
  // sends the disconnect itself when nothing has been observed; every sender
  // (that slot, the attach auto-detach, performShutdown) marks
  // dapDisconnectSent so the request goes out once.
  private observedDebuggeeExitCode: number | undefined = undefined;
  private outputExitSynthesisAttempted: boolean = false;
  private dapDisconnectSent: boolean = false;
  private initializedEventPending: boolean = false;
  private deferInitializedHandling: boolean = false;
  private initializedEventHandled: boolean = false;
  /**
   * True when this launch runs with the debugger off: the launcher decided
   * an honoured `noDebug` (issue #710) and stamped it on the init payload.
   * Such an adapter opens no configuration phase, so the launch is complete
   * on the launch response and a refused configuration request is not a
   * broken session (issue #746).
   */
  private debuggerOff: boolean = false;
  /** The configuration phase in flight, if `initialized` is being handled right now (#746). */
  private initializedPhase: Promise<void> | null = null;
  /**
   * Whether the launch request succeeded, once it has settled (#746): a
   * terminal DAP event dispatched from the same socket read as the launch
   * response must report the launch configured before it is forwarded.
   */
  private launchOutcome: Promise<boolean> | null = null;
  private initializedEventPromise: Promise<void> | null = null;
  private initializedEventResolver: (() => void) | null = null;
  private requestTracker: CallbackRequestTracker;
  private processManager: GenericAdapterManager | null = null;
  private connectionManager: DapConnectionManager | null = null;
  
  // Policy-based state management
  private adapterPolicy: AdapterPolicy = DefaultAdapterPolicy;
  private adapterState: AdapterSpecificState;
  private commandQueue: WorkerCommand[] = [];
  private preConnectQueue: WorkerCommand[] = [];

  // DAP mirror (issue #217): per-session read-only IDE endpoint.
  private mirrorServer: IDapMirrorServer | null = null;
  private mirrorEndpoint: MirrorEndpoint | null = null;
  /** Adapter capabilities retained for the mirror's initialize response. */
  private adapterCapabilities: DebugProtocol.Capabilities | null = null;
  private stopSeq = 0;
  private replaySeq = 0;
  private readonly order = new StopOrder();
  private readonly writes = new Map<string, { seq: number; child: boolean }>();

  private writeObserver(payload: WorkerCommand, child = false): (() => void) | undefined {
    if (!movement(payload.dapCommand)) return undefined;
    return () => {
      // A proxy stepper may have awaited preparation without using a socket.
      if (payload.expiry?.expired()) throw payload.expiry.signal.reason;
      if (!this.writes.has(payload.requestId)) {
        const seq = child ? this.childConnections?.stopSequence(payload.sessionId) ?? 0 : this.stopSeq;
        this.writes.set(payload.requestId, { seq, child });
      }
    };
  }

  /** Body of the most recent stopped event; null while running. */
  private lastStop: DebugProtocol.StoppedEvent['body'] | null = null;
  /**
   * Adapter id of the entry breakpoint a `stopOnEntry` launch armed on the policy's
   * `entryBreakpointLine` (issue #790), kept current across the re-sends it rides along with.
   * The breakpoint stays armed for the session's life: `main` runs once per program start, and
   * a hot restart (DAP `restart`, issue #876) is another start — its hit is relabelled `entry`
   * whenever `entryHitPending` says the next hit is a program start.
   */
  private entryBreakpointAdapterId: number | undefined;
  /**
   * The next hit of the entry breakpoint is a program start and is reported as `entry`: set
   * when the breakpoint is armed and again when a `restart` goes out; cleared by the relabel,
   * so the breakpoint stops a program only at `main` (issue #876).
   */
  private entryHitPending = false;
  /** How long a suppressible entry stop waits for the adapter's own resume (measured: 1 ms). */
  private static readonly ENTRY_STOP_HOLD_MS = 200;
  /**
   * Which file each adapter-assigned breakpoint id belongs to, from every `setBreakpoints` this
   * worker relayed (issue #790). Adapters that verify after the fact with `breakpoint` events
   * carrying no `source` (the Dart SDK adapters), and that hand out new ids on every re-send,
   * would otherwise send the session store an event it can match neither by id nor by file.
   */
  private readonly breakpointFiles = new Map<number, string>();
  /**
   * Relayed `setBreakpoints` requests still waiting for their answer, and the source-less
   * `breakpoint` events for ids none of the answers so far has named (issue #790). The Dart
   * adapters resolve a re-sent set in the same chunk as their response, so those events reach
   * this handler before the response promise settles — before the ids are known. They are held
   * until an answer names them (then forwarded with their source, ahead of that response) or
   * until no request is in flight (then forwarded as they came).
   */
  private setBreakpointsInFlight = 0;
  private readonly heldBreakpointEvents: DebugProtocol.BreakpointEvent['body'][] = [];
  /**
   * The entry breakpoint a stopOnEntry launch armed for a policy with `entryBreakpointLine`
   * (issue #790): its resolved file and line. DAP sets are replace-all per file and the session's
   * own list never holds it, so it is re-added to every relayed `setBreakpoints` for that file
   * until it hits (the launcher's pre-hold re-send, a `set_breakpoint` while the launch is
   * pending); its current adapter id is `entryBreakpointAdapterId` (the Dart adapters hand out
   * new ids on every re-send).
   */
  private entryBreakpoint: { file: string; line: number } | undefined;
  /**
   * An entry stop held back under `suppressesAdapterEntryStop`: the Dart adapters resume their
   * own entry stop a millisecond later (measured), so it is dropped — with that `continued` —
   * only when the resume follows within the hold; a durable one (a VM started with
   * --pause_isolates_on_start, attach or launch) is forwarded when the hold elapses.
   */
  private heldEntryStop: { body: DebugProtocol.StoppedEvent['body']; timer: NodeJS.Timeout } | undefined;
  /**
   * Threads whose held entry stop a later stop superseded: the adapter's own resume for them is
   * still on its way and is swallowed once (within the hold), so mirror clients never see a
   * `continued` for a stop nobody saw. A spawned isolate's entry while main is at a breakpoint.
   */
  private readonly pendingResumeDrops = new Map<number, NodeJS.Timeout>();
  // stopped/continued reach mirror clients via the worker's own event
  // handlers (post threadId-backfill); this generic-channel forwarder covers
  // everything else. initialized is per-client handshake, never replicated.
  private readonly mirrorEventForwarder = (evt: DebugProtocol.Event): void => {
    // The proxy stepper's records (issue #1130) are the proxy's own, not the adapter's.
    if (evt.event === 'stopped' || evt.event === 'continued' || evt.event === 'initialized' || PROXY_STEP_RECORD_EVENTS.includes(evt.event)) {
      return;
    }
    this.afterPendingStops(() => this.mirrorServer?.broadcastEvent(evt.event, evt.body));
  };

  private readonly exitHook: (code: number) => void;
  private readonly traceFileFactory: (sessionId: string, logDir: string) => string | undefined;

  constructor(
    private dependencies: DapProxyDependencies,
    hooks: DapProxyWorkerHooks = {}
  ) {
    this.requestTracker = new CallbackRequestTracker(
      (requestId, command, timeoutMs) => this.handleRequestTimeout(requestId, command, timeoutMs)
    );
    this.adapterState = DefaultAdapterPolicy.createInitialState();

    this.exitHook = hooks.exit ?? ((code: number) => {
      // Default to preserving existing behaviour in production.
      process.exit(code);
    });

    // Per-frame DAP tracing is opt-in (issue #403): every frame is written
    // synchronously to an uncapped ndjson file, so it must never be the
    // default. DAP_TRACE=1 enables it with the standard per-session path; an
    // explicit DAP_TRACE_FILE (inherited via the spawn env) is honored as-is.
    this.traceFileFactory = hooks.createTraceFile ?? ((sessionId: string, logDir: string) => {
      const explicit = process.env.DAP_TRACE_FILE;
      if (explicit) {
        return explicit;
      }
      const flag = (process.env.DAP_TRACE ?? '').toLowerCase();
      if (flag !== '1' && flag !== 'true') {
        return undefined;
      }
      const tracePath = dapTracePathFor(logDir, sessionId);
      process.env.DAP_TRACE_FILE = tracePath;
      return tracePath;
    });
  }

  /**
   * Select the appropriate adapter policy based on the adapter command
   */
  private selectAdapterPolicy(
    language?: string,
    adapterCommand?: { command: string; args: string[] }
  ): AdapterPolicy {
    // Preferred path: the session's language identifies the policy directly.
    if (language) {
      const policy = getPolicyForLanguage(language);
      if (policy !== DefaultAdapterPolicy) {
        return policy;
      }
    }

    if (!adapterCommand) {
      // Legacy fallback: when no adapter command is specified (pre-monorepo sessions),
      // default to Python adapter policy
      return PythonAdapterPolicy;
    }

    // Legacy fallback: infer the policy from the adapter command shape
    if (JsDebugAdapterPolicy.matchesAdapter(adapterCommand)) {
      return JsDebugAdapterPolicy;
    } else if (PythonAdapterPolicy.matchesAdapter(adapterCommand)) {
      return PythonAdapterPolicy;
    } else if (RustAdapterPolicy.matchesAdapter(adapterCommand)) {
      return RustAdapterPolicy;
    } else if (GoAdapterPolicy.matchesAdapter(adapterCommand)) {
      return GoAdapterPolicy;
    } else if (RubyAdapterPolicy.matchesAdapter(adapterCommand)) {
      return RubyAdapterPolicy;
    } else if (JavaAdapterPolicy.matchesAdapter(adapterCommand)) {
      return JavaAdapterPolicy;
    } else if (DotnetAdapterPolicy.matchesAdapter(adapterCommand)) {
      return DotnetAdapterPolicy;
    } else if (MockAdapterPolicy.matchesAdapter(adapterCommand)) {
      return MockAdapterPolicy;
    }

    // Fallback to default
    return DefaultAdapterPolicy;
  }

  /**
   * Get current state for testing
   */
  getState(): ProxyState {
    return this.state;
  }

  /**
   * Get the current session id (null before initialization).
   * Used by the entry point for error-message context.
   */
  getCurrentSessionId(): string | null {
    return this.currentSessionId;
  }

  /**
   * Main command handler
   */
  async handleCommand(command: ParentCommand): Promise<void> {
    // The stamp on every message this worker sends is the session it was
    // initialised for. A `dap` command for a child session (the session tree,
    // issue #1081) must not move it: a root event emitted while a child's
    // command is in flight would otherwise be stamped as the child's.
    if (command.cmd !== 'dap' || this.currentSessionId === null) {
      this.currentSessionId = command.sessionId || null;
    }

    const sessionTag = this.currentSessionId ?? 'unknown';
    const dapLabel =
      command.cmd === 'dap' && (command as { dapCommand?: string }).dapCommand
        ? (command as DapCommandPayload).dapCommand
        : undefined;
    this.logger?.info(
      `[Worker] handleCommand cmd=${command.cmd}${dapLabel ? `/${dapLabel}` : ''} session=${sessionTag}`
    );

    try {
      switch (command.cmd) {
        case 'init':
          await this.handleInitCommand(command);
          break;
        case 'dap':
          await this.handleDapCommand(command);
          break;
        case 'terminate':
          await this.handleTerminate();
          break;
      }
      const completionLabel =
        command.cmd === 'dap' && 'dapCommand' in command
          ? `${command.cmd}/${(command as DapCommandPayload).dapCommand}`
          : command.cmd;
      this.logger?.info(
        `[Worker] Completed command ${completionLabel} session=${sessionTag} state=${this.state}`
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger?.error(`[Worker] Error handling command ${command.cmd}:`, error);
      this.sendError(`Error handling ${command.cmd}: ${message}`);
    }
  }

  /**
   * Handle initialization command
   */
  async handleInitCommand(payload: ProxyInitPayload): Promise<void> {
    // If already initializing, just acknowledge and return (idempotent handling for retries)
    if (this.state === ProxyState.INITIALIZING) {
      this.sendStatus('init_received');
      this.logger?.info('[Worker] Duplicate init command received while already initializing, acknowledging');
      return;
    }

    // Only allow init from UNINITIALIZED state for first init
    if (this.state !== ProxyState.UNINITIALIZED) {
      throw new Error(`Invalid state for init: ${this.state}`);
    }

    // Immediately acknowledge receipt of init command
    this.sendStatus('init_received');

    // Validate payload structure
    const validatedPayload = validateProxyInitPayload(payload);
    
    // Select adapter policy
    this.adapterPolicy = this.selectAdapterPolicy(validatedPayload.language, validatedPayload.adapterCommand);
    this.adapterState = this.adapterPolicy.createInitialState();
    this.logger?.info(`[Worker] Selected adapter policy: ${this.adapterPolicy.name}`);
    
    this.state = ProxyState.INITIALIZING;
    this.currentInitPayload = validatedPayload;
    this.initFailureReported = null;
    this.initFailureLogged = false;

    try {
      // Create logger
      const logPath = proxyLogPathFor(payload.logDir, payload.sessionId);
      await this.dependencies.fileSystem.ensureDir(path.dirname(logPath));
      this.logger = await this.dependencies.loggerFactory(payload.sessionId, payload.logDir, payload.logLevel);
      this.logger.info(`[Worker] DAP Proxy worker initialized for session ${payload.sessionId}`);
      this.logger.info(`[Worker] Using adapter policy: ${this.adapterPolicy.name}`);

      // Pull the proxy-layer module loggers (DAP client, child-session
      // manager, CDP bridges) into this session's log file so routing
      // decisions are readable next to the worker's own lines (issue #519)
      const redirected = this.dependencies.redirectProxyLoggers?.({
        file: logPath,
        level: payload.logLevel ?? 'debug'
      });
      if (redirected) {
        this.logger.info(`[Worker] Redirected ${redirected} module logger(s) into ${logPath}`);
      }

      // Enable per-session DAP frame tracing for diagnostics
      try {
        const tracePath = this.traceFileFactory(payload.sessionId, payload.logDir);
        if (tracePath) {
          this.logger?.info(`[Worker] DAP trace enabled at: ${tracePath}`);
        } else {
          this.logger?.debug?.('[Worker] Trace file factory returned no path - tracing disabled');
        }
      } catch (e) {
        this.logger.warn?.('[Worker] Failed to configure DAP trace file', e as Error);
      }

      // Create generic adapter manager
      this.processManager = new GenericAdapterManager(
        this.dependencies.processSpawner,
        this.logger,
        this.dependencies.fileSystem
      );
      
      this.connectionManager = new DapConnectionManager(
        this.dependencies.dapClientFactory,
        this.logger
      );
      // Set the adapter policy and wire-funnel gate for DAP client creation
      this.connectionManager.setAdapterPolicy(this.adapterPolicy);
      this.connectionManager.setBreakpointGate(() => ({
        backendVersion: this.currentInitPayload?.backendVersion,
        runConfig: (this.currentInitPayload?.launchConfig ?? {}) as Record<string, unknown>
      }));

      this.logger.info(`[Worker] Script path to debug: ${payload.scriptPath}`);

      // Start adapter and connect
      await this.startAdapterAndConnect(payload);
    } catch (error) {
      // Roll back for a possible re-init — unless a shutdown already ran
      // (startAdapterAndConnect shuts down before rethrowing): the latched
      // shutdown() below is then a completed no-op, and clobbering its
      // TERMINATED would let a retry re-init a torn-down worker (issue #502).
      if (!this.shutdownPromise) {
        this.state = ProxyState.UNINITIALIZED;
      }
      // Already on the wire when startAdapterAndConnect failed after the
      // adapter was up — it reports before its teardown so the reason beats
      // the adapter's exit to the parent (see there). Rebuilding the report
      // here would read the process shutdown() has since dropped (PID=none)
      // and send a second, degraded copy (issue #966). Send it here otherwise.
      const alreadyReported = this.initFailureReported;
      const report = alreadyReported ?? this.describeInitFailure(payload, error);
      if (!this.initFailureLogged) {
        this.initFailureLogged = true;
        this.logger?.error(`[Worker] ${report}`, error);
      }
      if (alreadyReported === null) {
        this.sendError(report);
      }
      await this.shutdown();
      // Use setImmediate/setTimeout to allow IPC message to flush before exit
      setImmediate(() => {
        setTimeout(() => {
          this.exitHook(1);
        }, 100);
      });
    }
  }

  /**
   * Start adapter and establish connection
   */
  private async startAdapterAndConnect(payload: ProxyInitPayload): Promise<void> {
    // The tree's root id, fixed once (issue #1541): the one value the child
    // connections name as their root and the root's lane in the end order is
    // keyed by. Set before anything here can produce a terminal signal.
    this.treeRootId = payload.sessionId;
    // Get adapter spawn config from policy
    const spawnConfig = this.adapterPolicy.getAdapterSpawnConfig?.({
      executablePath: payload.executablePath,
      adapterHost: payload.adapterHost,
      adapterPort: payload.adapterPort,
      logDir: payload.logDir,
      scriptPath: payload.scriptPath,
      launchConfig: payload.launchConfig,
      adapterCommand: payload.adapterCommand
    });
    
    if (!spawnConfig) {
      throw new Error(`Adapter policy ${this.adapterPolicy.name} does not provide spawn configuration`);
    }
    // Facts of this attempt alone (issue #1139).
    this.directConnect = null;
    this.initializeAnswered = false;

    // Spawn mode's connect window (issue #963): the loop ends when the adapter
    // exits (this controller) or just after the parent's init deadline, whose
    // stage-aware message is the one a slow adapter boot should get — the
    // +500 ms lets the parent's timer, armed first, win the tie while the
    // worker still ends its loop promptly (the parent's stop() kills the
    // worker anyway). Connect mode has nothing booting: no controller, no
    // budget of its own, the historical default window.
    const adapterExit = new AbortController();
    const connectOptions: ConnectRetryOptions | undefined = spawnConfig.mode === 'spawn'
      ? {
          abort: adapterExit.signal,
          ...(typeof payload.initializationTimeoutMs === 'number'
            ? { budgetMs: payload.initializationTimeoutMs + PARENT_DEADLINE_TIE_MS }
            : {})
        }
      : undefined;

    if (spawnConfig.mode === 'spawn') {
      // In container mode, default adapter cwd to workspace root so that
      // relative paths in DAP launch args (classpath, cwd, etc.) resolve
      // against the mounted project directory rather than /app. Only when the
      // directory actually exists: in a kubectl-debug ephemeral container
      // nothing mounts /workspace, and spawning with a nonexistent cwd fails
      // with an opaque ENOENT (issue #332).
      // The same decision the logpoint checker reads (adapter-cwd.ts).
      const adapterCwd = adapterSpawnCwd(spawnConfig.cwd, process.env, existsSync);
      if (adapterCwd !== undefined) {
        spawnConfig.cwd = adapterCwd;
      }

      const spawnResult = await this.processManager!.spawn({
        ...spawnConfig,
        onStdioLine: this.buildStdioForwarder(spawnConfig.forwardStdio)
      });

      this.adapterProcess = spawnResult.process;
      this.adapterRecentStderr = spawnResult.recentStderr ?? null;
      this.adapterStderrClosed = this.trackStderrClose(spawnResult.process);
      if (spawnConfig.forwardStdio) {
        this.adapterStdioDrained = this.createStdioDrainBarrier(spawnResult.process);
        if (spawnConfig.forwardStdio.adapterOutlivesDebuggee) {
          this.adapterStdioActivity = this.trackStdioActivity(spawnResult.process);
          this.adapterStdioFlush = spawnResult.flushStdio ?? null;
        }
      }
      this.adapterExitCodeIsDebuggeeExitCode = spawnConfig.adapterExitCodeIsDebuggeeExitCode === true;
      this.logger!.info(`[Worker] Adapter spawned with PID: ${spawnResult.pid}`);
      // Init-progress fact for the parent's proxyInitTimeout diagnosis (issue #493).
      this.sendStatus('adapter_spawned', { pid: spawnResult.pid });

      this.adapterProcess.on('error', (err) => {
        this.logger!.error('[Worker] Adapter process error:', err);
        this.sendError(`Adapter process error: ${err.message}`);
      });

      this.adapterProcess.on('exit', (code, signal) => {
        this.logger!.info(`[Worker] Adapter process exited. Code: ${code}, Signal: ${signal}`);
        // Recorded synchronously: the terminated slot's synthesis wait may
        // resolve on this very event (issue #258)
        this.adapterExitCode = code;
        this.ending.decide({ kind: 'adapter-exit', expected: this.isTerminationExpected(), code, signal: signal ?? undefined });
        // A connect loop still waiting for this process to listen ends now,
        // quoting the exit (issue #963).
        adapterExit.abort({
          code,
          signal,
          stderrTail: this.adapterRecentStderr?.()
        } satisfies AdapterExitReason);
        this.reportLoss('adapter_exited', code, signal);
        this.enqueueTerminalSignal('adapter_exited', async () => {
          await this.waitForAdapterStdioDrain();
          await this.settleAdapterStderr();
          if (!this.loss) this.sendStatus('adapter_exited', {
            code,
            signal,
            expected: this.isTerminationExpected(),
            ...this.adapterStderrTailExtra()
          });
        });
      });
    } else {
      // connect mode: an external DAP server is already listening (e.g. remote
      // rdbg attach). There is no adapter process to monitor — termination is
      // detected via socket close (dap_connection_closed), not process exit.
      this.adapterProcess = null;
      this.adapterRecentStderr = null;
      this.adapterStderrClosed = null;
      this.logger!.info(
        `[Worker] Connecting directly to DAP server at ${spawnConfig.host}:${spawnConfig.port} (no adapter process to monitor)`
      );
      // The counterpart of `adapter_spawned` (issue #1139): the parent's
      // init-timeout diagnosis, and this worker's own failure report, name
      // the endpoint instead of an adapter that was never started.
      this.directConnect = {
        host: spawnConfig.host,
        port: spawnConfig.port,
        ...(spawnConfig.listener ? { listener: spawnConfig.listener } : {})
      };
      this.sendStatus('direct_connect', { ...this.directConnect });
    }

    // Connect to adapter
    try {
      this.dapClient = connectOptions
        ? await this.connectionManager!.connectWithRetry(spawnConfig.host, spawnConfig.port, connectOptions)
        : await this.connectionManager!.connectWithRetry(spawnConfig.host, spawnConfig.port);

      // An adapter can die while connectWithRetry is resolving.
      if (!this.ending.decided && this.dapClient.ending) this.ending = this.dapClient.ending;
      // Record the break-on-exception mode on the client so DAP child
      // sessions (js-debug) can apply the same filters (issue #220).
      this.dapClient.setExceptionBreakMode?.(payload.breakOnExceptions ?? 'none');

      // Init-progress fact for the parent's proxyInitTimeout diagnosis (issue
      // #493). Deliberately NOT 'adapter_connected', whose parent handler marks
      // the session initialized to unblock the js-debug queueing handshake.
      this.sendStatus('dap_handshake_stage', { stage: 'transport_connected' });

      // The session tree (issue #1081): a policy with the adoption contract
      // reports the processes its debuggee starts on this connection; hold
      // each report for the parent process to adopt or release.
      if (this.adapterPolicy.childAdoption) {
        this.childConnections = new ChildConnections({
          messageSender: this.dependencies.messageSender,
          logger: this.logger!,
          endScheduler: this.treeEnds,
          adoption: {
            dapClientFactory: this.dependencies.dapClientFactory,
            connectionManager: this.connectionManager!,
            policy: this.adapterPolicy,
            host: spawnConfig.host,
            port: spawnConfig.port,
            adapterId: this.adapterPolicy.getDapAdapterConfiguration().type,
            breakOnExceptions: payload.breakOnExceptions,
            launchConfig: payload.launchConfig,
            getBreakpointGate: () => ({
              backendVersion: this.currentInitPayload?.backendVersion,
              runConfig: (this.currentInitPayload?.launchConfig ?? {}) as Record<string, unknown>
            }),
            // The root's own start request decides, a launch's or an attach's (issue #1130).
            stepsThroughSkippedCode: () => this.dapClient?.stepsThroughSkippedCode?.()
          }
        });
        this.childConnections.attach(this.dapClient, this.treeRootId);
      }

      // Set up event handlers
      this.setupDapEventHandlers();

      // Detect attach mode from launchConfig. Needed to determine the DAP
      // sequence below AND the shutdown behavior (attach mode must detach
      // with terminateDebuggee=false so the target survives) — including for
      // command-queueing policies (js-debug), whose handshake is driven by
      // the SessionManager rather than this worker.
      const isAttachMode = launchConfigIsAttach(payload.launchConfig);
      this.isAttachMode = isAttachMode;
      if (this.dapClient.ending) {
        this.dapClient.ending.onHandshake = (stage, verb) => {
          // The timeout diagnosis names the requested operation even when
          // a launch uses attach on the socket (rdbg).
          const command = verb === 'attach' && !isAttachMode ? 'launch' : verb;
          this.sendStatusSafely('dap_handshake_stage', { stage, command });
        };
      }
      // The launcher's decision, stamped on the payload: an attach never
      // carries it, and a launch config reshaped by an adapter transform
      // cannot desync it (issue #746).
      this.debuggerOff = !isAttachMode && payload.debuggerOff === true;

      // Check if adapter requires command queueing
      if (this.adapterPolicy.requiresCommandQueueing()) {
        this.logger!.info(`[Worker] ${this.adapterPolicy.name} adapter detected; command queueing enabled (attachMode=${isAttachMode})`);
        // Queueing policies never reach handleInitializedEvent's config
        // sequence, so seed the pre-launch function breakpoints here — for
        // cdp-delivery policies (js-debug, issue #295) this lands in the CDP
        // bridge's desired set BEFORE the handshake's launch can produce the
        // entry stop the bridge binds at.
        await this.sendInitialFunctionBreakpoints();
        this.state = ProxyState.CONNECTED;
        const expectsProgramTarget = this.adapterPolicy.childSessionStrategy === 'launchWithPendingTarget';
        this.sendStatus('adapter_connected', expectsProgramTarget ? { expectsProgramTarget: true } : {});
        // Queueing policies never reach handleInitializedEvent, which is where
        // every other adapter reports adapter_configured_and_launched — so a
        // js-debug launch had no readiness signal but a stop, a terminal
        // event, or the 30 s ceiling (issue #704). Record target connection as
        // soon as a target connects (issue #1464), and report launch readiness
        // once adoption completes.
        let targetConnectedReported = false;
        const reportProgramTargetConnected = () => {
          if (targetConnectedReported || this.state !== ProxyState.CONNECTED) {
            return;
          }
          targetConnectedReported = true;
          this.sendStatusSafely('program_target_connected');
        };
        this.dapClient.on('target-connected', reportProgramTargetConnected);
        this.dapClient.on('child-adopted', () => {
          if (this.state !== ProxyState.CONNECTED) {
            return;
          }
          // The emitter sits inside the adoption's try: a throw here would
          // roll back a healthy adoption, so contain it.
          try {
            this.reportConfiguredAndLaunched();
          } catch (err) {
            this.logger?.warn(`[Worker] configured status after child adoption failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        });
        await this.drainPreConnectQueue();
      } else {
        const initBehavior = this.adapterPolicy.getInitializationBehavior();

        // For adapters that send 'initialized' before launch/attach (Go/Delve, Java),
        // set up deferred handling BEFORE sending 'initialize' to avoid a race where
        // both the initialize response and initialized event arrive in the same TCP
        // packet and the event is processed before the flag is set.
        if (isAttachMode || initBehavior.sendLaunchBeforeConfig) {
          this.deferInitializedHandling = true;
          this.initializedEventPromise = new Promise<void>((resolve) => {
            this.initializedEventResolver = resolve;
          });
        }

        // Initialize DAP session with correct adapterId
        const capabilities = await this.awaitInitializeResponse(payload, initBehavior, isAttachMode);
        if (capabilities) {
          this.captureAdapterCapabilities(capabilities);
        }

        if (isAttachMode && initBehavior.sendAttachBeforeInitialized) {
          // ATTACH-FIRST MODE: Send attach immediately, then wait for initialized.
          // Some adapters (debugpy) only send 'initialized' AFTER processing the
          // attach request — and only respond to attach after configurationDone,
          // so the attach response must not be awaited before handleInitializedEvent.
          const attachPayload = payload.launchConfig || {};
          this.logger!.info(`[Worker] Attach-first mode — sending attach. Keys: ${Object.keys(attachPayload).join(', ')}`);
          const attachRequest = this.trackedHandshakeRequest('attach', () =>
            this.connectionManager!.sendAttachRequest(this.dapClient!, attachPayload));
          // Surface early attach failures (connection refused, bad args) instead
          // of waiting out the initialized timeout. Promise.race subscribes to
          // every arm, so this rejection is consumed even when another arm wins.
          const attachFailure = new Promise<never>((_, reject) => {
            attachRequest.catch(reject);
          });

          this.logger!.info('[Worker] Attach sent, waiting for "initialized" event');
          await Promise.race([
            this.initializedEventPromise!,
            attachFailure,
            new Promise((_, reject) =>
              setTimeout(() => reject(new Error('Timeout waiting for initialized event after attach')), 15000)
            )
          ]);

          this.deferInitializedHandling = false;
          await this.handleInitializedEvent();
          // Now that configurationDone is sent, the adapter's attach response
          // can arrive; propagate an attach failure if it rejected instead.
          await attachRequest;
        } else if (isAttachMode) {
          // STANDARD ATTACH MODE: Wait for "initialized" event BEFORE sending attach
          // Some adapters send "initialized" after initialize response, before attach
          this.logger!.info('[Worker] Waiting for "initialized" event before sending attach');
          await Promise.race([
            this.initializedEventPromise!,
            new Promise((_, reject) =>
              setTimeout(() => reject(new Error('Timeout waiting for initialized event')), 5000)
            )
          ]);

          this.logger!.info('[Worker] "initialized" event received, sending attach request');

          await this.trackedHandshakeRequest('attach', () => this.connectionManager!.sendAttachRequest(
            this.dapClient!,
            payload.launchConfig || {}
          ));

          this.deferInitializedHandling = false;
          await this.handleInitializedEvent();
        } else if (initBehavior.sendLaunchBeforeConfig) {
          // TWO-PHASE INITIALIZED HANDLING for adapters like Go/Delve, Java/JDI bridge
          // Phase 1: Brief wait — some adapters send initialized immediately after initialize.
          // Under an honoured noDebug there is no configuration to precede the
          // launch, so neither phase waits (issue #746): Delve, correctly, sends
          // no "initialized" when it is not debugging.
          let receivedBeforeLaunch = false;
          if (this.debuggerOff) {
            this.logger!.info('[Worker] noDebug is honoured by this adapter: not waiting for "initialized" before or after launch (issue #746)');
          } else {
            this.logger!.info('[Worker] Phase 1: Waiting briefly for "initialized" event before launch');
            receivedBeforeLaunch = await Promise.race([
              this.initializedEventPromise!.then(() => true as const),
              new Promise<false>(resolve => setTimeout(() => resolve(false), 2000))
            ]);

            if (receivedBeforeLaunch) {
              this.logger!.info('[Worker] "initialized" event received before launch');
            } else {
              this.logger!.warn('[Worker] "initialized" event not received within 2s — falling back to launch-first flow');
            }
          }

          // Standard two-phase: send launch, wait for response, then configurationDone
          await this.sendTrackedLaunch(payload);

          if (this.debuggerOff) {
            await this.completeDebuggerOffLaunch();
          } else {
            if (!receivedBeforeLaunch) {
              // Phase 2: Wait for initialized after launch
              this.logger!.info('[Worker] Phase 2: Waiting for "initialized" event after launch');
              await Promise.race([
                this.initializedEventPromise!,
                new Promise((_, reject) =>
                  setTimeout(() => reject(new Error('Timeout waiting for initialized event (after launch fallback)')), 10000)
                )
              ]);
              this.logger!.info('[Worker] "initialized" event received after launch (fallback succeeded)');
            }

            this.deferInitializedHandling = false;
            await this.handleInitializedEvent();
          }
        } else {
          // LAUNCH MODE: Send launch request FIRST, then wait for "initialized"
          // Python/debugpy sends "initialized" AFTER receiving the launch request
          this.logger!.info('[Worker] Sending launch request with scriptPath:', payload.scriptPath);

          await this.sendTrackedLaunch(payload);

          if (this.debuggerOff) {
            await this.completeDebuggerOffLaunch();
          }
        }
      }

      if (!this.debuggerOff) {
        this.logger!.info('[Worker] Waiting for "initialized" event from adapter.');
      }
    } catch (error) {
      // Report before tearing down. shutdown() below waits on the debuggee
      // and sweeps the adapter's process group (hundreds of ms); meanwhile
      // the adapter's own exit reaches the parent as `adapter_exited`, which
      // fails the launch with a generic "Proxy exited during initialization"
      // and discards the reason sent afterwards — Delve refusing a too-new Go
      // toolchain read as a bare exit code 0. A direct connection whose
      // socket died has reported already (reportDirectConnectDrop).
      const report = this.initFailureReported ?? this.describeInitFailure(payload, error);
      if (!this.initFailureLogged) {
        this.initFailureLogged = true;
        this.logger?.error(`[Worker] ${report}`, error);
      }
      if (this.initFailureReported === null) {
        this.initFailureReported = report;
        this.sendError(report);
      }
      await this.shutdown();
      throw error;
    }
  }

  /**
   * The one line the parent gets for a failed init: the reason plus the
   * adapter spawn config (command + args only, NOT env) and its process state.
   */
  private describeInitFailure(payload: ProxyInitPayload, error: unknown): string {
    // A direct connection has no adapter command, executable or process to
    // describe: what failed is the endpoint the caller named (issue #1139).
    if (this.directConnect) {
      return this.describeDirectConnectFailure(this.directConnect, error);
    }
    const message = error instanceof Error ? error.message : String(error);
    const context = adapterContext(payload, this.adapterProcess?.pid, this.adapterProcess?.exitCode);
    return `Critical initialization error: ${message} ${context}`;
  }

  /** A failed direct-connect init, worded by endpoint (issue #1139). */
  private describeDirectConnectFailure(endpoint: DirectConnectEndpoint, error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    // The connection was made and `initialize` got no answer in DAP — the
    // endpoint hung up or reset the connection, or the request died on the
    // wire. A refusal in DAP (DapResponseError) is an answer: that endpoint
    // is a debug server.
    if (this.dapClient && !this.initializeAnswered && !(error instanceof DapResponseError)) {
      return `Critical initialization error: ${ErrorMessages.directConnectInitializeUnanswered(endpoint, message, this.isAttachMode)}`;
    }
    return `Critical initialization error: ${message} [direct connect to ${endpoint.host}:${endpoint.port}; no adapter process was started]`;
  }

  /** A direct-connect attach whose handshake has not completed (issue #1139). */
  private inDirectConnectHandshake(): boolean {
    return this.directConnect !== null && this.state === ProxyState.INITIALIZING;
  }

  /**
   * A direct connection that dies during the handshake is the init failure,
   * and the socket says so before anything else does: a reset arrives as the
   * client's `error` event and a hang-up as its `close` event, both ahead of
   * the pending request's rejection reaching the init catch or the
   * configuration phase. The parent fails the attach on the first thing it is
   * sent — and what a close used to send first was the connection-closed
   * status, read as "Proxy exited during initialization". So the first socket
   * event sends the init-failure report and latches it; a later event, the
   * init catch and the configuration phase then send nothing more.
   */
  private reportDirectConnectDrop(reason: Error): void {
    if (!this.directConnect || this.initFailureReported !== null) {
      return;
    }
    const report = this.describeDirectConnectFailure(this.directConnect, reason);
    this.initFailureReported = report;
    this.sendError(report);
  }

  /**
   * Await the adapter's initialize response. For launch-mode policies that
   * declare initializeResponseOptional (rdbg, issue #492), the response is
   * raced against the already-armed 'initialized' event plus a grace period:
   * rdbg can process the request — proving it with the event — yet never send
   * the response, which would otherwise park this await until the parent's
   * 30s deadline kills the session. If the event wins, the launch proceeds
   * with unknown capabilities (a documented-legal value) and a late response
   * still captures them.
   */
  /**
   * Run a blocking init-phase DAP request bracketed by handshake-stage
   * statuses, so the parent knows which request is outstanding if the init
   * deadline fires (issue #493). A rejection leaves the request marked
   * pending — its own error carries the diagnosis then.
   */
  /**
   * The tracked launch request, with its outcome recorded for the terminal
   * signals (#746): under an honoured noDebug a `terminated` dispatched from
   * the same socket read as the launch response waits for this.
   */
  private async sendTrackedLaunch(payload: ProxyInitPayload): Promise<void> {
    // The DAP verb the launch goes out as: 'launch' unless the policy names
    // 'attach' (rdbg stops at entry only on attach, issue #798). The
    // handshake stage stays 'launch' either way: it is what the caller asked
    // for, and what the init-timeout diagnosis should name — the DAP trace
    // shows the verb on the wire.
    const verb = this.adapterPolicy.getInitializationBehavior().launchRequestCommand;
    // The effective entry-stop request, resolved the way sendLaunchRequest
    // resolves it: the transformed config's value wins over the tool's.
    const stopOnEntry = typeof payload.launchConfig?.stopOnEntry === 'boolean'
      ? payload.launchConfig.stopOnEntry
      : payload.stopOnEntry;
    const requestCommand = typeof verb === 'function' ? verb({ stopOnEntry: stopOnEntry === true }) : (verb ?? 'launch');
    const launch = this.trackedHandshakeRequest('launch', () => this.connectionManager!.sendLaunchRequest(
      this.dapClient!,
      payload.scriptPath,
      payload.scriptArgs,
      payload.stopOnEntry,
      payload.justMyCode,
      payload.launchConfig,
      { requestCommand }
    ));
    this.launchOutcome = launch.then(() => true, () => false);
    await launch;
  }

  /**
   * Under an honoured noDebug, a terminal DAP event must not outrun the
   * launch response it may share a socket read with (#746): once the launch
   * has succeeded, the launch is reported configured before the event goes
   * out, so the parent never sees the exit of a launch it was not told
   * completed. A launch that failed, or has not been sent, holds nothing.
   */
  private async settleDebuggerOffLaunch(): Promise<void> {
    if (!this.debuggerOff || !this.launchOutcome) {
      return;
    }
    // Bounded like the slot's other waits (the 2 s stdio-drain backstop): a
    // launch request the adapter never answers must not hold its own exit
    // behind the 30 s request timeout. Contained: nothing here may abort
    // the forward of the terminal event that follows. And no configuration
    // phase is opened from here: the program has ended, a phase against it
    // is pointless and could hang the exit — a pending one is dropped, one
    // in flight is left to finish on its own (its report is idempotent).
    let timer: NodeJS.Timeout | undefined;
    const backstop = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), TERMINAL_SIGNAL_BACKSTOP_MS);
    });
    try {
      if (await Promise.race([this.launchOutcome, backstop])) {
        this.deferInitializedHandling = false;
        this.initializedEventPending = false;
        this.markConfiguredAndLaunched();
      }
    } catch (err) {
      this.logger?.warn(`[Worker] completing the debugger-off launch ahead of a terminal event failed (continuing): ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  private async trackedHandshakeRequest<T>(command: string, run: () => Promise<T>): Promise<T> {
    // Clients without socket instrumentation retain the manager-level
    // progress reports. Instrumented clients report once at the socket.
    if (this.dapClient?.ending) return run();
    this.sendStatus('dap_handshake_stage', { stage: 'request_pending', command });
    const result = await run();
    this.sendStatus('dap_handshake_stage', { stage: 'response_received', command });
    return result;
  }

  private async awaitInitializeResponse(
    payload: ProxyInitPayload,
    initBehavior: ReturnType<AdapterPolicy['getInitializationBehavior']>,
    isAttachMode: boolean
  ): Promise<DebugProtocol.Capabilities | undefined> {
    const instrumented = !!this.dapClient?.ending;
    if (!instrumented) this.sendStatus('dap_handshake_stage', { stage: 'request_pending', command: 'initialize' });
    // Promise.resolve: initializeSession stubs may return bare undefined
    // (documented-legal for degenerate adapters).
    const initPromise = Promise.resolve(this.connectionManager!.initializeSession(
      this.dapClient!,
      payload.sessionId,
      this.adapterPolicy.getDapAdapterConfiguration().type
    )).then((caps) => {
      this.initializeAnswered = true;
      if (!instrumented) this.sendStatus('dap_handshake_stage', { stage: 'response_received', command: 'initialize' });
      return caps;
    });

    if (isAttachMode || !initBehavior.initializeResponseOptional || !this.initializedEventPromise) {
      return initPromise;
    }

    const requestSentAt = Date.now();
    // `settled` gates the grace timer: when the response wins the race, the
    // event's continuation (which may fire later, or in the same tick) must
    // not arm a stray timer.
    let settled = false;
    let graceTimer: NodeJS.Timeout | undefined;
    const eventThenGrace = this.initializedEventPromise.then(
      () => new Promise<'initialize-response-missing'>((resolve) => {
        if (settled) {
          resolve('initialize-response-missing'); // unobserved: the race is already decided
          return;
        }
        graceTimer = setTimeout(() => resolve('initialize-response-missing'), INITIALIZE_RESPONSE_GRACE_MS);
      })
    );

    try {
      const raced = await Promise.race([initPromise, eventThenGrace]);
      if (raced !== 'initialize-response-missing') {
        return raced;
      }
    } finally {
      settled = true;
      if (graceTimer) {
        clearTimeout(graceTimer);
      }
    }

    this.logger!.warn(
      `[Worker] 'initialized' event arrived but the 'initialize' response is still missing ` +
      `${Date.now() - requestSentAt}ms after the request (issue #492: rdbg can silently drop the ` +
      `response frame). Proceeding with the launch without adapter capabilities.`
    );
    // A late response still yields capabilities; the request's own timeout
    // rejection must not become an unhandled rejection.
    initPromise.then((caps) => {
      if (caps) {
        this.captureAdapterCapabilities(caps);
      }
    }).catch(() => {});
    return undefined;
  }

  private reportLoss(status: 'dap_connection_closed' | 'adapter_exited', code?: number | null, signal?: string | null): void {
    // First observation wins. A later process exit can still describe a lost
    // connection and ends any surviving child views served by that process.
    if (this.loss) {
      if (this.loss !== 'dap_connection_closed' || status !== 'adapter_exited') return;
    } else {
      if (this.state !== ProxyState.CONNECTED || this.terminalSignalArrived || this.dapDisconnectSent) return;
      this.loss = status;
    }
    this.sendStatus(status, { expected: false, code, signal, ...this.adapterStderrTailExtra() });
  }

  private setupDapEventHandlers(): void {
    if (!this.dapClient || !this.connectionManager) return;

    // The custom events the policy's live update asks for (issue #876: Flutter's
    // `flutter.appStart` / `flutter.appStarted`), forwarded as generic DAP events — the session
    // keeps the policy's state from them. Nothing else about them is interpreted here.
    for (const name of this.adapterPolicy.liveUpdate?.events ?? []) {
      this.dapClient.on(name, (body: unknown) => {
        this.logger?.info(`[Worker] DAP event: ${name} (live update; forwarded)`);
        this.afterPendingStops(() => this.sendDapEvent(name, body as DebugProtocol.Event['body']));
      });
    }
    // The proxy stepper's records of a step (issue #1130): its walk through
    // skipped code started or ended, or it ended the step by resuming the
    // program. The pending step's answer reads the latest. A child
    // connection's stepper sends its own straight to the parent
    // (child-connections.ts).
    for (const name of PROXY_STEP_RECORD_EVENTS) {
      this.dapClient.on(name, (body: unknown) => {
        this.afterPendingStops(() => this.sendDapEvent(name, body as DebugProtocol.Event['body']));
      });
    }

    this.dapClient.on('transportLost', () => this.reportLoss('dap_connection_closed'));
    this.connectionManager.setupEventHandlers(this.dapClient, {
      onInitialized: async () => {
        // Nothing awaits this listener — a rejection escaping it has no
        // handler and surfaces as an unhandled rejection (issue #420), so
        // failures are contained and logged here.
        try {
          // Update adapter state
          if (this.adapterPolicy.updateStateOnEvent) {
            this.adapterPolicy.updateStateOnEvent('initialized', {}, this.adapterState);
          }

          if (this.adapterPolicy.requiresCommandQueueing()) {
            this.logger!.info(`[Worker] DAP "initialized" (${this.adapterPolicy.name}) received; forwarding event and draining queue.`);
            this.afterPendingStops(() => this.sendDapEvent('initialized', {}));
            await this.drainCommandQueue();
          } else {
            // If we're deferring initialized handling (e.g., to send launch/attach first),
            // mark the event as pending and resolve the promise to signal it arrived
            if (this.deferInitializedHandling) {
              this.logger!.info('[Worker] DAP "initialized" event received but deferred until after launch/attach');
              this.initializedEventPending = true;
              if (this.initializedEventResolver) {
                this.initializedEventResolver();
              }
            } else {
              await this.handleInitializedEvent();
            }
          }
        } catch (error) {
          this.logger!.error('[Worker] Error handling DAP "initialized" event:', error);
        }
      },
      onOutput: (body) => {
        // The one verbatim copy of debuggee output in the logs, at debug
        // level only and masked like get_output is (issue #852).
        this.logger!.debug('[Worker] DAP event: output', sanitizePayloadForLogging(body));
        this.noteDebuggeeExitCodeFromOutput(body);
        this.afterPendingStops(() => this.sendDapEvent('output', body));
      },
      onCapabilities: (body) => this.mergeAdapterCapabilities(body),
      onStopped: (body) => {
        this.ending.motion = undefined;
        this.logger!.info(`[Worker] DAP event: stopped reason=${body.reason} threadId=${body.threadId} allThreadsStopped=${body.allThreadsStopped}`);
        // A stop that arrives while an entry stop is held supersedes it: the program moved on.
        if (this.heldEntryStop) {
          this.supersedeHeldEntryStop();
        }
        // A fresh stop owns the next resume, even if it just superseded an entry on this thread.
        if (typeof body.threadId === 'number') {
          this.forgetResumeDrop(body.threadId);
        }
        // Adapters whose own entry stop is bookkeeping (the Dart SDK adapters pause each new
        // isolate to configure it and resume it themselves a millisecond later, issue #790):
        // hold it, and let the resume that follows cancel it — the session never sees that
        // flicker. A durable entry stop (a VM started with --pause_isolates_on_start) outlives
        // the hold and is forwarded. The entry stop a `stopOnEntry` caller asked for comes
        // from the armed entry breakpoint below. The hold is taken before any await: the
        // resume arrives in the same chunk, and must find the hold in place.
        if (body.reason === 'entry' && this.adapterPolicy.suppressesAdapterEntryStop) {
          const held = body;
          const holdMs = DapProxyWorker.ENTRY_STOP_HOLD_MS;
          const timer = setTimeout(() => {
            this.heldEntryStop = undefined;
            this.logger!.info(`[Worker] Entry stop outlived the ${holdMs} ms hold: forwarding it as durable`);
            void this.forwardOrBackfillStop(held, holdMs);
          }, holdMs);
          timer.unref?.();
          this.heldEntryStop = { body: held, timer };
          this.logger!.info(`[Worker] Holding the adapter's entry stop for ${holdMs} ms (policy suppressesAdapterEntryStop)`);
          return;
        }
        return this.forwardOrBackfillStop(body);
      },
      onContinued: (body) => {
        const scope = resumeScope(body);
        const held = this.heldEntryStop;
        const cancelsEntry = held !== undefined && scope.covers(held.body.threadId);
        if (cancelsEntry) {
          this.dropHeldEntryStop('continued');
        }

        // An all-thread resume retires every pending drop but is never a
        // single isolate's delayed bookkeeping resume.
        const { singleThreadId } = scope;
        let resumesSupersededEntry = false;
        if (singleThreadId === undefined) {
          for (const id of this.pendingResumeDrops.keys()) {
            this.forgetResumeDrop(id);
          }
        } else {
          resumesSupersededEntry = this.forgetResumeDrop(singleThreadId);
        }

        this.afterPendingStops(() => {
          // A resume can cover both an unpublished entry and the published stop.
          const resumesPublishedStop = this.lastStop !== null && scope.covers(this.lastStop.threadId);
          if (resumesPublishedStop) {
            this.lastStop = null;
          }
          if (resumesPublishedStop || (!cancelsEntry && !resumesSupersededEntry)) {
            this.logger!.info('[Worker] DAP event: continued', body);
            this.mirrorServer?.broadcastEvent('continued', body ?? {});
            this.sendDapEvent('continued', body);
          }
        });
      },
      onThread: (body) => {
        this.logger!.debug('[Worker] DAP event: thread', body);
        this.afterPendingStops(() => this.sendDapEvent('thread', body));
      },
      onBreakpoint: (body) => {
        // Deferred verification/relocation pushed by the adapter after the
        // setBreakpoints response (issue #236). An event without a source gets
        // the file its id was answered for (issue #790) — or waits for the
        // answer that is about to name it.
        const enriched = this.withBreakpointSource(body);
        if (enriched === body && this.holdsBreakpointEvent(body)) {
          this.logger!.debug('[Worker] DAP event: breakpoint held until the in-flight setBreakpoints names its id', body);
          this.heldBreakpointEvents.push(body);
          return;
        }
        this.logger!.debug('[Worker] DAP event: breakpoint', enriched);
        this.afterPendingStops(() => this.sendDapEvent('breakpoint', enriched));
      },
      onExited: (body) => {
        this.ending.event('exited', body, false);
        this.dropHeldEntryStop('the program exited');
        this.logger!.info(`[Worker] DAP event: exited exitCode=${body.exitCode}`);
        // A real exited event stays authoritative - suppress synthesis (issue #247).
        // Set synchronously, before any await, so a racing terminated sees it.
        this.exitedEventSeen = true;
        return this.enqueueTerminalSignal('exited', async () => {
          await this.waitForAdapterStdioDrain();
          await this.waitForChildEventFlush();
          this.forwardNativeExit();
        });
      },
      onTerminated: (body) => {
        this.ending.decide({ kind: 'terminated' });
        this.dropHeldEntryStop('the session terminated');
        this.logger!.info(`[Worker] DAP event: terminated body=${JSON.stringify(body)}`);
        // When adapter stdio is forwarded as debuggee output, the exit-time
        // flush of a block-buffered pipe arrives milliseconds AFTER the DAP
        // terminated event — but the SessionManager reacts to terminated by
        // stopping the proxy, which drops late messages. Hold terminated
        // until the streams have drained so the output wins the race.
        return this.enqueueTerminalSignal('terminated', async () => {
          await this.waitForAdapterStdioDrain();
          await this.waitForChildEventFlush();
          // An X decoded during any drain or fallback wait belongs ahead
          // of T. Its own later queue slot will find it already forwarded.
          await this.maybeSynthesizeExitedEvent();
          await this.maybeSynthesizeExitedFromAdapterExit();
          await this.maybeSynthesizeExitedFromOutput();
          this.forwardNativeExit();
          this.terminalDapEventForwarded = true;
          this.sendDapEvent('terminated', body);
          this.shutdownUnlessChildrenLive();
        });
      },
      onError: (err) => {
        this.logger!.error('[Worker] DAP client error:', err);
        if (this.inDirectConnectHandshake()) {
          this.reportDirectConnectDrop(err);
          return;
        }
        if (this.state === ProxyState.CONNECTED) {
          this.reportLoss('dap_connection_closed');
          return;
        }
        this.sendError(`DAP client error: ${err.message}`);
      },
      onClose: () => {
        this.logger!.info('[Worker] DAP client connection closed.');
        // Ahead of the terminal status below: the reason for a failed
        // direct-connect handshake, in the words the client gives the
        // requests it rejects on a close.
        if (this.inDirectConnectHandshake()) {
          this.reportDirectConnectDrop(new Error('DAP client disconnected'));
        }
        // A live connection loss precedes request failures. Orderly endings
        // still wait behind exited/terminated and their output drain (#222).
        this.reportLoss('dap_connection_closed');
        return this.enqueueTerminalSignal('dap_connection_closed', async () => {
          await this.waitForAdapterStdioDrain();
          await this.waitForChildEventFlush();
          // The tail rides this status too (issue #897): js-debug writes
          // "Could not connect to debug target" to stderr and drops the
          // socket 2 ms later with its process still alive, so this — not
          // adapter_exited — is the message that can carry the line.
          if (!this.loss) this.sendStatus('dap_connection_closed', {
            expected: this.isTerminationExpected(),
            ...this.adapterStderrTailExtra()
          });
          this.shutdownUnlessChildrenLive();
        });
      }
    });
  }

  /**
   * Handle DAP initialized event
   */
  private async handleInitializedEvent(): Promise<void> {
    if (this.initializedEventHandled) {
      this.logger!.info('[Worker] DAP "initialized" event already handled, skipping duplicate.');
      // A second caller (the launch response and a terminal signal both
      // completing a debugger-off launch, #746) waits for the phase the
      // first one started rather than reporting configured mid-phase.
      if (this.initializedPhase) {
        await this.initializedPhase;
      }
      return;
    }
    this.initializedEventHandled = true;
    this.logger!.info('[Worker] DAP "initialized" event received.');

    if (!this.currentInitPayload || !this.dapClient || !this.connectionManager) {
      throw new Error('Missing required state in initialized handler');
    }

    // Tracked while in flight: a launch response landing mid-phase under an
    // honoured noDebug waits for it before reporting configured (#746).
    const phase = this.runConfigurationPhase(this.currentInitPayload, this.dapClient, this.connectionManager);
    this.initializedPhase = phase;
    try {
      await phase;
    } finally {
      if (this.initializedPhase === phase) {
        this.initializedPhase = null;
      }
    }
  }

  /** Record which file the adapter's breakpoint ids in a `setBreakpoints` answer belong to. */
  private rememberBreakpointFiles(sourcePath: string, answered: DebugProtocol.Breakpoint[]): void {
    for (const bp of answered) {
      if (typeof bp.id === 'number') {
        this.breakpointFiles.set(bp.id, sourcePath);
      }
    }
  }

  /**
   * A `breakpoint` event body with its `source` filled in from the relayed `setBreakpoints`
   * bookkeeping when the adapter omitted it (issue #790); the body as-is otherwise.
   */
  private withBreakpointSource(body: DebugProtocol.BreakpointEvent['body']): DebugProtocol.BreakpointEvent['body'] {
    const bp = body?.breakpoint;
    if (!bp || bp.source || typeof bp.id !== 'number') {
      return body;
    }
    const file = this.breakpointFiles.get(bp.id);
    if (!file) {
      return body;
    }
    return { ...body, breakpoint: { ...bp, source: { path: file } } };
  }

  private static readonly STOP_THREAD_LOOKUP_MS = 2_000;
  private readonly stopHolds: Array<{
    body: DebugProtocol.StoppedEvent['body'];
    stopSeq: number;
    ready: boolean;
    timer: NodeJS.Timeout;
    following: Array<() => void>;
  }> = [];

  // Only root event publication waits. DAP responses (including threads),
  // request processing and other connections never pass through this hold.
  private afterPendingStops(publish: () => void): void {
    const tail = this.stopHolds.at(-1);
    if (tail) tail.following.push(publish);
    else publish();
  }

  private forwardOrBackfillStop(body: DebugProtocol.StoppedEvent['body'], alreadyHeldMs = 0): void | Promise<void> {
    // Reserve the position before backfill. A write can overtake publication.
    const stopSeq = ++this.stopSeq;
    if (typeof body.threadId === 'number' || !this.dapClient || this.terminalSignalArrived) {
      this.afterPendingStops(() => this.forwardStop(body, stopSeq));
      return;
    }

    // Start even while an earlier lookup is outstanding. Only publication
    // waits for predecessors. A late answer never touches the published body.
    const finish = (id?: number) => {
      if (hold.ready) return;
      hold.ready = true;
      clearTimeout(hold.timer);
      if (typeof id === 'number') hold.body = { ...body, threadId: id };
      this.releaseStops();
    };
    const hold = {
      body, stopSeq, ready: false, following: [],
      timer: setTimeout(finish, DapProxyWorker.STOP_THREAD_LOOKUP_MS - alreadyHeldMs)
    };
    this.stopHolds.push(hold);
    return this.backfillThreadId().then(finish);
  }

  private releaseStops(terminal = false): void {
    while (this.stopHolds.length && (terminal || this.stopHolds[0].ready)) {
      const hold = this.stopHolds.shift()!;
      hold.ready = true;
      clearTimeout(hold.timer);
      this.forwardStop(hold.body, hold.stopSeq);
      for (const publish of hold.following) publish();
      hold.following.length = 0;
    }
  }

  private async backfillThreadId(): Promise<number | undefined> {
    try {
      const resp = await this.dapClient!.sendRequest<DebugProtocol.ThreadsResponse>('threads', {});
      return resp.success === false ? undefined : resp.body?.threads?.[0]?.id;
    } catch (err: unknown) {
      this.logger!.warn('[Worker] Failed to auto-discover threads:', err instanceof Error ? err.message : String(err));
      return undefined;
    }
  }

  private forgetResumeDrop(threadId: number): boolean {
    const timer = this.pendingResumeDrops.get(threadId);
    if (!timer) {
      return false;
    }
    clearTimeout(timer);
    this.pendingResumeDrops.delete(threadId);
    return true;
  }

  /** A later stop superseded the held entry stop; its thread's own resume is still due. */
  private supersedeHeldEntryStop(): void {
    const held = this.heldEntryStop;
    if (!held) {
      return;
    }
    clearTimeout(held.timer);
    this.heldEntryStop = undefined;
    const threadId = held.body.threadId;
    if (typeof threadId === 'number') {
      clearTimeout(this.pendingResumeDrops.get(threadId));
      const forget = setTimeout(() => this.pendingResumeDrops.delete(threadId), DapProxyWorker.ENTRY_STOP_HOLD_MS);
      forget.unref?.();
      this.pendingResumeDrops.set(threadId, forget);
    }
    this.logger!.info(`[Worker] A later stop supersedes the held entry stop${typeof threadId === 'number' ? ` (thread ${threadId})` : ''}`);
  }

  /** Discard an unpublished entry and cancel its promotion timer. */
  private dropHeldEntryStop(why: string): void {
    const held = this.heldEntryStop;
    if (!held) {
      return;
    }
    clearTimeout(held.timer);
    this.heldEntryStop = undefined;
    this.logger!.info(`[Worker] Dropping the held entry stop: ${why}`);
  }

  /**
   * Append the armed entry breakpoint to a relayed `setBreakpoints` for its file; returns its
   * index in the request (to strip from the answer and read its new id), undefined when nothing
   * is armed or the request is for another file.
   */
  private appendEntryBreakpoint(dapArgs: unknown): number | undefined {
    const entry = this.entryBreakpoint;
    const args = dapArgs as { source?: { path?: string }; breakpoints?: DebugProtocol.SourceBreakpoint[] } | undefined;
    if (!entry || typeof args?.source?.path !== 'string') {
      return undefined;
    }
    const fold = (p: string): string => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
    if (fold(args.source.path) !== fold(entry.file)) {
      return undefined;
    }
    const breakpoints = Array.isArray(args.breakpoints) ? args.breakpoints : [];
    args.breakpoints = [...breakpoints, { line: entry.line }];
    return breakpoints.length;
  }

  /**
   * The stop as the session sees it: the armed entry breakpoint's first hit relabelled `entry`
   * (issue #790), then the mirror and the parent. The hit is recognised by id when the adapter
   * names `hitBreakpointIds`; the Dart SDK adapters name none, and there the first breakpoint
   * stop while the entry breakpoint is armed is that breakpoint — it sits on main's first
   * statement, and nothing runs before main.
   */
  private forwardStop(body: DebugProtocol.StoppedEvent['body'], stopSeq: number): void {
    const entryId = this.entryBreakpointAdapterId;
    if (entryId !== undefined && this.entryHitPending && body.reason === 'breakpoint') {
      const ids = Array.isArray(body.hitBreakpointIds) ? body.hitBreakpointIds : undefined;
      if (ids === undefined || ids.includes(entryId)) {
        this.entryHitPending = false;
        body = { ...body, reason: 'entry', ...(ids ? { hitBreakpointIds: ids.filter((id) => id !== entryId) } : {}) };
        this.logger!.info(`[Worker] Entry breakpoint ${entryId} hit${ids ? '' : ' (first breakpoint stop, no ids named)'}: reporting the stop as reason=entry`);
      }
    }
    // Mirror clients get the post-backfill body, and a late-joining IDE
    // replays it as its landing stop (issue #217).
    if (stopSeq > this.order.unansweredThrough && !this.order.resumed(stopSeq, body.threadId)) {
      this.replaySeq = stopSeq;
      this.lastStop = body;
      this.mirrorServer?.broadcastEvent('stopped', body);
    }
    this.sendDapEvent('stopped', body, this.currentSessionId, stopSeq);
  }

  /** A source-less event for an id no answer has named yet, while an answer is still due. */
  private holdsBreakpointEvent(body: DebugProtocol.BreakpointEvent['body']): boolean {
    const bp = body?.breakpoint;
    return (
      this.setBreakpointsInFlight > 0 &&
      bp !== undefined &&
      !bp.source &&
      typeof bp.id === 'number' &&
      !this.breakpointFiles.has(bp.id)
    );
  }

  /**
   * Forward the held `breakpoint` events an answer has since named, with their source; keep
   * holding the rest while another answer is still due, and let them all go as they came once
   * none is.
   */
  private releaseHeldBreakpointEvents(): void {
    for (const body of this.heldBreakpointEvents.splice(0)) {
      const enriched = this.withBreakpointSource(body);
      if (enriched === body && this.setBreakpointsInFlight > 0) {
        this.heldBreakpointEvents.push(body);
        continue;
      }
      this.logger!.debug('[Worker] DAP event: breakpoint (released)', enriched);
      this.afterPendingStops(() => this.sendDapEvent('breakpoint', enriched));
    }
  }

  /**
   * The line to arm a `stopOnEntry` launch's entry breakpoint on, for policies that have no
   * usable native entry stop (issue #790); undefined when nothing is to be armed: stopOnEntry
   * off, debugger off, no such policy hook, the program unreadable, or no entry line in it.
   */
  private async resolveEntryBreakpointLine(initPayload: ProxyInitPayload): Promise<number | undefined> {
    const findLine = this.adapterPolicy.entryBreakpointLine;
    // An attach has no program start to stop at (its `scriptPath` is the attach placeholder).
    if (!initPayload.stopOnEntry || initPayload.debuggerOff || this.isAttachMode || !findLine || !initPayload.scriptPath) {
      return undefined;
    }
    // Not armed means no entry stop will come: the caller is told, as for every other arming
    // failure, instead of waiting for a stop that never arrives.
    const unarmed = (why: string): undefined => {
      const note = `stopOnEntry: no entry breakpoint armed — ${why}. The program runs without an entry stop; set a breakpoint on main's first statement instead.`;
      this.logger!.warn(`[Worker] ${note}`);
      this.sendAdapterNotice(note);
      return undefined;
    };
    let source: string;
    try {
      source = await this.dependencies.fileSystem.readFile(initPayload.scriptPath, 'utf8');
    } catch (err) {
      return unarmed(`cannot read ${initPayload.scriptPath} (${err instanceof Error ? err.message : String(err)})`);
    }
    const line = findLine.call(this.adapterPolicy, source);
    if (line === undefined) {
      return unarmed(`no \`main(\` declaration found in ${initPayload.scriptPath} (is main declared in another file?)`);
    }
    return line;
  }

  /** The configuration phase proper: breakpoints, exception filters, configurationDone, configured. */
  private async runConfigurationPhase(
    initPayload: ProxyInitPayload,
    dapClient: IDapClient,
    connectionManager: DapConnectionManager
  ): Promise<void> {
    // Which request the phase is on: says whether configurationDone was
    // reached, and names a notice when the error carries no command of its
    // own (issue #746).
    let stage = 'setBreakpoints';
    // The per-file setBreakpoints answers so far: a refusal part-way echoes
    // these as they came and stamps only the breakpoints not yet answered.
    const syncResults: BreakpointSyncResult[] = [];
    try {
      type InitialBreakpointEntry = BreakpointFields & { id?: string; file: string };
      const groupedBreakpoints = new Map<string, { filePath: string; entries: InitialBreakpointEntry[] }>();
      // The entry breakpoint a stopOnEntry launch arms for a policy without a usable native
      // entry stop (issue #790): sent with the program file's breakpoints, never echoed to the
      // session's list, its first hit relabelled 'entry' by the stopped handler.
      const entryEntries = new WeakSet<InitialBreakpointEntry>();
      this.entryBreakpointAdapterId = undefined;
      this.entryBreakpoint = undefined;
      this.entryHitPending = false;

      if (initPayload.initialBreakpoints?.length) {
        this.logger!.info('[Worker] Initial breakpoints payload:', initPayload.initialBreakpoints);
        for (const breakpoint of initPayload.initialBreakpoints) {
          // Group by uniform file identity while keeping the first spelling's
          // wire path (`dapSourcePath`) for the adapter (issues #1147, #1593).
          const filePath = dapSourcePath(breakpoint.file);
          const fileKey = breakpointFileKey(breakpoint.file);
          let group = groupedBreakpoints.get(fileKey);
          if (!group) {
            group = { filePath, entries: [] };
            groupedBreakpoints.set(fileKey, group);
          }
          // Full per-breakpoint fields — the connection manager maps them via
          // the shared toSourceBreakpoint, so nothing is dropped here (#235).
          // id/file ride along only for the breakpoints_synced echo below;
          // toSourceBreakpoint whitelists what reaches the adapter (#439).
          group.entries.push({
            id: breakpoint.id,
            file: breakpoint.file,
            line: breakpoint.line,
            condition: breakpoint.condition,
            logMessage: breakpoint.logMessage,
            suspendPolicy: breakpoint.suspendPolicy
          });
        }
      }

      const entryLine = await this.resolveEntryBreakpointLine(initPayload);
      if (entryLine !== undefined) {
        // Keyed as the user's own breakpoints on the program are, so the two share one set.
        const programPath = dapSourcePath(initPayload.scriptPath);
        const programKey = breakpointFileKey(initPayload.scriptPath);
        const entry: InitialBreakpointEntry = { file: initPayload.scriptPath, line: entryLine };
        entryEntries.add(entry);
        this.entryBreakpoint = { file: programPath, line: entryLine };
        this.entryHitPending = true;
        let group = groupedBreakpoints.get(programKey);
        if (!group) {
          group = { filePath: programPath, entries: [] };
          groupedBreakpoints.set(programKey, group);
        }
        group.entries.push(entry);
        this.logger!.info(`[Worker] stopOnEntry: arming an entry breakpoint at ${initPayload.scriptPath}:${entryLine} (policy ${this.adapterPolicy.name})`);
      }

      // Set initial breakpoints if provided
      if (groupedBreakpoints.size > 0) {
        for (const { filePath, entries: breakpoints } of groupedBreakpoints.values()) {
          const { toSend, heldBack } = partitionUniqueLineBatch(breakpoints, this.adapterPolicy);
          const response = await connectionManager.setBreakpoints(
            dapClient,
            filePath,
            toSend,
            this.adapterPolicy
          );
          // DAP guarantees the response breakpoints array is positional per
          // request; zip within each group so the echoed id stays attached.
          const resultBps = response?.body?.breakpoints ?? [];
          this.rememberBreakpointFiles(filePath, resultBps);
          toSend.forEach((bp, i) => {
            if (entryEntries.has(bp)) {
              if (typeof resultBps[i]?.id === 'number') {
                this.entryBreakpointAdapterId = resultBps[i].id;
              } else {
                this.logger!.warn('[Worker] stopOnEntry: the adapter returned no id for the entry breakpoint; its hit will be reported as a plain breakpoint');
              }
              return;
            }
            syncResults.push({
              ...(bp.id !== undefined ? { id: bp.id } : {}),
              file: bp.file,
              line: bp.line,
              verified: resultBps[i]?.verified === true,
              ...(typeof resultBps[i]?.id === 'number' ? { adapterId: resultBps[i].id } : {}),
              ...(typeof resultBps[i]?.line === 'number' ? { boundLine: resultBps[i].line } : {}),
              ...(resultBps[i]?.message !== undefined ? { message: resultBps[i].message } : {}),
              ...(uncheckedNoteOf(resultBps[i]) !== undefined ? { uncheckedNote: uncheckedNoteOf(resultBps[i]) } : {})
            });
          });
          for (const conflict of heldBack) {
            if (entryEntries.has(conflict.entry)) {
              continue;
            }
            syncResults.push({
              ...(conflict.entry.id !== undefined ? { id: conflict.entry.id } : {}),
              file: conflict.entry.file,
              line: conflict.line,
              verified: false,
              message: ErrorMessages.heldBackDuplicateBreakpointOnLine(
                conflict.entry.file,
                conflict.line,
                conflict.existing.id
              )
            });
          }
        }
        // Forward the results to the parent (issue #439): for a launch that
        // never pauses, the post-launch re-sync is gated off (STOPPED), so
        // this status is the only path that stamps verified/adapterId in the
        // store. A status failure must never abort the launch;
        // setBreakpoints failures keep their existing abort semantics via
        // the outer catch.
        this.sendStatusSafely('breakpoints_synced', { breakpoints: syncResults });
      }

      // Initial function breakpoints (issue #271 phase 3). Like exception
      // breakpoints below, a failure must not abort the launch — an adapter
      // without support rejects the request, and that answer is echoed to
      // the parent, which reports it.
      stage = 'setFunctionBreakpoints';
      await this.sendInitialFunctionBreakpoints();

      // Arm exception breakpoints when requested (issue #220). A failure must
      // not abort the launch — the outer catch tears the session down — so
      // errors are swallowed with a warning.
      stage = 'setExceptionBreakpoints';
      const exceptionMode = initPayload.breakOnExceptions;
      if (exceptionMode && exceptionMode !== 'none') {
        // Launch-aware (issue #985): the policy may read the transformed
        // launch config — a pytest module launch arms userUnhandled too.
        const exceptionFilters = resolveExceptionFilters(this.adapterPolicy, exceptionMode, initPayload.launchConfig);
        if (exceptionFilters.length > 0) {
          try {
            await connectionManager.setExceptionBreakpoints(dapClient, exceptionFilters);
          } catch (err) {
            this.logger!.warn(
              `[Worker] setExceptionBreakpoints failed (continuing without exception breakpoints): ${
                err instanceof Error ? err.message : String(err)
              }`
            );
            this.noticeRefusalUnderNoDebug('setExceptionBreakpoints', err);
          }
        } else {
          this.logger!.warn(
            `[Worker] breakOnExceptions '${exceptionMode}' is not supported by adapter policy '${this.adapterPolicy.name}'; skipping setExceptionBreakpoints`
          );
        }
      }

      // Send configuration done
      stage = 'configurationDone';
      await connectionManager.sendConfigurationDone(dapClient);

      // Update state and notify parent
      this.markConfiguredAndLaunched();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (this.isNoDebugRefusal(error)) {
        // Under an honoured noDebug a configuration request the adapter
        // *answered* with an error is the adapter declining to debug
        // (CodeLLDB: "Not supported in noDebug mode"), not a broken session
        // (issue #746) — a transport failure, a timeout or a shutdown is
        // still one, and takes the path below. The adapter's answer goes to
        // the caller as an adapter notice (launch warning + get_output); the
        // phase the adapter opened is still closed — CodeLLDB withholds the
        // launch response until configurationDone — and the launch carries
        // on with the debugger off. Unless the session is already on its
        // way out: then nothing is sent to a client being torn down. (A
        // session already CONNECTED — the launch response came first and a
        // stale-pin phase opened late — still gets the phase closed and the
        // answer forwarded.)
        if (this.state === ProxyState.SHUTTING_DOWN || this.state === ProxyState.TERMINATED || !this.dapClient) {
          this.logger!.warn(`[Worker] ${stage} refused under noDebug while the session is ${this.state}; leaving it be: ${message}`);
          return;
        }
        this.noticeRefusalUnderNoDebug(error.command || stage, error);
        if (stage === 'setBreakpoints') {
          // The refusal is the adapter's answer for the pre-launch
          // breakpoints it did not answer otherwise: echo the groups it did
          // answer as they came, stamp the rest, so the parent's store (and
          // list_breakpoints) carries it — this status is the only path that
          // stamps the store for a launch that never pauses (#439).
          const answered = new Set(syncResults.map((r) => `${r.file}\u0000${r.line}\u0000${r.id ?? ''}`));
          const stamped = (initPayload.initialBreakpoints ?? [])
            .filter((bp) => !answered.has(`${bp.file}\u0000${bp.line}\u0000${bp.id ?? ''}`))
            .map((bp) => ({
              ...(bp.id !== undefined ? { id: bp.id } : {}),
              file: bp.file,
              line: bp.line,
              verified: false,
              message,
              refused: true
            }));
          this.sendStatusSafely('breakpoints_synced', { breakpoints: [...syncResults, ...stamped] });
        }
        if (stage !== 'configurationDone') {
          try {
            await connectionManager.sendConfigurationDone(dapClient);
          } catch (err) {
            if (!this.isNoDebugRefusal(err)) {
              // Not the adapter declining — the socket dropped, a timeout:
              // the broken session it is, like any other transport failure.
              await this.failConfigurationPhase(err);
              return;
            }
            this.noticeRefusalUnderNoDebug('configurationDone', err);
          }
        }
        this.markConfiguredAndLaunched();
        return;
      }
      await this.failConfigurationPhase(error);
    }
  }

  /** The configuration phase failed for real: tell the parent, tear down. */
  private async failConfigurationPhase(error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    this.logger!.error('[Worker] Error in initialized handler:', error);
    // The adapter's own words first; its policy may say what they mean
    // (netcoredbg's bare HRESULTs, issue #959). The payload's scriptPath is
    // the launch's effective program: ProxyLauncher writes the transformed
    // launch config's `program` there, not the session's source file.
    const explanation =
      error instanceof DapResponseError
        ? this.adapterPolicy.explainRequestFailure?.(error.command, message, {
            program: this.currentInitPayload?.scriptPath
          })
        : undefined;
    // A direct connection that dropped under this phase has reported
    // already, by endpoint (reportDirectConnectDrop).
    if (this.initFailureReported === null) {
      this.sendError(`Error in DAP sequence: ${message}${explanation ? `. ${explanation}` : ''}`);
    }
    await this.shutdown();
  }

  /**
   * A request the adapter answered with an error under an honoured noDebug
   * (issue #746): the adapter declining to debug, not a broken session. A
   * transport failure, a timeout or a shutdown rejects with a plain Error
   * and is never this.
   */
  private isNoDebugRefusal(err: unknown): err is DapResponseError {
    return this.debuggerOff && err instanceof DapResponseError;
  }

  /**
   * Forward such a refusal as an adapter notice (launch warning +
   * get_output), named by the request the adapter declined; anything else
   * is not the adapter's answer and is left to the caller's own handling.
   */
  private noticeRefusalUnderNoDebug(request: string, err: unknown): void {
    if (this.isNoDebugRefusal(err)) {
      const note = `${err.command || request} refused under noDebug: ${err.message}`;
      this.logger!.warn(`[Worker] ${note} (continuing)`);
      this.sendAdapterNotice(note);
    }
  }

  /**
   * Under an honoured noDebug the launch is complete when the launch request
   * is answered: an adapter that is not debugging opens no configuration
   * phase (debugpy and Delve send no "initialized", correctly), so there is
   * nothing to wait for (issue #746). An adapter that opens one anyway
   * (CodeLLDB) may have closed it — and reported — before the launch
   * response it withholds until configurationDone; either order reports
   * once. A phase that arrived while the handshake was still deferring it
   * is run now: the adapter's own answers are the ground truth, and a pin
   * that is stale for this adapter build self-corrects.
   */
  private async completeDebuggerOffLaunch(): Promise<void> {
    this.deferInitializedHandling = false;
    if (this.initializedEventPending && this.terminalSignalArrived) {
      // The program is already over: a phase against it is pointless and
      // could hang its exit. Dropped; the terminal slot reports configured.
      this.initializedEventPending = false;
      this.logger!.info('[Worker] noDebug is honoured by this adapter; a configuration phase arrived during the launch request but the program has ended — not opening it (issue #746)');
    } else if (this.initializedEventPending) {
      // The phase arrived while the handshake was deferring it: run it
      // first, as debug mode would — it reports configured itself when it
      // closes (and on the tolerant catch), so the parent hears configured
      // after the phase, not before it. Consumed here: a later completion
      // finds the phase in flight (below) or done, not pending again.
      this.initializedEventPending = false;
      this.logger!.info('[Worker] noDebug is honoured by this adapter, but "initialized" arrived during the launch request: running the configuration phase it opened first (issue #746)');
      await this.handleInitializedEvent();
    } else if (this.initializedPhase) {
      // Plain launch mode handles `initialized` as it arrives, so the phase
      // may be mid-flight when the launch response lands (CodeLLDB answers
      // launch before its configurationDone response): same rule.
      this.logger!.info('[Worker] noDebug is honoured by this adapter, but a configuration phase is in flight: letting it close first (issue #746)');
      await this.initializedPhase;
    }
    if (this.state === ProxyState.INITIALIZING) {
      this.logger!.info('[Worker] noDebug is honoured by this adapter: launch complete on the launch response, no configuration phase to wait for (issue #746)');
      this.markConfiguredAndLaunched();
    }
  }

  /**
   * The one transition to CONNECTED plus the readiness status the parent's
   * launch waits on. Reported once per launch: under an honoured noDebug the
   * launch response and the end of a configuration phase both reach here,
   * and only from INITIALIZING — a session already connected has reported,
   * and one shutting down (the adapter went away mid-phase) must not be
   * resurrected by a late catch.
   */
  private markConfiguredAndLaunched(): void {
    if (this.state !== ProxyState.INITIALIZING) {
      return;
    }
    this.state = ProxyState.CONNECTED;
    this.reportConfiguredAndLaunched();
  }

  /**
   * Send the pre-launch function breakpoints (issue #271 phase 3). A failure
   * must not abort the launch. An adapter that rejects the request has its
   * answer echoed to the parent, which stamps it on the records and quotes
   * it in the launch result: the parent's own re-send is made only to a
   * launch that pauses (issue #856), so it cannot be what surfaces this. For
   * cdp-delivery policies (js-debug, issue #295) the request never reaches
   * the adapter: MinimalDapClient routes it to the CDP bridge.
   */
  private async sendInitialFunctionBreakpoints(): Promise<void> {
    if (!this.currentInitPayload?.initialFunctionBreakpoints?.length || !this.dapClient) {
      return;
    }
    try {
      const response = await this.dapClient.sendRequest<DebugProtocol.SetFunctionBreakpointsResponse>(
        'setFunctionBreakpoints',
        {
          breakpoints: this.currentInitPayload.initialFunctionBreakpoints.map((bp) => ({
            name: bp.name,
            ...(bp.condition !== undefined ? { condition: bp.condition } : {})
          }))
        }
      );
      // Forward the adapter-assigned ids to the parent (issue #302): the
      // parent's store otherwise learns them only from the post-launch
      // re-sync, which loses the race against a stop that hits a function
      // breakpoint immediately at launch (e.g. a breakpoint on main).
      const results = response.body?.breakpoints ?? [];
      this.sendStatus('function_breakpoints_synced', {
        functionBreakpoints: this.currentInitPayload.initialFunctionBreakpoints.map((bp, i) => ({
          name: bp.name,
          verified: results[i]?.verified === true,
          ...(typeof results[i]?.id === 'number' ? { id: results[i].id } : {}),
          ...(typeof results[i]?.line === 'number' ? { line: results[i].line } : {}),
          ...(results[i]?.source?.path ? { source: results[i].source.path } : {}),
          // The adapter's own words about the entry (issue #754), as the
          // line-breakpoint echo carries them.
          ...(results[i]?.message !== undefined ? { message: results[i].message } : {}),
          ...(uncheckedNoteOf(results[i]) !== undefined ? { uncheckedNote: uncheckedNoteOf(results[i]) } : {})
        }))
      });
    } catch (err) {
      this.logger?.warn(
        `[Worker] setFunctionBreakpoints failed (continuing without function breakpoints): ${
          err instanceof Error ? err.message : String(err)
        }`
      );
      this.noticeRefusalUnderNoDebug('setFunctionBreakpoints', err);
      if (err instanceof DapResponseError) {
        // The adapter answered the request with an error — under noDebug
        // (issue #750), or because it will not take function breakpoints.
        // That is its answer for every one of them: echo it so the store
        // carries it, as the line breakpoints get. A transport failure or a
        // timeout is nobody's answer and is not echoed.
        this.sendStatusSafely('function_breakpoints_synced', {
          functionBreakpoints: this.currentInitPayload.initialFunctionBreakpoints.map((bp) => ({
            name: bp.name,
            verified: false,
            message: err.message,
            refused: true
          }))
        });
      }
    }
  }

  /**
   * The session tree's pseudo-commands (issue #1081). Each is answered on its
   * own envelope's session id: the reporting session's for a release, the
   * child's for an adopt or a close.
   */
  private async handleChildCommand(payload: DapCommandPayload): Promise<void> {
    if (!this.childConnections) {
      this.sendDapResponse(
        payload.requestId, false, undefined,
        `${payload.dapCommand}: this adapter reports no child processes`,
        payload.sessionId
      );
      return;
    }
    switch (payload.dapCommand) {
      case CHILD_RELEASE_COMMAND: {
        const args = (payload.dapArgs ?? {}) as ChildReleaseArgs;
        const outcome = await this.childConnections.releaseWithConfirmation(
          args.reportId,
          args.reason ?? 'released by the server'
        );
        this.sendDapResponse(payload.requestId, true, { body: outcome }, undefined, payload.sessionId);
        return;
      }
      case CHILD_ADOPT_COMMAND: {
        const args = (payload.dapArgs ?? {}) as ChildAdoptArgs;
        let ending: DecodeEvidence | undefined;
        try {
          const result = await this.childConnections.adopt(payload.sessionId, args, evidence => { ending = evidence; });
          this.sendDapResponse(payload.requestId, true, { body: result }, undefined, payload.sessionId);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.sendDapResponse(payload.requestId, false, undefined, message, payload.sessionId, undefined, ending);
        }
        return;
      }
      case CHILD_CLOSE_COMMAND: {
        const args = (payload.dapArgs ?? {}) as ChildCloseArgs;
        const body = await this.childConnections.close(payload.sessionId, {
          terminateDebuggee: args.terminateDebuggee !== false, reap: args.reap === true
        });
        this.sendDapResponse(payload.requestId, true, { body }, undefined, payload.sessionId);
        return;
      }
      default:
        this.sendDapResponse(
          payload.requestId, false, undefined,
          `${payload.dapCommand} is not supported by this worker`,
          payload.sessionId
        );
    }
  }

  /** A child session's DAP request, answered on the child's envelope (issue #1081). */
  private async forwardToChild(childClient: IDapClient, payload: WorkerCommand): Promise<void> {
    const expiry = payload.expiry = this.requestTracker.track(
      payload.requestId, payload.dapCommand, payload.timeoutMs, payload.sentAtMs,
      (id, command, ms) => this.handleRequestTimeout(id, command, ms, payload.sessionId)
    );
    if (expiry.expired()) return;
    try {
      childClient.assertTransportOpen?.();
      // Function breakpoints of an adapter that has no request for them are
      // answered here: sent, they would never be answered (issue #1219).
      const unarmed = this.childConnections?.unarmedFunctionBreakpoints(payload.sessionId, payload.dapCommand, payload.dapArgs);
      if (unarmed) {
        this.sendDapResponse(payload.requestId, true, unarmed, undefined, payload.sessionId);
        return;
      }
      // A step of a child that steps through skipped code is its proxy
      // stepper's (issue #1130); any other request may end a step in flight.
      const onWrite = this.writeObserver(payload, true);
      const stepped = this.childConnections?.stepRequest(payload.sessionId, payload.dapCommand, payload.dapArgs, onWrite);
      if (!stepped) {
        await this.childConnections?.beforeRequest(payload.sessionId, payload.dapCommand, payload.dapArgs);
        if (expiry.expired()) return;
      }
      const response = stepped
        ? await stepped
        : await childClient.sendRequest(payload.dapCommand, payload.dapArgs, payload.timeoutMs, onWrite, expiry, ...this.uncheckedHook(payload));
      if (expiry.expired()) return;
      this.sendDapResponse(payload.requestId, true, response, undefined, payload.sessionId);
    } catch (error) {
      if (expiry.expired()) return;
      const message = error instanceof Error ? error.message : String(error);
      this.logger?.warn(`[Worker] Child session ${payload.sessionId} request ${payload.dapCommand} failed: ${message}`);
      this.sendDapResponse(
        payload.requestId, false,
        error instanceof DapResponseError ? error.response : undefined,
        message,
        payload.sessionId,
        DapRequestFailure.workerKind(error)
      );
    }
  }

  /**
   * Ask for the worker's shutdown unless child connections are still live
   * (issue #1081): the adapter serves them on the same port, so the root's
   * end waits for the last of them; the explicit terminate command does not.
   */
  private shutdownUnlessChildrenLive(): void {
    const live = this.childConnections?.liveCount() ?? 0;
    if (live > 0 && this.childConnections) {
      if (!this.rootEndedWhileChildrenLive) {
        this.rootEndedWhileChildrenLive = true;
        this.logger?.info(`[Worker] Root session ended with ${live} child connection(s) live; deferring shutdown until they end`);
        this.childConnections.once('empty', () => {
          this.logger?.info('[Worker] Last child connection ended; running the deferred shutdown');
          void this.shutdown();
        });
      }
      return;
    }
    void this.shutdown();
  }

  private trackRequest(payload: WorkerCommand): RequestExpiry {
    return payload.expiry ??= this.requestTracker.track(
      payload.requestId, payload.dapCommand, payload.timeoutMs, payload.sentAtMs
    );
  }

  /**
   * Handle DAP commands from the parent process
   */
  private async handleDapCommand(payload: WorkerCommand): Promise<void> {
    // Mirror pseudo-commands (issue #217) are intercepted before the
    // connectivity bail and the policy queue decision: they must never be
    // queued to the adapter, and their errors should be mirror-specific.
    if (payload.dapCommand === MIRROR_EXPOSE_COMMAND || payload.dapCommand === MIRROR_UNEXPOSE_COMMAND) {
      await this.handleMirrorCommand(payload);
      return;
    }

    // The session tree's pseudo-commands (issue #1081): the parent process's
    // answer to a child report, and the close of a child's connection. Like
    // the mirror's, they never reach the adapter and never queue.
    if (
      payload.dapCommand === CHILD_ADOPT_COMMAND ||
      payload.dapCommand === CHILD_RELEASE_COMMAND ||
      payload.dapCommand === CHILD_CLOSE_COMMAND
    ) {
      await this.handleChildCommand(payload);
      return;
    }

    // A command on a child session's envelope goes to that child's own
    // connection (issue #1081): no queueing, no entry-breakpoint bookkeeping,
    // none of the root's launch-phase state.
    const childClient = this.childConnections?.clientOf(payload.sessionId);
    if (childClient) {
      await this.forwardToChild(childClient, payload);
      return;
    }
    // A child may close between the server sending its request and this
    // worker receiving it. Never execute that stale request on the root.
    if (payload.sessionId !== this.currentSessionId) {
      this.sendDapResponse(
        payload.requestId, false, undefined,
        `No child connection for session ${payload.sessionId}`,
        payload.sessionId
      );
      return;
    }

    const expiry = this.trackRequest(payload);
    if (expiry.expired()) return;
    // Check if we're connected
    if (!this.dapClient) {
      if (this.state === ProxyState.INITIALIZING) {
        if (this.preConnectQueue.length >= MAX_QUEUED_COMMANDS) {
          // A wedged adapter never drains this queue; reject instead of
          // growing without bound (issue #405). Every queued command holds a
          // live requestId, so the overflow must answer, not silently drop.
          this.sendDapResponse(
            payload.requestId, false, undefined,
            `pre-connect queue overflow (${MAX_QUEUED_COMMANDS} commands queued; adapter never became ready)`
          );
          return;
        }
        this.preConnectQueue.push(payload);
        this.logger?.info(`[Worker] Queued pre-connect DAP command: ${payload.dapCommand}`);
        return;
      }

      this.sendDapResponse(payload.requestId, false, undefined, 'DAP client not connected');
      return;
    }

    try {
      // CDP-delivered function breakpoints (issue #295): module-scoped names
      // only resolve at a pause, so when function breakpoints were queued
      // pre-launch, make js-debug itself stop on entry. The SessionManager
      // still holds the user's stopOnEntry=false and auto-continues the entry
      // stop — after the bridge's held-event binding completes — so the forced
      // stop is invisible. The same stop is where the bridge installs the
      // logpoint delivery binding before the program runs (issue #850), so a
      // pre-launch logpoint forces it too. Mutated here, before the queue
      // decision, so both the direct send and drainCommandQueue paths carry it.
      if (payload.dapCommand === 'launch' && this.adapterPolicy.functionBreakpointsVia === 'cdp') {
        const pendingFunctionBreakpoints = (this.currentInitPayload?.initialFunctionBreakpoints?.length ?? 0) > 0;
        const pendingLogpoints = (this.currentInitPayload?.initialBreakpoints ?? []).some((bp) => bp.logMessage !== undefined);
        const launchArgs = (payload.dapArgs ?? {}) as Record<string, unknown>;
        // Under an honoured noDebug the debugger is off (issue #710): no entry
        // stop can come, and the function breakpoints will not bind either —
        // the session layer has already told the caller so. The launcher's
        // stamped decision, not a second reading of these args (#746).
        if ((pendingFunctionBreakpoints || pendingLogpoints) && launchArgs.stopOnEntry !== true && !this.debuggerOff) {
          payload.dapArgs = { ...launchArgs, stopOnEntry: true };
          const why = pendingFunctionBreakpoints
            ? 'pending CDP function breakpoints, issue #295'
            : 'pre-launch logpoints need the CDP delivery binding, issue #850';
          this.logger?.info(`[Worker] Forcing stopOnEntry=true in the js-debug launch config (${why})`);
        }
      }

      // Check if command should be queued based on policy
      const handling = this.adapterPolicy.shouldQueueCommand(payload.dapCommand, this.adapterState);
      this.logger?.info(
        `[Worker] Queue decision for '${payload.dapCommand}': shouldQueue=${handling.shouldQueue} shouldDefer=${handling.shouldDefer} queueLength=${this.commandQueue.length}`
      );
      
      if (handling.shouldQueue) {
        if (this.commandQueue.length >= MAX_QUEUED_COMMANDS) {
          // Same shape as the pre-connect overflow: reject with an error on
          // the live requestId rather than queueing forever (issue #405).
          this.sendDapResponse(
            payload.requestId, false, undefined,
            `command queue overflow (${MAX_QUEUED_COMMANDS} commands queued; adapter is not draining)`
          );
          return;
        }
        this.logger!.info(`[Worker] ${handling.reason || 'Queuing command'}`);

        // Check if we need to inject configurationDone
        const initBehavior = this.adapterPolicy.getInitializationBehavior();
        if (handling.shouldDefer && initBehavior.deferConfigDone) {
          const hasQueuedConfigDone = this.commandQueue.some(p => p.dapCommand === 'configurationDone');
          if (!hasQueuedConfigDone) {
            // Inject a silent configurationDone
            const silentCommand: SilentDapCommandPayload = { 
              requestId: `__silent_configDone_${Date.now()}`, 
              dapCommand: 'configurationDone', 
              dapArgs: {},
              sessionId: payload.sessionId,
              cmd: 'dap',
              // Mark as silent so we don't send response
              __silent: true
            };
            this.commandQueue.push(silentCommand);
          }
        }
        
        this.commandQueue.push(payload);
        this.logger?.info(
          `[Worker] Command queued. queueLength=${this.commandQueue.length} (command='${payload.dapCommand}')`
        );
        await this.drainCommandQueue();
        return;
      }

      if (payload.dapCommand === 'restart') this.rearmEntryStopForRestart();

      // Log setBreakpoints for debugging
      if (payload.dapCommand === 'setBreakpoints') {
        this.logger!.info(`[Worker] Sending 'setBreakpoints' command. Args:`, payload.dapArgs);
      }

      // Add runtimeExecutable from executablePath if needed
      let dapArgs = payload.dapArgs;
      const initBehavior = this.adapterPolicy.getInitializationBehavior();
      if (initBehavior.addRuntimeExecutable && payload.dapCommand === 'launch' && this.currentInitPayload?.executablePath) {
        const launchArgs = dapArgs as Record<string, unknown>;
        if (!launchArgs.runtimeExecutable) {
          launchArgs.runtimeExecutable = this.currentInitPayload.executablePath;
          this.logger!.info(`[Worker] Added runtimeExecutable to launch args: ${launchArgs.runtimeExecutable}`);
          dapArgs = launchArgs;
        }
      }

      // Send request
      this.logger?.info(`[Worker] Sending '${payload.dapCommand}' to adapter`);
      const answersBreakpointIds = payload.dapCommand === 'setBreakpoints';
      // The armed entry breakpoint rides along with every re-send for its file until it hits
      // (a set is replace-all per file, and the session's list never holds it), hidden from the
      // answer; the Dart adapters answer it with a new id each time (issue #790).
      const entryIndex = answersBreakpointIds ? this.appendEntryBreakpoint(dapArgs) : undefined;
      if (answersBreakpointIds) {
        this.setBreakpointsInFlight++;
      }
      let response: DebugProtocol.Response;
      try {
        response = await this.dispatchTrackedRequest(this.dapClient, payload, dapArgs);
      } finally {
        if (answersBreakpointIds) {
          this.setBreakpointsInFlight--;
          if (expiry.expired()) this.releaseHeldBreakpointEvents();
        }
      }

      if (expiry.expired()) return;
      if (answersBreakpointIds) {
        const sourcePath = (dapArgs as { source?: { path?: string } } | undefined)?.source?.path;
        let answered = (response as { body?: { breakpoints?: DebugProtocol.Breakpoint[] } }).body?.breakpoints;
        if (entryIndex !== undefined && Array.isArray(answered)) {
          const entryAnswer = answered[entryIndex];
          if (typeof entryAnswer?.id === 'number') {
            this.entryBreakpointAdapterId = entryAnswer.id;
            this.logger!.info(`[Worker] stopOnEntry: the entry breakpoint rode along with the re-send; its id is now ${entryAnswer.id}`);
          }
          answered = answered.filter((_, i) => i !== entryIndex);
          response = { ...response, body: { ...(response.body as Record<string, unknown>), breakpoints: answered } };
        }
        if (typeof sourcePath === 'string' && Array.isArray(answered)) {
          this.rememberBreakpointFiles(sourcePath, answered);
        }
        // The events this answer named go out first, so the session store
        // verifies by event before it reads the answer (issue #790).
        this.releaseHeldBreakpointEvents();
      }


      // Update adapter state if needed
      if (this.adapterPolicy.updateStateOnCommand) {
        this.adapterPolicy.updateStateOnCommand(payload.dapCommand, dapArgs, this.adapterState);
      }

      // Mark initialize response received if needed
      if (this.adapterPolicy.updateStateOnResponse) {
        this.adapterPolicy.updateStateOnResponse(payload.dapCommand, response, this.adapterState);
      } else if (initBehavior.trackInitializeResponse && payload.dapCommand === 'initialize') {
        // Fallback for policies that rely on worker-managed initialize tracking.
        (this.adapterState as AdapterSpecificState & { initializeResponded?: boolean }).initializeResponded = true;
      }

      // Command-queueing policies (js-debug) initialize through this path
      // instead of initializeSession, so capture capabilities here (#243).
      // If a queueing policy ever queued 'initialize', drainCommandQueue would
      // bypass this sniff — no policy does today.
      if (payload.dapCommand === 'initialize') {
        const body = (response as DebugProtocol.Response | undefined)?.body as
          | DebugProtocol.Capabilities
          | undefined;
        if (body) {
          this.captureAdapterCapabilities(body);
        }
      }

      // Send response; a detach's outcome goes first, so the session has it
      // when its request settles (issue #1148).
      this.noteResumeCommand(payload.dapCommand, payload.dapArgs, response, this.writes.get(payload.requestId)?.seq, payload.originAllStopped);
      this.sendDapResponse(payload.requestId, true, response);

      // Ensure initial stop after launch if needed
      if (initBehavior.requiresInitialStop && (payload.dapCommand === 'launch' || payload.dapCommand === 'attach')) {
        await this.drainCommandQueue();
        this.startInitialStopIfNeeded(payload.dapCommand, payload.dapArgs);
      }
    } catch (error) {
      if (expiry.expired()) return;
      const message = error instanceof Error ? error.message : String(error);
      this.logger!.error(`[Worker] DAP command ${payload.dapCommand} failed:`, { error: message });
      // An answer that never came names no id: whatever was waiting for it
      // goes out as it came, ahead of the failure (issue #790).
      this.releaseHeldBreakpointEvents();
      this.sendDapResponse(payload.requestId, false, error instanceof DapResponseError ? error.response : undefined, message,
        this.currentSessionId, DapRequestFailure.workerKind(error));
    }
  }

  /**
   * Drain the command queue
   */
  private async drainCommandQueue(): Promise<void> {
    if (!this.dapClient || this.commandQueue.length === 0) return;
    
    this.logger!.info(`[Worker] Draining command queue. Count: ${this.commandQueue.length}`);
    
    // Process commands through policy if it has a processor
    let ordered = this.commandQueue;
    if (this.adapterPolicy.processQueuedCommands) {
      ordered = this.adapterPolicy.processQueuedCommands(this.commandQueue, this.adapterState);
    }
    
    // Clear queue after ordering
    this.commandQueue = [];
    
    let remaining = ordered.length;
    for (const payload of ordered) {
      remaining--;
      let expiry: RequestExpiry | undefined;
      try {
        const silent = ((payload as SilentDapCommandPayload).__silent === true);
        this.logger?.info(
          `[Worker] Processing queued command '${payload.dapCommand}' silent=${silent} queueRemaining=${remaining}`
        );
        if (silent) {
          await this.dapClient!.sendRequest(payload.dapCommand, payload.dapArgs);
          if (this.adapterPolicy.updateStateOnCommand) {
            this.adapterPolicy.updateStateOnCommand(payload.dapCommand, payload.dapArgs || {}, this.adapterState);
          }
          continue;
        }

        expiry = this.trackRequest(payload);
        if (expiry.expired()) continue;
        if (payload.dapCommand === 'restart') this.rearmEntryStopForRestart();
        const response = await this.dispatchTrackedRequest(this.dapClient!, payload, payload.dapArgs);
        if (expiry.expired()) continue;
        
        if (this.adapterPolicy.updateStateOnCommand) {
          this.adapterPolicy.updateStateOnCommand(payload.dapCommand, payload.dapArgs || {}, this.adapterState);
        }
        
        this.noteResumeCommand(payload.dapCommand, payload.dapArgs, response, this.writes.get(payload.requestId)?.seq, payload.originAllStopped);
        this.sendDapResponse(payload.requestId, true, response);

        const initBehavior = this.adapterPolicy.getInitializationBehavior();
        if (initBehavior.requiresInitialStop && (payload.dapCommand === 'launch' || payload.dapCommand === 'attach')) {
          this.startInitialStopIfNeeded(payload.dapCommand, payload.dapArgs, true);
        }
      } catch (error) {
        if (expiry?.expired()) continue;
        const message = error instanceof Error ? error.message : String(error);
        this.logger!.error(`[Worker] Queued DAP command ${payload.dapCommand} failed:`, { error: message });
        this.sendDapResponse(payload.requestId, false, error instanceof DapResponseError ? error.response : undefined, message,
          this.currentSessionId, DapRequestFailure.workerKind(error));
      }
    }
  }

  /**
   * Gate for the fire-and-forget entry-stop enforcement (issue #520).
   * Attach is excluded entirely: session-manager owns post-attach thread
   * verification and pause (attachToProcess + getAttachBehavior().pauseAfterAttach),
   * and a worker-side unconditional pause would fight stopOnEntry:false attach
   * semantics. Launch runs it only when an entry stop was actually requested.
   */
  private startInitialStopIfNeeded(dapCommand: string, dapArgs: unknown, viaQueue = false): void {
    if (dapCommand !== 'launch') {
      this.logger?.debug?.(
        `[Worker] ensureInitialStop skipped for ${dapCommand} (session manager owns the post-attach pause)`
      );
      return;
    }
    const wantsEntryStop =
      this.currentInitPayload?.stopOnEntry === true ||
      (dapArgs as { stopOnEntry?: boolean } | undefined)?.stopOnEntry === true;
    if (!wantsEntryStop) {
      this.logger?.debug?.('[Worker] ensureInitialStop skipped (stopOnEntry not requested)');
      return;
    }
    this.ensureInitialStop().catch((err) => {
      this.logger?.debug?.(
        `[Worker] ensureInitialStop${viaQueue ? ' (queued)' : ''} encountered error: ${err instanceof Error ? err.message : String(err)}`
      );
    });
  }

  /**
   * Ensure initial stop for JavaScript debugging
   */
  private async ensureInitialStop(timeoutMs: number = 12000): Promise<void> {
    const dapClient = this.dapClient;
    if (!dapClient) return;
    // The budget is a Deadline: each request is given what
    // remains of it and is abandoned PARENT_GRACE_MS after it if the adapter
    // never answers, each poll interval ends at it, and nothing is sent once
    // it has passed. The timer goes with the wait, early or late.
    const budget = deadline(timeoutMs, { label: 'ensureInitialStop' });
    try {
      do {
        try {
          const threadsResp = await budget.request((remainingMs) =>
            dapClient.sendRequest<DebugProtocol.ThreadsResponse>('threads', {}, remainingMs)
          );
          const first = threadsResp?.body?.threads?.[0]?.id;
          if (typeof first === 'number') {
            if (first > 0) {
              const pauseTid = first;
              try {
                await budget.request((remainingMs) => {
                  // Logged only when it goes out: a thread reported inside the
                  // grace gets no pause, and the warning below says so.
                  this.logger?.info(`[Worker] ensureInitialStop: pausing threadId=${pauseTid}`);
                  return dapClient.sendRequest('pause', { threadId: pauseTid }, remainingMs);
                });
              } catch (error) {
                if (error instanceof DeadlineExpired && error.why === 'budget') {
                  this.logger?.warn(
                    `[Worker] ensureInitialStop: thread ${pauseTid} was reported after the ${budget.budgetMs} ms budget; no pause was sent`
                  );
                }
                // other pause errors are ignored, as before
              }
              return;
            }
            // js-debug reports its sole thread as id 0 — a real thread, but DAP
            // pause with threadId 0 means "pause all" on some adapters, so it is
            // not a safe explicit pause target. Threads WERE discovered; say so
            // instead of polling to a false 'no threads' warning (issue #520).
            this.logger?.info(
              `[Worker] ensureInitialStop: threads reported (first id=${first}) — treating as discovered; skipping pause (id ${first} is not a safe pause target)`
            );
            return;
          }
        } catch {
          // ignore threads errors
        }
      } while ((await budget.sleep(100)) === 'slept');
    } finally {
      budget.dispose();
    }
    this.logger?.warn(`[Worker] ensureInitialStop: no threads discovered within timeout (${budget.budgetMs} ms)`);
  }

  /**
   * Drain pre-connect queue
   */
  private async drainPreConnectQueue(): Promise<void> {
    if (!this.dapClient || !this.preConnectQueue.length) return;
    this.logger!.info('[Worker] Draining pre-connect DAP request queue. Count:', this.preConnectQueue.length);
    const queued = [...this.preConnectQueue];
    this.preConnectQueue = [];
    for (const payload of queued) {
      await this.handleDapCommand(payload);
    }
  }

  /**
   * Handle request timeout
   */
  private handleRequestTimeout(requestId: string, command: string, timeoutMs: number, sessionId = this.currentSessionId): void {
    this.logger!.error(`[Worker] DAP request '${command}' (id: ${requestId}) timed out after ${timeoutMs}ms`);
    // Milliseconds under a second (issue #1037): the attach thread poll uses
    // sub-second timeouts, and a rounded "0s" reads as a misconfigured timeout.
    const duration = timeoutMs < 1000 ? `${timeoutMs}ms` : `${Math.round(timeoutMs / 1000)}s`;
    this.sendDapResponse(
      requestId,
      false,
      undefined,
      ErrorMessages.dapRequestTimedOut(command, duration),
      sessionId, 'tracker'
    );
  }

  /**
   * Handle terminate command
   */
  async handleTerminate(): Promise<void> {
    // Already fully terminated: return immediately — the runner's post-command
    // check sees TERMINATED and schedules the process exit.
    if (this.state === ProxyState.TERMINATED) {
      this.logger?.info('[Worker] Already shutting down or terminated.');
      return;
    }

    // Shutdown in flight (issue #502): natural termination runs shutdown() as
    // a floating promise off a DAP event, and the parent's terminate command
    // routinely lands inside that ≥1s window. Returning early here left
    // handleCommand finishing while state was still SHUTTING_DOWN, so the
    // runner's exit check never fired and the worker sat alive forever in
    // TERMINATED. Latch onto the in-flight shutdown instead, so this command
    // completes only once state is TERMINATED and the exit gets scheduled.
    if (this.state === ProxyState.SHUTTING_DOWN) {
      if (this.shutdownPromise) {
        this.logger?.info('[Worker] Terminate received during in-flight shutdown; awaiting completion.');
        await this.shutdownPromise;
        if (!this.terminatingAct) this.sendStatus('terminated', { expected: true });
      } else {
        // State poked without an in-flight shutdown (tests only).
        this.logger?.info('[Worker] Already shutting down or terminated.');
      }
      return;
    }

    // Use optional chaining since logger might be null if not initialized
    this.logger?.info('[Worker] Received terminate command.');

    if (!this.rootEnd.pending && this.isAttachMode && this.state === ProxyState.CONNECTED && this.connectionManager && this.dapClient) {
      await this.endRoot('close', false).catch(() => {});
    }

    await this.shutdown();
    if (!this.terminatingAct) this.sendStatus('terminated', { expected: true });
  }

  /**
   * Shutdown the worker. Re-entrant: a second caller gets the same in-flight
   * promise, so awaiting shutdown() always means "shutdown has completed"
   * (issue #502). The worker is single-shot — the promise is never cleared.
   */
  shutdown(): Promise<void> {
    if (this.shutdownPromise) {
      this.logger?.info('[Worker] Shutdown already in progress.');
      return this.shutdownPromise;
    }
    // State poked without a promise (only happens in tests): keep the old
    // early-return contract.
    if (this.state === ProxyState.SHUTTING_DOWN || this.state === ProxyState.TERMINATED) {
      this.logger?.info('[Worker] Shutdown already in progress.');
      return Promise.resolve();
    }

    this.shutdownPromise = this.performShutdown();
    return this.shutdownPromise;
  }

  private async performShutdown(): Promise<void> {
    this.state = ProxyState.SHUTTING_DOWN;
    this.logger?.info('[Worker] Initiating shutdown sequence...');

    // A child still held unanswered would stay parked once this worker is
    // gone (issue #1081): release every held report first, so each runs.
    if (this.rootEnd.pending) {
      const joined = this.joinRootEnd();
      await this.childConnections?.releaseAllHeld('worker shutdown');
      await this.closeMirror({ notifyClients: true });
      await joined;
    } else if (this.connectionManager && this.dapClient) {
      await this.endRoot('shutdown', !this.isAttachMode).catch(() => {});
    } else {
      await this.childConnections?.releaseAllHeld('worker shutdown');
      await this.closeMirror({ notifyClients: true });
    }

    if (this.dapClient) {
      this.dapClient.shutdown('worker shutdown');
    }
    // The forwarded disconnect also relies on its tracker until the join finishes.
    this.requestTracker.clear();
    this.dapClient = null;

    // Every child connection this worker opened is closed here, after the
    // root's disconnect and before the adapter is killed (issue #1081):
    // debugpy leaves a child's socket open after its `terminated`, and the
    // adapter lives while any client socket does. The children are not
    // terminated by this: a launch root's disconnect already ended the tree,
    // an attach root's children keep running.
    await this.childConnections?.closeAll('worker shutdown');

    // Give the adapter time to complete its post-disconnect cleanup before we
    // kill the adapter process. Attach mode: completes detach without
    // terminating the debuggee. Launch mode: gives e.g. JdiDapServer time to
    // destroyForcibly the launched debuggee JVM (otherwise it's orphaned).
    if (this.isAttachMode && this.processManager && this.adapterProcess) {
      this.logger?.info('[Worker] Attach mode: waiting 500ms for adapter to complete detach...');
      await new Promise(resolve => setTimeout(resolve, 500));
    } else if (!this.isAttachMode && this.processManager && this.adapterProcess) {
      this.logger?.info('[Worker] Launch mode: waiting 500ms for adapter to terminate debuggee...');
      await new Promise(resolve => setTimeout(resolve, 500));
    }

    // Terminate the adapter process and its descendants. Launch mode owns the
    // debuggee, which may be a grandchild of the adapter (e.g. rdbg -c). In
    // attach mode the debuggee is NOT a descendant of the adapter — so a
    // tree/group kill cannot take it down (the #156 invariant, preserved
    // structurally) — but the adapter's own helpers ARE descendants, and
    // sparing them leaked lldb-server with its ptrace claim on the target
    // after every attach teardown (issue #337). The DAP disconnect with
    // terminateDebuggee=false plus the grace wait above already ran, so the
    // adapter had its chance to detach cleanly.
    if (this.processManager && this.adapterProcess) {
      this.shutdownActs.push({ kind: 'tree-shutdown', outcome: 'requested' });
      await this.processManager.shutdown(this.adapterProcess, { killProcessTree: true });
    }
    this.adapterProcess = null;

    if (this.terminatingAct) this.sendStatusSafely('terminated', { expected: true, disconnect: this.terminatingAct, data: this.shutdownActs });
    this.state = ProxyState.TERMINATED;
    this.logger?.info('[Worker] Shutdown sequence completed.');
  }

  // ===== DAP mirror (issue #217) =====

  /**
   * Handle the mirrorExpose / mirrorUnexpose pseudo-commands. Expose is
   * idempotent (returns the stored endpoint, token unrotated) so agent
   * retries after a lost response cannot invalidate an IDE mid-attach.
   */
  private async handleMirrorCommand(payload: DapCommandPayload): Promise<void> {
    if (payload.dapCommand === MIRROR_UNEXPOSE_COMMAND) {
      const wasExposed = this.mirrorServer !== null;
      const closedClients = this.mirrorServer?.clientCount() ?? 0;
      await this.closeMirror({ notifyClients: true });
      this.sendDapResponse(payload.requestId, true, {
        type: 'response',
        seq: 0,
        request_seq: 0,
        command: payload.dapCommand,
        success: true,
        body: { closed: wasExposed, closedClients }
      });
      return;
    }

    // Expose requires a live adapter connection — a mirror of a session
    // that isn't debugging anything has nothing to forward to.
    if (this.state !== ProxyState.CONNECTED || !this.dapClient) {
      this.sendDapResponse(
        payload.requestId,
        false,
        undefined,
        `Mirror requires a connected debug session (state=${this.state})`
      );
      return;
    }

    if (this.mirrorEndpoint) {
      this.sendMirrorEndpointResponse(payload, this.mirrorEndpoint);
      return;
    }

    const factory = this.dependencies.mirrorServerFactory;
    if (!factory) {
      this.sendDapResponse(payload.requestId, false, undefined, 'Mirror server not configured in this environment');
      return;
    }

    const mirror = factory.create(
      {
        forwardRequest: async (command, args) => {
          // sendRequest throws synchronously on a destroyed socket; the
          // async wrapper converts that into a rejection for the mirror.
          const client = this.dapClient;
          if (!client) {
            throw new Error('DAP client not connected');
          }
          return client.sendRequest<DebugProtocol.Response>(command, args);
        },
        getCapabilities: () => this.adapterCapabilities ?? undefined,
        getLastStop: () => {
          // The parent may already have returned pending at step grace.
          // A root write awaiting classification cannot certify its origin.
          for (const write of this.writes.values()) {
            if (!write.child && this.replaySeq <= write.seq) return undefined;
          }
          return this.lastStop ?? undefined;
        }
      },
      { logger: this.logger! }
    );

    try {
      const endpoint = await mirror.start();
      this.mirrorServer = mirror;
      this.mirrorEndpoint = endpoint;
      this.dapClient.on('event', this.mirrorEventForwarder);
      this.sendMirrorEndpointResponse(payload, endpoint);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger?.error(`[Worker] Failed to start mirror endpoint: ${message}`);
      await mirror.stop().catch(() => undefined);
      this.sendDapResponse(payload.requestId, false, undefined, `Failed to start mirror endpoint: ${message}`);
    }
  }

  private sendMirrorEndpointResponse(payload: DapCommandPayload, endpoint: MirrorEndpoint): void {
    // Response-shaped so the parent's `response.body` extraction applies.
    this.sendDapResponse(payload.requestId, true, {
      type: 'response',
      seq: 0,
      request_seq: 0,
      command: payload.dapCommand,
      success: true,
      body: { host: endpoint.host, port: endpoint.port, token: endpoint.token }
    });
  }

  private async closeMirror(opts?: { notifyClients?: boolean }): Promise<void> {
    const mirror = this.mirrorServer;
    this.mirrorServer = null;
    this.mirrorEndpoint = null;
    if (!mirror) {
      return;
    }
    this.dapClient?.off('event', this.mirrorEventForwarder);
    try {
      await mirror.stop(opts);
    } catch (error) {
      this.logger?.warn(
        `[Worker] Mirror shutdown failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  /**
   * DAP clients may infer resumption from a successful continue/step
   * response, and some adapters skip the continued event — without this a
   * mirror IDE would show stale paused frames after the MCP side resumes.
   * The lastStop check dedupes against a real continued event that arrived
   * first; steps produce a fresh stopped moments later regardless.
   */
  /**
   * Issue #763: before an attach-mode DAP disconnect, resume the target when
   * the policy asks. CodeLLDB on Windows: ProcessWindows::DoDetach resumes
   * every thread with the resume state of its last stop, and after a step
   * that is "stepping" — the detached thread single-steps into a process no
   * debugger watches and it dies with STATUS_SINGLE_STEP (0x80000004). Sent
   * on the last stopped thread while the worker knows the target stopped (a
   * thread that never stopped never stepped; a resume already forwarded
   * cleared lastStop, and a stop that lands after this check cannot be
   * helped). Bounded, and never blocks the disconnect: the outcome goes to
   * the parent as 'pre_detach_resume' for the detach result. One place for
   * every attach-mode sender — the session's detach, close_debug_session's
   * auto-detach and the shutdown path.
   */
  private async resumeBeforeDetach(trigger: 'detach' | 'close' | 'shutdown'): Promise<void> {
    if (!this.dapClient) {
      return;
    }
    if (this.adapterPolicy.getAttachBehavior?.()?.resumeBeforeDetach !== true) {
      return;
    }
    const stop = this.lastStop;
    if (!stop || typeof stop.threadId !== 'number') {
      this.logger?.info(`[Worker] Pre-detach resume (${trigger}): no stopped thread on record, nothing to resume`);
      return;
    }
    const args = { threadId: stop.threadId };
    try {
      let writtenAfter: number | undefined;
      const response = await this.dapClient.sendRequest<DebugProtocol.ContinueResponse>(
        'continue', args, PRE_DETACH_RESUME_TIMEOUT_MS, () => { writtenAfter ??= this.stopSeq; }
      );
      this.noteResumeCommand('continue', args, response, writtenAfter, stop.allThreadsStopped);
      this.logger?.info(`[Worker] Pre-detach resume (${trigger}): continued thread ${stop.threadId} ahead of the disconnect (issue #763)`);
      this.sendStatusSafely('pre_detach_resume', { trigger, threadId: stop.threadId, resumed: true, outcome: 'answered', ...this.endMotion });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger?.warn(`[Worker] Pre-detach resume (${trigger}) refused, detaching anyway: ${message}`);
      this.sendStatusSafely('pre_detach_resume', { trigger, threadId: stop.threadId, resumed: false, error: message,
        ...this.endMotion, outcome: error instanceof DapResponseError ? 'refused' :
          error instanceof DapRequestFailure && error.kind === 'socket' ? 'expired' : 'no-answer' });
    }
  }

  /**
   * Issue #885: ask the adapter to end its debuggee gracefully before the
   * disconnect. Launch mode only, and only for a policy that pins
   * terminateBeforeDisconnect — the Dart/Flutter SDK adapters, whose
   * `disconnect` is the forced path (their tool processes SIGKILLed,
   * terminateDebuggee ignored, a `flutter run` desktop app left running);
   * only `terminate` (`app.stop`) reaches the app. Gated on the live
   * initialize capabilities and on no terminal signal having arrived: a
   * program that ended on its own, an adapter that exited or a socket that
   * closed all keep the plain sequence (a dead socket rejects synchronously
   * anyway). Bounded by its own cap; a refusal or timeout is logged and the
   * disconnect follows regardless.
   */
  private async terminateBeforeDisconnect(): Promise<void> {
    if (!this.dapClient || this.adapterPolicy.terminateBeforeDisconnect !== true) {
      return;
    }
    if (this.adapterCapabilities?.supportsTerminateRequest !== true) {
      this.logger?.info('[Worker] No DAP terminate ahead of the disconnect: the adapter did not advertise supportsTerminateRequest');
      return;
    }
    if (this.terminalSignalArrived) {
      this.logger?.info('[Worker] No DAP terminate ahead of the disconnect: a terminal signal already arrived (the program ended, the adapter exited or the socket closed)');
      return;
    }
    const startedAt = Date.now();
    this.logger?.info('[Worker] Launch mode: DAP terminate ahead of the disconnect (policy terminateBeforeDisconnect, adapter supportsTerminateRequest; issue #885)');
    try {
      const response = await this.dapClient.sendRequest('terminate', {}, TERMINATE_BEFORE_DISCONNECT_TIMEOUT_MS);
      this.shutdownActs.push({ kind: 'terminate', outcome: !response ? 'unknown'
        : 'synthetic' in response && response.synthetic ? 'synthetic' : response.success ? 'answered' : 'refused' });
      this.logger?.info(`[Worker] DAP terminate answered after ${Date.now() - startedAt} ms; sending the disconnect`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const kind = DapRequestFailure.workerKind(error);
      this.shutdownActs.push({ kind: 'terminate', message: message.slice(0, 200),
        outcome: error instanceof DapResponseError ? 'refused' : kind === 'socket' || kind === 'tracker' ? kind
          : this.dapClient.ending?.afterWrite ? 'unknown' : 'not-sent' });
      this.logger?.warn(`[Worker] DAP terminate failed after ${Date.now() - startedAt} ms, disconnecting anyway: ${message}`);
    }
  }

  private dispatchTrackedRequest(client: IDapClient, payload: DapCommandPayload, args: unknown) {
    if (payload.dapCommand !== 'disconnect') return this.sendTrackedRequest(client, payload, args);
    return this.endRoot('detach', (args as { terminateDebuggee?: boolean })?.terminateDebuggee !== false, payload);
  }

  // Publish before even the first policy hook. Shutdown, #753 and both
  // forwarding paths must observe the same operation, including its failure.
  private endRoot(trigger: 'close' | 'shutdown' | 'detach' | 'early', terminate: boolean, payload?: DapCommandPayload) {
    return this.rootEnd.run(() => this.runRootEnd(trigger, terminate, payload));
  }

  private async joinRootEnd(): Promise<void> {
    this.joiningEnd = true;
    this.interruptEnd?.();
    await this.rootEnd.pending?.catch(() => {});
  }

  // Only a forwarded, borrowed detach needs extra time at shutdown. The
  // connection manager already bounds its own local disconnects at 1 s.
  private async forwardDisconnect(client: IDapClient, payload: DapCommandPayload, terminate: boolean) {
    let timer: NodeJS.Timeout | undefined;
    const closing = new Promise<never>((_, reject) => {
      this.interruptEnd = () => {
        if (this.isAttachMode && !terminate) {
          timer = setTimeout(() => reject(new DapRequestFailure('shutdown',
            'we closed after waiting for the disconnect response')), TERMINAL_SIGNAL_BACKSTOP_MS);
        } else reject(new DapRequestFailure('shutdown', 'we closed during worker shutdown'));
      };
    });
    try {
      const pending = this.sendTrackedRequest(client, payload, payload.dapArgs);
      // Shutdown can have joined while the resume or held-child release ran.
      if (this.joiningEnd) this.interruptEnd?.();
      return await Promise.race([pending, closing]);
    } finally {
      clearTimeout(timer);
      this.interruptEnd = undefined;
    }
  }

  private async runRootEnd(trigger: 'close' | 'shutdown' | 'detach' | 'early', terminate: boolean, payload?: DapCommandPayload) {
    const client = this.dapClient!;
    const program = client.programEnding ?? this.ending;
    if (program.motion) this.endMotion = { motion: program.motion, motionAnswered: program.motionAnswered };
    let response: (DebugProtocol.Response & { synthetic?: boolean }) | undefined;
    let failure: unknown;
    let missingResponse = false;
    try {
      if (trigger === 'shutdown' || trigger === 'early') {
        if (trigger === 'shutdown') await this.childConnections?.releaseAllHeld('worker shutdown');
        await this.closeMirror({ notifyClients: true });
      }
      if (trigger !== 'early') {
        if (!terminate) await this.resumeBeforeDetach(trigger);
        else if (!payload) await this.terminateBeforeDisconnect();
        if (trigger !== 'shutdown') await this.childConnections?.releaseAllHeld(payload ? 'root disconnect' : 'root detach');
      }
      if (payload && !terminate && (this.terminalSignalArrived || program.terminated)) {
        throw Error('the debug adapter had ended the session');
      }
      this.dapDisconnectSent = true;
      if (payload) {
        if (!terminate) program.guardDetach = true;
        response = await this.forwardDisconnect(client, payload, terminate);
      } else {
        const result = await this.connectionManager!.disconnect(client, terminate);
        if (!result?.answered) throw result?.failure ?? Error(result?.error ?? 'no disconnect response');
        missingResponse = !result.response;
        response = result.response ?? {
          type: 'response', command: 'disconnect', success: true, request_seq: -1, seq: 0, synthetic: true
        };
      }
      return response;
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      const { disconnect, acknowledged, by, synthetic, message } = disconnectResult(client, terminate, !payload, response, failure);
      Object.assign(disconnect, this.endMotion);
      if (terminate) this.terminatingAct = disconnect;
      else this.sendStatusSafely('detach_result', {
        trigger: trigger === 'early' ? 'shutdown' : trigger, disconnect,
        acknowledged, ...(acknowledged && { by }), ...(this.exitedEventSeen && { debuggeeExited: true }),
        ...(!acknowledged && { error: missingResponse ? 'no disconnect response' : synthetic ? 'the debug target was lost' : message })
      });
    }
  }

  /**
   * A capabilities update after initialize (issue #876): the Flutter adapter advertises
   * `supportsRestartRequest` in a `capabilities` event once the app has started. Merged into
   * what initialize reported and forwarded as the same status message, past the once-only
   * guard that exists for the initialize response: the parent's capabilities must say what the
   * adapter now offers.
   */
  private mergeAdapterCapabilities(body: DebugProtocol.CapabilitiesEvent['body'] | undefined): void {
    const update = body?.capabilities;
    if (!update || typeof update !== 'object') {
      return;
    }
    this.adapterCapabilities = { ...(this.adapterCapabilities ?? {}), ...update };
    this.logger?.info(`[Worker] DAP event: capabilities ${JSON.stringify(update)}; forwarding the merged capabilities`);
    this.sendStatus('adapter_capabilities', { capabilities: this.adapterCapabilities });
  }

  /**
   * A `restart` re-runs `main()` (the Flutter hot restart, issue #876): the entry breakpoint a
   * `stopOnEntry` launch armed — still in the adapter, it rides along with every re-send — hits
   * again, and that hit is the new program's entry stop, not a breakpoint the session can list.
   */
  private rearmEntryStopForRestart(): void {
    if (!this.entryBreakpoint || this.entryBreakpointAdapterId === undefined) {
      return;
    }
    this.entryHitPending = true;
    this.logger?.info(`[Worker] restart: the entry breakpoint ${this.entryBreakpointAdapterId} at ${this.entryBreakpoint.file}:${this.entryBreakpoint.line} will report the re-run's entry stop`);
  }

  /**
   * For a request whose expression the engine-wire funnel judges: tell the
   * parent at once when the guard fails and the request goes out unchecked, so
   * the note reaches the answer even if the adapter is lost first (issue #1487).
   */
  private uncheckedObserver(payload: WorkerCommand): ((note: string) => void) | undefined {
    if (!ENGINE_EXPRESSION_COMMANDS.has(payload.dapCommand)) return undefined;
    return (note) => {
      const message: DapRequestNoteMessage = {
        type: DAP_REQUEST_NOTE, sessionId: payload.sessionId, requestId: payload.requestId, unchecked: note
      };
      this.dependencies.messageSender.send(message);
    };
  }

  /** `sendRequest`'s trailing hook, only for the requests the funnel judges: no trailing `undefined` elsewhere. */
  private uncheckedHook(payload: WorkerCommand): [] | [onUnchecked: (note: string) => void] {
    const onUnchecked = this.uncheckedObserver(payload);
    return onUnchecked ? [onUnchecked] : [];
  }

  private sendTrackedRequest(client: IDapClient, payload: WorkerCommand, args: unknown) {
    const onWrite = this.writeObserver(payload);
    const { expiry } = payload;
    if (expiry?.expired()) throw expiry.signal.reason;
    return client.sendRequest(payload.dapCommand, args, payload.timeoutMs, onWrite, expiry, ...this.uncheckedHook(payload));
  }

  private noteResumeCommand(command: string, args: unknown, response: unknown, writtenAfter?: number, originAllStopped?: boolean): void {
    // `restart` resumes too: the program re-runs from main; so do the live-update commands the
    // policy names (Flutter's hotReload reassembles; issue #876).
    const resumes = ['goto', 'restart', ...(this.adapterPolicy.liveUpdate?.resumeCommands ?? [])];
    if (!movement(command) && !resumes.includes(command)) {
      return;
    }
    const threadId = (args as { threadId?: number } | undefined)?.threadId;
    const reported = (response as DebugProtocol.ContinueResponse | undefined)?.body?.allThreadsContinued;
    const allThreadsContinued = movement(command) ? resumesAll(command, reported, originAllStopped) : reported ?? true;
    // Never infer motion without a write boundary once a stop has been published.
    if (movement(command) && writtenAfter === undefined && this.replaySeq > 0) return;
    if (writtenAfter !== undefined) {
      this.order.resume(writtenAfter, threadId, allThreadsContinued);
      if (!this.order.resumed(this.replaySeq, this.lastStop?.threadId)) return;
    }
    if (!this.lastStop) return;
    this.lastStop = null;
    this.mirrorServer?.broadcastEvent('continued', {
      ...(typeof threadId === 'number' ? { threadId } : {}),
      allThreadsContinued
    });
  }

  // Message sending helpers

  /**
   * Forward the adapter's advertised initialize capabilities to the parent
   * once per session (issue #243). Called from both initialize paths: the
   * standard initializeSession flow and the command-queueing (js-debug)
   * handleDapCommand flow.
   */
  private captureAdapterCapabilities(capabilities: DebugProtocol.Capabilities): void {
    // Retained for the mirror's initialize response (issue #217) — before
    // the once-only guard, which only gates the parent status message.
    this.adapterCapabilities = capabilities;
    if (this.adapterCapabilitiesSent) {
      return;
    }
    this.adapterCapabilitiesSent = true;
    this.sendStatus('adapter_capabilities', { capabilities });
  }

  /**
   * An adapter's own answer the caller should see even though the launch
   * goes on (issue #746): the parent records it as an adapter notice — the
   * launch-result warning and a `[mcp-debugger] Warning` output entry, the
   * #441 path. Never throws: a notice must not fail the launch it explains.
   */
  private sendAdapterNotice(note: string): void {
    this.sendStatusSafely('adapter_notice', { note });
  }

  /**
   * A status whose IPC failure must not fail the launch it decorates: the
   * breakpoint echoes (#439, #302) and an adapter notice (#746). Logged and
   * continued. (The child-adoption readiness report keeps its own guard
   * around the one readiness reporter, #704.)
   */
  private sendStatusSafely(status: string, extra: Record<string, unknown> = {}): void {
    try {
      this.sendStatus(status, extra);
    } catch (err) {
      this.logger?.warn(`[Worker] ${status} status failed (continuing): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * The readiness status the parent's launch waits on. Carries the first
   * stop when one already arrived, so ProxyManager can replay it if the
   * dapEvent raced the status (rdbg emits it synchronously with
   * configurationDone). Sent from the initialized handler for adapters that
   * run their own configuration sequence, and on child adoption for
   * command-queueing policies (issue #704).
   */
  private reportConfiguredAndLaunched(): void {
    this.sendStatus(
      'adapter_configured_and_launched',
      this.lastStop ? { lastStop: this.lastStop, stopSeq: this.replaySeq } : {}
    );
  }

  private sendStatus(status: string, extra: Record<string, unknown> = {}, sessionId: string | null = this.currentSessionId): void {
    const message: StatusMessage = {
      type: 'status',
      status,
      sessionId: sessionId || 'unknown',
      ...(['adapter_exited', 'dap_connection_closed', 'terminated'].includes(status) && this.ending.wire()),
      ...extra
    };
    this.dependencies.messageSender.send(message);
  }

  /**
   * A failed response may carry the adapter's own error response alongside
   * the error text (issue #754): the parent then rejects with a typed
   * refusal, telling "the adapter said no" from a transport failure, a
   * local failure, which carries its kind independently of the diagnostic.
   */
  private sendDapResponse(
    requestId: string,
    success: boolean,
    response?: unknown,
    error?: string,
    sessionId: string | null = this.currentSessionId,
    failureKind?: WorkerFailureKind,
    ending?: DecodeEvidence
  ): void {
    this.requestTracker.complete(requestId);
    const write = this.writes.get(requestId);
    const writtenAfter = write?.seq;
    // A timeout cannot certify motion, but the mirror must not replay the
    // origin or a held stop from before the write as a current pause.
    if (write && !write.child && (failureKind === 'tracker' || failureKind === 'socket')) {
      this.order.unansweredThrough = Math.max(this.order.unansweredThrough, write.seq);
      if (this.replaySeq <= write.seq) this.lastStop = null;
    }
    this.writes.delete(requestId);
    const message: DapResponseMessage = {
      ...(ending && { ending }),
      ...(writtenAfter !== undefined && { writtenAfter }),
      ...(failureKind && { failureKind }),
      type: 'dapResponse',
      requestId,
      success,
      sessionId: sessionId || 'unknown',
      ...(response ? {
        body: (response as DebugProtocol.Response).body,
        response: response as DebugProtocol.Response
      } : {}),
      ...(success ? {} : { error })
    };
    this.dependencies.messageSender.send(message);
  }

  /**
   * Replay the debuggee's recorded exit code as a DAP 'exited' event
   * (issue #247). js-debug never emits one; the JavaScript adapter's launch
   * transform preloads a shim that writes the code to a per-session file
   * whose path travels in the launch config env. Self-gating: sessions
   * without the env marker (every other adapter) skip instantly, and a
   * missing file (signal kill, user stop) is the normal no-exitCode path.
   */
  private async maybeSynthesizeExitedEvent(): Promise<void> {
    if (this.ending.nativeExit || this.exitedEventSeen || this.exitSynthesisAttempted) {
      return;
    }
    this.exitSynthesisAttempted = true;

    const env = this.currentInitPayload?.launchConfig?.env as Record<string, string> | undefined;
    const exitFile = env?.MCP_DEBUGGER_EXITCODE_FILE;
    if (!exitFile) {
      return;
    }

    try {
      if (!(await this.dependencies.fileSystem.pathExists(exitFile))) {
        this.logger?.info?.('[Worker] No recorded exit code (signal kill or user stop); exitCode stays unknown');
        return;
      }
      const raw = (await this.dependencies.fileSystem.readFile(exitFile, 'utf8')).trim();
      const exitCode = Number.parseInt(raw, 10);
      if (Number.isFinite(exitCode)) {
        this.emitSynthesizedExited(exitCode, 'exit-file', `[Worker] Synthesizing 'exited' from recorded debuggee exit code ${exitCode}`);
      } else {
        this.logger?.warn?.(`[Worker] Unparseable exit code file content: '${raw}'`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger?.warn?.(`[Worker] Exit code synthesis failed: ${msg}`);
    } finally {
      try {
        await this.dependencies.fileSystem.remove(exitFile);
      } catch {
        // Best effort - a stray ~3-byte temp file is acceptable
      }
    }
  }

  /**
   * Synthesize a DAP 'exited' event from the adapter process's exit status
   * (issue #258). Only for policies that declare
   * adapterExitCodeIsDebuggeeExitCode — rdbg -c runs the debuggee under the
   * adapter process, so its exit status propagates, and rdbg never sends an
   * exited event of its own. The process usually dies moments after the
   * terminated event, so wait briefly for its exit if it hasn't landed yet.
   * On signal kill there is no code and the exitCode simply stays unknown,
   * matching the js synthesis path.
   */
  private async maybeSynthesizeExitedFromAdapterExit(): Promise<void> {
    if (
      this.ending.nativeExit || this.exitedEventSeen ||
      this.adapterExitSynthesisAttempted ||
      !this.adapterExitCodeIsDebuggeeExitCode ||
      !this.adapterProcess
    ) {
      return;
    }
    this.adapterExitSynthesisAttempted = true;

    if (this.adapterExitCode === undefined) {
      const proc = this.adapterProcess;
      if (typeof proc.exitCode === 'number') {
        this.adapterExitCode = proc.exitCode;
      } else if (proc.signalCode) {
        this.adapterExitCode = null;
      } else {
        await new Promise<void>((resolve) => {
          const onExit = () => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            proc.removeListener('exit', onExit);
            resolve();
          }, 500);
          // The recording 'exit' listener was registered first, so
          // adapterExitCode is already set when this one resolves
          proc.once('exit', onExit);
        });
      }
    }

    const exitCode = this.adapterExitCode;
    if (typeof exitCode === 'number') {
      this.emitSynthesizedExited(exitCode, 'adapter-process-status', `[Worker] Synthesizing 'exited' from adapter process exit code ${exitCode} (issue #258)`);
    } else {
      this.logger?.info?.('[Worker] Adapter exit code unavailable (signal kill or still running); exitCode stays unknown');
    }
  }

  private forwardNativeExit(): void {
    const native = this.ending.nativeExit;
    if (!native || this.nativeForwarded) return;
    this.nativeForwarded = true;
    this.terminalDapEventForwarded = true;
    this.sendDapEvent('exited', native.body);
  }

  /**
   * The one place a synthesized 'exited' leaves the worker: latch
   * exitedEventSeen so no later synthesis path (js shim #247, adapter process
   * status #258, console line #753) emits a second one, then forward.
   */
  private emitSynthesizedExited(exitCode: number, source: ExitSource, why: string): void {
    if (this.ending.nativeExit) return;
    this.exitedEventSeen = true;
    this.logger?.info?.(why);
    const body = { exitCode };
    if (source === 'exit-file') this.dapClient?.programEnding?.markExit(body);
    this.sendDapEvent('exited', body, this.currentSessionId, undefined, source);
  }

  /**
   * Record an exit code the adapter states only as console text (issue #753).
   * First match wins; the event is still forwarded unchanged by the caller.
   */
  private noteDebuggeeExitCodeFromOutput(body: { category?: string; output?: string } | undefined): void {
    if (
      this.observedDebuggeeExitCode !== undefined ||
      !this.adapterPolicy.debuggeeExitCodeFromOutput ||
      typeof body?.output !== 'string'
    ) {
      return;
    }
    // DAP: a missing category means 'console'.
    const code = this.adapterPolicy.debuggeeExitCodeFromOutput(body.category ?? 'console', body.output);
    if (typeof code === 'number') {
      this.observedDebuggeeExitCode = code;
      this.logger?.info?.(`[Worker] Debuggee exit code ${code} reported in adapter output (issue #753)`);
    }
  }

  /**
   * Synthesize a DAP 'exited' event from an exit status the adapter reported
   * only as console text (issue #753). Only for policies declaring
   * debuggeeExitCodeFromOutput — Delve prints "Process N has exited with
   * status S" and never sends exited. Under noDebug the line precedes
   * terminated and is already recorded. In debug mode Delve prints it only in
   * reply to disconnect, which shutdown() would send AFTER terminated is
   * forwarded, too late for the first wait. So for a policy that also declares
   * exitStatusReportedOnDisconnect, when nothing has been observed, send the
   * disconnect from here first — closing the DAP mirror ahead of it exactly
   * as performShutdown does (#217), since client.disconnect() strips the
   * mirror's event forwarder: Delve writes the line before the disconnect
   * response, so once the request settles the code is either recorded or
   * absent. Bounded by the connection manager's 1 s cap (no timer of its
   * own); skipped when a shutdown already sent the disconnect
   * (close_debug_session mid-run — Delve's post-disconnect terminated lands
   * in this slot). No line means no code: terminated goes out alone, as
   * before. Nothing is guessed.
   */
  private async maybeSynthesizeExitedFromOutput(): Promise<void> {
    if (
      this.ending.nativeExit || this.exitedEventSeen ||
      this.outputExitSynthesisAttempted ||
      !this.adapterPolicy.debuggeeExitCodeFromOutput
    ) {
      return;
    }
    this.outputExitSynthesisAttempted = true;

    if (
      this.observedDebuggeeExitCode === undefined &&
      this.adapterPolicy.exitStatusReportedOnDisconnect === true &&
      !this.dapDisconnectSent &&
      this.shutdownPromise === null &&
      this.connectionManager &&
      this.dapClient
    ) {
      await this.endRoot('early', !this.isAttachMode).catch(() => {});
    }

    const exitCode = this.observedDebuggeeExitCode;
    if (typeof exitCode === 'number') {
      this.emitSynthesizedExited(exitCode, 'console-line', `[Worker] Synthesizing 'exited' from adapter-reported exit status ${exitCode} (issue #753)`);
    } else {
      this.logger?.info?.('[Worker] Adapter reported no exit status; exitCode stays unknown');
    }
  }

  /**
   * Resolves when both adapter stdio streams have closed — i.e. every byte
   * the debuggee flushed on exit has been read and forwarded (issue #222).
   * Only armed when stdio forwarding is active.
   */
  private createStdioDrainBarrier(adapterProcess: ChildProcess): Promise<void> {
    const streamClosed = (stream: NodeJS.ReadableStream | null): Promise<void> =>
      !stream || (stream as unknown as { closed?: boolean }).closed
        ? Promise.resolve()
        : new Promise(resolve => stream.once('close', () => resolve()));
    return Promise.all([
      streamClosed(adapterProcess.stdout),
      streamClosed(adapterProcess.stderr)
    ]).then(() => undefined);
  }

  /**
   * Count and time every chunk the adapter's stdio delivers (issue #856).
   * Registered after the adapter manager's own 'data' listeners, so by the
   * time a chunk is counted the complete lines in it have been forwarded. A
   * trailing fragment with no newline is another matter: it stays in the
   * manager's line buffer until the pipe closes, which for an adapter that
   * outlives its debuggee is teardown — too late, now as before (issue #860).
   */
  private trackStdioActivity(adapterProcess: ChildProcess): { chunks: number; lastChunkAt: number } {
    const activity = { chunks: 0, lastChunkAt: 0 };
    const note = () => {
      activity.chunks += 1;
      activity.lastChunkAt = Date.now();
    };
    adapterProcess.stdout?.on('data', note);
    adapterProcess.stderr?.on('data', note);
    return activity;
  }

  /**
   * Hold exited/terminated forwarding until adapter stdio has drained: a
   * debuggee printing to a block-buffered pipe flushes everything at exit,
   * milliseconds after the adapter's terminated event, and the SessionManager
   * stops the proxy on terminated — dropping late messages. When the wait
   * ends on the pipes closing, the order is guaranteed: stream 'data' fires
   * before 'close' and IPC is FIFO, so the forwarded output reaches the
   * session buffer first. When it ends on silence the order rests on a
   * measurement instead (ADAPTER_STDIO_QUIET_MS), and at the backstop on
   * nothing.
   *
   * Drained means the pipes closed — or, for an adapter that outlives its
   * debuggee and so never closes them when the program ends, that they went
   * quiet (issue #856: CodeLLDB on Windows used to sit out the backstop at
   * the end of every program, reporting each exit 2 s late). The 2 s
   * backstop still bounds both: a pipe that neither closes nor falls silent
   * (something the program started is still writing to it) is not waited
   * for longer than before. No-op when forwarding is off.
   *
   * For that same adapter, a last line printed without a newline is still
   * in the adapter manager's line buffer when the wait ends on silence or at
   * the backstop — the pipes it would be flushed on never closed (issue
   * #860). It is asked for here, before the caller forwards the exit, so it
   * reaches the session buffer ahead of exited/terminated like a complete
   * line does; IPC is FIFO. When the pipes did close the manager flushed on
   * its own and this finds nothing.
   */
  private async waitForAdapterStdioDrain(): Promise<void> {
    if (!this.adapterStdioDrained) {
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    const backstop = new Promise<void>(resolve => {
      timer = setTimeout(resolve, TERMINAL_SIGNAL_BACKSTOP_MS);
    });
    const quiet = this.adapterStdioActivity ? this.waitForAdapterStdioQuiet(this.adapterStdioActivity) : undefined;
    try {
      await Promise.race([this.adapterStdioDrained, backstop, ...(quiet ? [quiet.settled] : [])]);
      this.adapterStdioFlush?.();
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
      quiet?.cancel();
    }
  }

  /**
   * Settles when the adapter's stdio has delivered nothing for
   * ADAPTER_STDIO_QUIET_MS, counted from the later of the last chunk and the
   * first terminal signal — so a second signal queued behind the first
   * (terminated after exited) does not wait a window of its own.
   *
   * The clock alone is not believed. A worker that was descheduled can find
   * its timer due while output that arrived in the meantime is still unread:
   * timers run before the poll phase that reads it. So once the window has
   * passed, one full turn of the event loop is taken first (setImmediate
   * runs after that poll phase), and the window starts over if the turn
   * brought a chunk.
   */
  private waitForAdapterStdioQuiet(
    activity: { chunks: number; lastChunkAt: number }
  ): { settled: Promise<void>; cancel: () => void } {
    const since = this.firstTerminalSignalAt ?? Date.now();
    // At most one of the two is pending at any moment, so clearing both
    // stops the wait for good.
    let timer: NodeJS.Timeout | undefined;
    let turn: NodeJS.Immediate | undefined;
    const settled = new Promise<void>((resolve) => {
      const check = (): void => {
        const quietFor = Date.now() - Math.max(activity.lastChunkAt, since);
        if (quietFor < ADAPTER_STDIO_QUIET_MS) {
          timer = setTimeout(check, ADAPTER_STDIO_QUIET_MS - quietFor);
          return;
        }
        const chunksBefore = activity.chunks;
        turn = setImmediate(() => {
          if (activity.chunks !== chunksBefore) {
            check();
            return;
          }
          resolve();
        });
      };
      check();
    });
    return {
      settled,
      cancel: () => {
        clearTimeout(timer);
        clearImmediate(turn);
      }
    };
  }

  /**
   * Drain the DAP client's child-session event chain before forwarding a
   * terminal signal (issue #366): js-debug delivers debuggee output as CHILD
   * session events, which are microtask-deferred through the CDP-bridge
   * serialization chain. Forwarding terminated/exited ahead of that chain
   * lets the SessionManager tear down its listeners while output is still
   * queued — silently losing it (reliably so under Docker's slower
   * scheduling). Bounded by the same 2s backstop as the stdio drain so a
   * wedged chain cannot hang shutdown.
   */
  private async waitForChildEventFlush(): Promise<void> {
    // An undefined return means the client has no child sessions (issue
    // #378): every adapter shares MinimalDapClient, so the method exists
    // everywhere and only its return value tells child-session adapters
    // apart. Skipping here — not inside the rounds — is what avoids the
    // settle for python/ruby/go/etc.
    const firstFlush = this.dapClient?.flushChildEvents?.();
    if (!firstFlush) {
      return;
    }
    const boundedFlush = async (flush: Promise<void>): Promise<void> => {
      let timer: NodeJS.Timeout | undefined;
      const backstop = new Promise<void>(resolve => {
        timer = setTimeout(resolve, TERMINAL_SIGNAL_BACKSTOP_MS);
      });
      try {
        await Promise.race([flush, backstop]);
      } finally {
        if (timer) {
          clearTimeout(timer);
        }
      }
    };
    // Two rounds with a short settle: the parent session's terminated can
    // arrive while child output is still UNREAD in the child socket (not on
    // the chain yet). The settle lets those bytes be read and enqueued; the
    // second flush drains them.
    await boundedFlush(firstFlush);
    await new Promise(resolve => setTimeout(resolve, 150));
    const secondFlush = this.dapClient?.flushChildEvents?.();
    if (secondFlush) {
      await boundedFlush(secondFlush);
    }
  }

  /**
   * Chain a terminal signal onto the FIFO forwarding queue (issue #258).
   * Every producer awaits the drain barrier, so without serialization the
   * signal with the fewest awaits after the barrier wins — not the one that
   * arrived first. Each slot is bounded (drain backstop 2s), and the chain
   * swallows rejections so one failed slot cannot block the next. Under an
   * honoured noDebug every slot first settles the launch it may share a
   * socket read with (#746), so the parent hears configured before any
   * exit, whichever terminal path carries it. The queue is the root's lane
   * of the tree's end order (issue #1541, `tree-end-scheduler.ts`): a slot
   * also waits for the end work of the child connections accepted before
   * it, so a child whose end was read first is not reported after the root.
   */
  private enqueueTerminalSignal(label: string, task: () => Promise<void>): Promise<void> {
    // Recorded synchronously: a debugger-off launch completing after this
    // point must not open a configuration phase against a program that
    // has ended (#746).
    this.terminalSignalArrived = true;
    // Do not add lookup latency to the terminal queue's output drain.
    this.releaseStops(true);
    // Releasing a stop writes lastStop. Neither mirror replay nor the
    // pre-detach resume (#763) should see a pause after the program ends.
    this.lastStop = null;
    this.firstTerminalSignalAt ??= Date.now();
    // The task runs whole, in a later turn, after the root's earlier signals
    // and after the end work of the children accepted before this one.
    return this.treeEnds.enqueue({
      key: this.rootLaneKey(),
      ancestors: [],
      work: 'end',
      // Two steps of one chain: the same `.then(settle).then(task)` schedule
      // the root queue always had (issue #1541 keeps it, to the microtask).
      release: [() => this.settleDebuggerOffLaunch(), task],
      onError: (err) => {
        this.logger?.error(`[Worker] Terminal signal '${label}' failed:`, err);
      }
    });
  }

  /**
   * The root's lane in the tree's end order: the same `treeRootId` the child
   * connections were given as their root. Only `startAdapterAndConnect` sets
   * it, before it registers any producer of a terminal signal, and it attaches
   * the child connections; so the two cannot differ, whatever later commands
   * do to `currentSessionId`. No child connection exists before it is set.
   */
  private rootLaneKey(): string {
    return this.treeRootId ?? 'root';
  }

  /**
   * Whether a terminal status sent now reflects orderly debuggee termination
   * (issue #258): a terminated/exited DAP event was already forwarded, or the
   * worker itself initiated shutdown. False means the adapter died or dropped
   * the socket mid-run — the parent maps that to a session error.
   */
  private isTerminationExpected(): boolean {
    return (
      this.terminalDapEventForwarded ||
      this.dapDisconnectSent ||
      this.state === ProxyState.SHUTTING_DOWN ||
      this.state === ProxyState.TERMINATED
    );
  }

  /**
   * Build the raw-stdio → DAP 'output' forwarder for adapters whose debuggee
   * inherits the adapter process's stdio (issue #222: rdbg -c on all
   * platforms, CodeLLDB's console mode on Windows). Returns undefined when
   * the policy did not opt in via spawnConfig.forwardStdio — the adapter
   * manager then drains stdio to logs only, exactly as before.
   */
  private buildStdioForwarder(
    forwardConfig: { excludeStderrLinePattern?: RegExp } | undefined
  ): ((source: AdapterStdioSource, line: string, info?: AdapterStdioLineInfo) => void) | undefined {
    if (!forwardConfig) {
      return undefined;
    }
    const exclude = forwardConfig.excludeStderrLinePattern;
    return (source, line, info) => {
      if (source === 'stderr' && exclude?.test(line)) {
        return; // adapter diagnostic banner: log path only
      }
      try {
        // '\n' restores the line ending LineBuffer stripped, and keeps blank
        // lines past handleOutput's empty-output drop. A flushed fragment
        // (issue #860) had no line ending to restore: it is forwarded as
        // printed, and is never blank.
        this.sendDapEvent('output', { category: source, output: info?.partial ? line : line + '\n' });
      } catch (err) {
        // IPC gone during teardown; a stream 'data' handler must never throw.
        this.logger?.debug?.('[Worker] Failed to forward adapter stdio line', err);
      }
    };
  }

  private sendDapEvent(event: string, body: unknown, sessionId: string | null = this.currentSessionId, stopSeq?: number, source?: ExitSource): void {
    const message: DapEventMessage = {
      type: 'dapEvent',
      ...((event === 'terminated' || event === 'exited') && this.ending.wire(event, body, source)),
      ...(stopSeq !== undefined && { stopSeq }),
      event,
      body,
      sessionId: sessionId || 'unknown'
    };
    this.dependencies.messageSender.send(message);
  }

  private sendError(message: string, sessionId: string | null = this.currentSessionId): void {
    const errorMessage: ErrorMessage = {
      type: 'error',
      ...this.ending.wire(),
      message,
      sessionId: sessionId || 'unknown',
      ...this.adapterStderrTailExtra()
    };
    this.dependencies.messageSender.send(errorMessage);
  }

  /** The adapter's remembered stderr tail as a message field, only when there is one (issue #897). */
  private adapterStderrTailExtra(): { stderrTail?: string[] } {
    const stderrTail = this.adapterRecentStderr?.() ?? [];
    return stderrTail.length > 0 ? { stderrTail } : {};
  }

  /** The adapter's stderr pipe closing or ending, from spawn (issue #897). */
  private trackStderrClose(adapterProcess: ChildProcess): Promise<void> {
    const stderr = adapterProcess.stderr;
    if (!stderr || stderr.destroyed || stderr.readableEnded || stderr.closed) {
      return Promise.resolve();
    }
    return new Promise(resolve => {
      const done = (): void => {
        stderr.removeListener('close', done);
        stderr.removeListener('end', done);
        resolve();
      };
      stderr.once('close', done);
      stderr.once('end', done);
    });
  }

  /**
   * Give the adapter's stderr pipe a bounded moment to close after an
   * unexpected process exit, so the tail reported with adapter_exited holds
   * the crash's last line (issue #897). Skipped when a drain barrier is
   * armed (it waits for the pipes already) and when the end was orderly;
   * over at once when the pipe has already closed; capped at
   * ADAPTER_STDERR_SETTLE_MS otherwise. The measured js-debug case needs
   * none of this: it drops the socket with its process alive, and the line
   * had arrived 2 ms before dap_connection_closed was sent.
   */
  private async settleAdapterStderr(): Promise<void> {
    if (this.adapterStdioDrained || this.isTerminationExpected() || !this.adapterStderrClosed) {
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    const cap = new Promise<void>(resolve => {
      timer = setTimeout(resolve, ADAPTER_STDERR_SETTLE_MS);
    });
    try {
      await Promise.race([this.adapterStderrClosed, cap]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }
}
