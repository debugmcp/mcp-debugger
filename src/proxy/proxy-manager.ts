/**
 * ProxyManager - Handles spawning and communication with debug proxy processes
 */
import { exitDetails, unexpectedExitReason } from './exit-reason.js';
import { movement, resumesAll, stopOrder, type StepOwner } from './stop-order.js';
import { EventEmitter } from 'events';
import { DebugProtocol } from '@vscode/debugprotocol';
import { v4 as uuidv4 } from 'uuid';
import path from 'path';
import { fileURLToPath } from 'url';
import { 
  ENGINE_EXPRESSION_COMMANDS,
  ENGINE_GUARD_UNCHECKED_FIELD,
  uncheckedNoteField,
  IFileSystem,
  ILogger
} from '@debugmcp/shared';
import { IProxyProcessLauncher, IProxyProcess } from '@debugmcp/shared';
import {
  createInitialState,
  handleProxyMessage,
  isValidProxyMessage,
  DAPSessionState,
  addPendingRequest,
  removePendingRequest,
  clearPendingRequests
} from '../dap-core/index.js';
import type {
  ProxyStatusMessage,
  ProxyDapEventMessage,
  ProxyDapResponseMessage,
  ProxyMessage
} from '../dap-core/types.js';
import { DEFAULT_DAP_REQUEST_TIMEOUT_MS, requestClockMs } from './dap-proxy-request-tracker.js';
import { DapRequestFailure, DapResponseError } from './dap-response-error.js';
import { THROWAWAY_RELEASE_TIMEOUT_MS } from './throwaway-release.js';
import { TASKKILL_TIMEOUT_MS } from './dap-proxy-adapter-manager.js';
import { disposeAdapterQuietly } from '../adapters/adapter-disposal.js';
import type { DecodeEvidence } from './ending-latch.js';
import { ErrorMessages, ProxyInitProgress } from '../utils/error-messages.js';
import { phaseOf } from '../session/endings/evidence.js';
import { adapterContext, launchConfigIsAttach, type ProxyConfig } from './proxy-config.js';
import type { BreakpointSyncResult, FunctionBreakpointSyncResult } from './dap-proxy-interfaces.js';
import { IPC_HEARTBEAT, IPC_HEARTBEAT_TICK, CHILD_RELEASE_COMMAND, DAP_REQUEST_NOTE, type DapRequestNoteMessage } from './dap-proxy-interfaces.js';
import { ChildProxyView, childReportedOf, forwardDapEvent, type IChildProxyView } from './child-proxy-view.js';
import {
  IDebugAdapter,
  AdapterLaunchBarrier,
  sanitizePayloadForLogging,
  describeDapEventBodyForLog,
  sanitizeStderr,
  getPolicyForLanguage,
  LineBuffer,
  DeadlineExpired,
  PARENT_GRACE_MS
} from '@debugmcp/shared';
import type { Deadline, HandshakeProxy } from '@debugmcp/shared';

/**
 * How one DAP request is bounded. `timeoutMs` alone is today's contract: the
 * worker's own timeout, and a parent backstop 5 s after it. With `deadline`
 * (`@debugmcp/shared`): the worker is given the time that remains (or `timeoutMs`,
 * whichever is less); nothing is sent once the deadline has passed; the
 * request keeps its pending entry until the deadline's backstop (the
 * deadline plus PARENT_GRACE_MS), so a worker answer inside the grace wins,
 * its timeout diagnostics included; at the backstop, or at once on a
 * cancellation from outside, the entry is removed and a later answer is
 * dropped. A child view's wait for its adoption is bounded by the same
 * deadline before the request is sent.
 */
export interface DapRequestOptions {
  /** Parent only. Never forwarded to the worker or adapter. */
  stepOwner?: StepOwner;
  /** Parent only. A bound read owns discovery and records acceptance before promise delivery. */
  boundRead?: {
    defer(effect: () => void): void;
    onAccepted(view: IProxyManager, acceptedSeq: number | undefined): void;
  };
  timeoutMs?: number;
  deadline?: Deadline;
}

/**
 * A child the debuggee started, as the worker reported it (the session tree,
 * issue #1081): held under `reportId` until the server adopts or releases it.
 */
export interface ChildReportedEvent {
  reportId: string;
  /** The adapter's identity for the process (debugpy: the pid). */
  targetId: string;
  /** The adapter's own label for the process (`Subprocess <pid>`). */
  name: string;
  /** The configuration the adapter delivered with the report, verbatim. */
  configuration: Record<string, unknown>;
}

/**
 * Events emitted by ProxyManager
 */
export interface ProxyManagerEvents {
  // DAP events
  'stopped': (threadId: number | undefined, reason: string, data?: DebugProtocol.StoppedEvent['body']) => void;
  'continued': (body?: DebugProtocol.ContinuedEvent['body']) => void;
  'terminated': () => void;
  'exited': (exitCode?: number) => void;
  'output': (body: DebugProtocol.OutputEvent['body']) => void;
  /** Deferred breakpoint verification / relocation pushed by the adapter (issue #236) */
  'breakpoint': (body: DebugProtocol.BreakpointEvent['body']) => void;

  // Proxy lifecycle events
  'initialized': () => void;
  'init-received': () => void;
  'error': (error: Error) => void;
  /**
   * Proxy or adapter teardown. `expected` is set on status-driven exits
   * (issue #258): true = the worker saw orderly debuggee termination first;
   * false = the adapter died or dropped the socket mid-run; undefined = the
   * proxy process itself exited (legacy path).
   */
  'exit': (code: number | null, signal?: string, expected?: boolean) => void;

  // Status events
  'adapter-configured': () => void;
  /** The adapter expects a separate program target to connect during this run (issue #1464) */
  'expects-program-target': () => void;
  /** A separate program target connected to the adapter during this run (issue #1464) */
  'program-target-connected': () => void;
  /** Adapter initialize response body captured by the worker (issue #243) */
  'adapter-capabilities': (capabilities: DebugProtocol.Capabilities) => void;
  /** Pre-launch setFunctionBreakpoints results from the worker (issue #302) */
  'function-breakpoints-synced': (results: FunctionBreakpointSyncResult[]) => void;
  /** Pre-launch setBreakpoints results from the worker (issue #439) */
  'breakpoints-synced': (results: BreakpointSyncResult[]) => void;
  /** An adapter answer the caller should see although the launch goes on (issue #746) */
  'adapter-notice': (note: string) => void;
  'dap-event': (event: string, body: unknown) => void;
  /**
   * A child the debuggee started, reported on this session's connection
   * (issue #1081). The listener adopts it through `createChildView` or
   * releases it; with no listener the manager releases it at once.
   */
  'child-reported': (report: ChildReportedEvent) => void;
}

/**
 * Interface for proxy managers.
 */
/**
 * The worker's pre-detach resume outcome (issue #763): whether the target
 * was continued ahead of a detaching disconnect, on which thread, and which
 * sender triggered it. Absent when no resume was called for. One shape with
 * the status message it comes from.
 */
/** Whether a failure message already names the endpoint a direct connection dialed (issue #1152): the exact port, not a longer one. */
function namesEndpoint(message: string, endpoint: { host: string; port: number }): boolean {
  const at = `${endpoint.host}:${endpoint.port}`;
  for (let index = message.indexOf(at); index !== -1; index = message.indexOf(at, index + 1)) {
    const next = message.charAt(index + at.length);
    if (next < '0' || next > '9') {
      return true;
    }
  }
  return false;
}

/** What the adapter did with a detaching disconnect (issue #1148), as the worker reported it. */
export type DetachResult = Omit<
  Extract<ProxyStatusMessage, { status: 'detach_result' }>,
  'type' | 'sessionId' | 'status' | 'data'
>;

export type PreDetachResume = Omit<
  Extract<ProxyStatusMessage, { status: 'pre_detach_resume' }>,
  'type' | 'sessionId' | 'status' | 'data'
>;

type StartFailure =
  | { kind: 'timeout'; seconds: number }
  | { kind: 'error'; error: Error }
  | { kind: 'terminated' }
  | { kind: 'exit'; code: number | null; signal?: string };

type StartConfig = Pick<ProxyConfig, 'launchConfig' | 'adapterCommand' | 'executablePath'>;

/** The carrier that wins the race to reject startup is not the cause. */
function startFailure(
  config: StartConfig, ending: DecodeEvidence | undefined, progress: ProxyInitProgress,
  failure: StartFailure, rawExit: RawExit | undefined, stopped: boolean, stderr: readonly string[]
): Error {
  const first = ending?.first;
  const exit = first?.kind === 'exited' ? first : ending?.exit;
  const direct = progress.directConnect;
  const attach = launchConfigIsAttach(config.launchConfig);
  const command = attach ? 'attach' : 'launch';
  const timeout = failure.kind === 'timeout';
  const error = failure.kind === 'error' ? failure.error : new Error();
  if (timeout) Object.assign(error, { initProgress: { ...progress } });

  const context = direct ? `[direct connect to ${direct.host}:${direct.port}; no adapter process was started]`
    : adapterContext(config, progress.adapterPid, rawExit?.kind === 'adapter-exit' ? rawExit.code : undefined);
  const after = exit?.code === undefined ? '' : `; exit code ${exit.code} was reported after.`;
  if (exit && ending && phaseOf({ first: ending.first, context: { start: ending.start } }) === 'ended') {
    const detail = exit.code === undefined ? 'without reporting an exit code' : `with code ${exit.code}`;
    error.message = `The program exited ${detail} before the ${command} was answered. ${context}`;
  } else if (first?.kind === 'start-refused') {
    error.message = `${first.message}${after} ${context}`;
  } else if (first?.kind === 'terminated' || failure.kind === 'terminated') {
    error.message = direct && attach && !after ? ErrorMessages.directConnectEndedDuringHandshake(direct, true)
      : `The debug adapter ended the session during the ${command} handshake${after || '.'} ${context}`;
  } else if (timeout) {
    error.message = ErrorMessages.proxyInitTimeout(failure.seconds, progress, attach);
  } else if (failure.kind === 'error') {
    if (direct && !namesEndpoint(error.message, direct)) {
      error.message += ` ${context}`;
    }
  } else {
    const { code, signal } = failure;
    if (direct && !signal && (code === null || code === 0) && !stopped) {
      error.message = ErrorMessages.directConnectEndedDuringHandshake(direct, false, attach);
      return error;
    }
    // Interrupted exits are emitted as null for loss classification.
    const workerCode = rawExit?.kind === 'worker-exit' ? rawExit.code : code;
    let errorMessage = `Proxy exited during initialization. Code: ${workerCode}, Signal: ${signal}`;
    if (direct) {
      errorMessage += ` ${context}`;
    }
    if (stderr.length > 0) {
      // Cap what gets embedded in the user-facing error — the full
      // buffer is already in the logs (issue #146).
      const lines = stderr.slice(-10);
      let text = lines.join('\n');
      if (text.length > 2000) {
        text = '…' + text.slice(-2000);
      }
      const label = stderr.length > lines.length
        ? ` (last ${lines.length} of ${stderr.length} lines)`
        : '';
      errorMessage += `\nStderr output${label}:\n${text}`;
    }
    error.message = errorMessage;
  }
  return error;
}

interface RawExit {
  kind: 'adapter-exit' | 'connection-closed' | 'worker-exit' | 'ipc-loss';
  code: number | null;
  signal?: string;
  expected?: boolean;
  interrupted: boolean;
}

export interface WorkerStopResult {
  kill?: 'accepted' | 'rejected' | 'threw';
  exitObserved: boolean;
}

export interface IProxyManager extends EventEmitter {
  rawExit?: RawExit;
  endingRecord?: import('../session/endings/evidence.js').EndingEvidence;
  receiveEnding?: (evidence: import('./ending-latch.js').DecodeEvidence, interrupted: boolean) => void;
  startStatus?: import('./ending-latch.js').StartStatus;
  /** Shared with this run's end record so a late exit can supply detail. */
  loss?: { note: string };
  start(config: ProxyConfig): Promise<void>;
  stop(): Promise<void | WorkerStopResult | import('./connection-end.js').ChildCloseResult>;
  sendDapRequest<T extends DebugProtocol.Response>(
    command: string,
    args?: unknown,
    options?: DapRequestOptions
  ): Promise<T>;
  isRunning(): boolean;
  /**
   * OS pid of the proxy worker this manager spawned (null before the first
   * successful spawn). Survives stop()/cleanup(), so callers can verify after
   * teardown that the worker actually died (issue #502).
   */
  getProxyPid(): number | null;
  getCurrentThreadId(): number | null;
  setCurrentThreadId(threadId: number): void;
  /**
   * The worker's pre-detach resume outcome (issue #763), recorded from its
   * 'pre_detach_resume' status; undefined when no resume was called for.
   */
  getPreDetachResume(): PreDetachResume | undefined;
  /**
   * What the adapter did with the detaching disconnect (issue #1148), from
   * the worker's 'detach_result' status: acknowledged (by its response, or by
   * `terminated` sent in reply) or not, and whether the program exited.
   * Undefined when no detaching disconnect was sent, or no report arrived.
   */
  getDetachResult(): DetachResult | undefined;
  /**
   * The adapter process's last stderr lines, as the worker reported them with
   * its terminal status or error report (issue #897); empty until then.
   * Survives stop()/cleanup() like getProxyPid, so a failure message built
   * after the teardown can still quote the adapter's last word.
   */
  getAdapterStderrTail(): readonly string[];
  /**
   * A proxy manager for a child session the worker behind this one serves
   * (the session tree, issue #1081): an IProxyManager over the same channel,
   * filtered to the child's id. Optional: only the real manager and its
   * views provide it.
   */
  createChildView?(childSessionId: string): IChildProxyView;

  // Typed event emitter methods
  on<K extends keyof ProxyManagerEvents>(
    event: K, 
    listener: ProxyManagerEvents[K]
  ): this;
  emit<K extends keyof ProxyManagerEvents>(
    event: K, 
    ...args: Parameters<ProxyManagerEvents[K]>
  ): boolean;
}

/** Fails to compile unless T is assignable to U. */
type AssertAssignable<T extends U, U> = T;

/**
 * Compile-time proof that IProxyManager still satisfies the four-member
 * contract AdapterPolicy.performHandshake is typed against.
 *
 * `@debugmcp/shared` cannot import this file, so HandshakeProxy is a
 * structural contract; `extends HandshakeProxy` is not available here because
 * EventEmitter declares an incompatible `removeListener` overload set
 * (TS2320). This assertion gives the same guarantee: a change to either side
 * fails HERE rather than silently at whichever policy call site notices first.
 */
type _IProxyManagerSatisfiesHandshakeProxy = AssertAssignable<IProxyManager, HandshakeProxy>;


interface ProxyRuntimeEnvironment {
  moduleUrl: string;
  cwd: () => string;
}

/** Internal construction options. Production uses the 30-second default;
 * resilience tests inject a shorter deadline so deterministic stalls do not
 * add 30 seconds apiece to the suite (issue #511). */
export interface ProxyManagerOptions {
  initializationTimeoutMs?: number;
}

/** Minimal emitter surface shared by IProxyProcess and its stderr stream. */
interface RemovableEmitter {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: string, listener: (...args: any[]) => void): unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  removeListener(event: string, listener: (...args: any[]) => void): unknown;
}

type WorkerStderrLevel = 'debug' | 'info' | 'warn' | 'error';

interface WorkerStderrLogState {
  level: WorkerStderrLevel;
}

function classifyWorkerStderrLine(line: string, state: WorkerStderrLogState): WorkerStderrLevel {
  const prefix = /^\s*\[(DEBUG|INFO|WARN|WARNING|ERROR)\](?:\s|$)/.exec(line);
  if (prefix) {
    const explicit = prefix[1];
    state.level = explicit === 'DEBUG'
      ? 'debug'
      : explicit === 'INFO'
        ? 'info'
        : explicit === 'WARN' || explicit === 'WARNING'
          ? 'warn'
          : 'error';
    return state.level;
  }

  // Node's own warning format self-identifies without the worker logger's
  // bracket prefix. Treat it as explicit warning context so its stack stays
  // out of the error channel.
  if (/^\(node:\d+\)\s+(?:\[[^\]]+\]\s+)?warning:/i.test(line)) {
    state.level = 'warn';
    return state.level;
  }

  // Pretty-printed objects and stack traces arrive as indented follow-up
  // lines. Keep them with the preceding diagnostic instead of promoting
  // every fragment to error. An unprefixed top-level line is a fresh error.
  if (/^\s/.test(line) || /^[}\])]+[,;]?$/.test(line.trim())) return state.level;
  state.level = 'error';
  return state.level;
}

const DEFAULT_RUNTIME_ENVIRONMENT: ProxyRuntimeEnvironment = {
  moduleUrl: import.meta.url,
  cwd: () => process.cwd()
};

export const DEFAULT_PROXY_INITIALIZATION_TIMEOUT_MS = 30000;

/**
 * The engine-wire funnel's "Not checked" note (issue #1487) on whatever
 * settles a request it sent unchecked: the answer's body, or the error.
 */
function withUncheckedBody(response: DebugProtocol.Response, unchecked: string | undefined): DebugProtocol.Response {
  if (unchecked === undefined || !response || typeof response !== 'object') return response;
  const body = (response.body ?? {}) as Record<string, unknown>;
  if (typeof body[ENGINE_GUARD_UNCHECKED_FIELD] === 'string') return response;
  return { ...response, body: { ...body, [ENGINE_GUARD_UNCHECKED_FIELD]: unchecked } };
}

function withUnchecked<E extends Error>(error: E, unchecked: string | undefined): E {
  if (unchecked !== undefined) Object.assign(error, { unchecked });
  return error;
}

/**
 * Concrete implementation of ProxyManager
 */
export class ProxyManager extends EventEmitter implements IProxyManager {
  private proxyProcess: IProxyProcess | null = null;
  // Worker OS pid, retained across cleanup() (which nulls proxyProcess) so
  // callers can verify after teardown that the worker actually died — the
  // leaked-worker case had no post-hoc handle at any layer (issue #502).
  private lastProxyPid: number | null = null;
  private sessionId: string | null = null;
  private currentThreadId: number | null = null;
  /** The worker's pre-detach resume outcome (issue #763), once reported. */
  private preDetachResume: PreDetachResume | undefined = undefined;
  private detachResult: DetachResult | undefined = undefined;
  private pendingDapRequests = new Map<string, {
    resolve: (response: DebugProtocol.Response) => void;
    reject: (error: Error) => void;
    command: string;
    threadId?: number;
    originAllStopped: boolean;
    read?: DapRequestOptions['boundRead'];
    /** The engine-wire funnel sent it unchecked (issue #1487): put on whatever settles it. */
    unchecked?: string;
    /** The session the request was sent for: the root's, or a child view's (issue #1081). */
    sessionId: string | null;
    /** Parent-side backstop timer; must be cleared wherever the entry settles (issue #420). */
    timer?: NodeJS.Timeout;
    /**
     * Under a deadline: removes the listener on the request's `abandoned`
     * signal (the deadline's backstop stands in for `timer`). Called wherever
     * the entry settles, beside clearing `timer`.
     */
    detach?: () => void;
    /**
     * Under a deadline: asks the deadline, on its clock, whether an answer
     * arriving now is still accepted. False means the deadline has just
     * abandoned the request (its entry is gone and its caller rejected).
     */
    held?: () => boolean;
  }>();
  /** The child sessions this worker also serves, by session id (the session tree, issue #1081). */
  private readonly childViews = new Map<string, IChildProxyView>();
  /** Child ids whose view was detached: their worker's late messages are dropped quietly. */
  private readonly detachedChildIds = new Set<string>();
  private isInitialized = false;
  // Never reset by cleanup(): stop() runs cleanup() before the process 'exit'
  // event arrives, so isInitialized alone cannot distinguish a genuine
  // pre-init death from the exit that follows every normal stop (issue #530)
  private everInitialized = false;
  private isStopped = false;
  /** Bounded wait for in-flight DAP requests to settle before stop() cancels them. */
  private stopDrainTimeoutMs = 1000;
  private resumeCommands: readonly string[] = [];
  /** Worker exit grace, including any adapter-specific child-release handshake. */
  private stopTimeoutMs = 5000;
  /**
   * Extra time the parent waits beyond the worker timeout so the
   * worker's own timeout (which produces the actionable error) fires first.
   */
  private dapParentMarginMs = 5000;
  private dapState: DAPSessionState | null = null;
  /** Whether this parent has already consumed a stopped event for this run. */
  private initializationStopSeen = false;
  private stderrBuffer: string[] = [];
  private lastExitDetails:
    | {
        code: number | null;
        signal: string | null;
        timestamp: number;
        capturedStderr: string[];
      }
    | undefined;
  private readonly runtimeEnv: ProxyRuntimeEnvironment;
  private readonly initializationTimeoutMs: number;
  private activeLaunchBarrier: AdapterLaunchBarrier | null = null;
  private activeLaunchBarrierRequestId: string | null = null;
  private proxyMessageCounter = 0;
  private exitEmitted = false;
  rawExit?: RawExit;
  endingRecord?: import('../session/endings/evidence.js').EndingEvidence;
  receiveEnding?: (evidence: import('./ending-latch.js').DecodeEvidence, interrupted: boolean) => void;
  startStatus?: import('./ending-latch.js').StartStatus;
  loss?: { note: string };
  private workerLoss?: { note: string };
  private stopPromise?: Promise<WorkerStopResult>;
  private stopSettled = false;
  /** See getAdapterStderrTail (issue #897). Distinct from stderrBuffer, the worker's own stderr. */
  private adapterStderrTail: readonly string[] = [];
  /**
   * How far worker-side initialization got, from the worker's progress
   * statuses (adapter_spawned / dap_handshake_stage). Read only when the init
   * deadline fires, to say what actually stalled instead of blaming adapter
   * installation (issue #493).
   */
  private readonly handshakeRequests: string[] = [];
  private startEnding?: DecodeEvidence;
  private initProgress: ProxyInitProgress = { transportConnected: false };
  /**
   * Listeners installed on the proxy process (and its stderr stream) by
   * setupEventHandlers, tracked so a failed start() can detach them — a stale
   * process driving handleProxyExit after start() already rejected would fire
   * rejections with nobody listening (issue #420).
   */
  private trackedProxyListeners: Array<{
    emitter: RemovableEmitter;
    event: string;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    listener: (...args: any[]) => void;
  }> = [];

  constructor(
    private adapter: IDebugAdapter | null,  // Optional adapter for language-agnostic support
    private proxyProcessLauncher: IProxyProcessLauncher,
    private fileSystem: IFileSystem,
    private logger: ILogger,
    runtimeEnv: ProxyRuntimeEnvironment = DEFAULT_RUNTIME_ENVIRONMENT,
    options: ProxyManagerOptions = {}
  ) {
    super();
    this.runtimeEnv = runtimeEnv;
    this.initializationTimeoutMs =
      typeof options.initializationTimeoutMs === 'number' &&
      Number.isFinite(options.initializationTimeoutMs) &&
      options.initializationTimeoutMs > 0
        ? options.initializationTimeoutMs
        : DEFAULT_PROXY_INITIALIZATION_TIMEOUT_MS;
    // Safety handler: prevents Node.js from throwing when 'error' is emitted
    // after all named listeners have been removed (e.g., late IPC messages from
    // a child process that hasn't fully exited yet).
    this.on('error', () => {});
  }

  async start(config: ProxyConfig): Promise<void> {
    if (this.proxyProcess) {
      throw new Error('Proxy already running');
    }
    // One `exit` per worker: the latch is reset here, for the worker about to
    // be spawned, and nowhere else. Resetting it in cleanup() let a closure
    // status (adapter_exited, dap_connection_closed, terminated) emit `exit`,
    // stop() clear the latch, and the held raw exit delivered afterwards
    // (issue #729's drain) emit it a second time on a manager the session had
    // already discarded (issue #735).
    this.exitEmitted = false;
    this.rawExit = undefined;
    this.handshakeRequests.length = 0;
    this.startEnding = undefined;
    this.startStatus = 'not-sent';
    this.loss = this.workerLoss = undefined;
    this.stopPromise = undefined;
    this.stopSettled = false;

    this.sessionId = config.sessionId;
    // A js-debug release can need its full attach deadline before the worker
    // disconnects the root. Reserve cleanup time after release, adding the
    // Windows tree-kill allowance when the worker reports a spawned adapter.
    const policy = getPolicyForLanguage(config.language);
    this.resumeCommands = policy.liveUpdate?.resumeCommands ?? [];
    this.stopTimeoutMs = policy.childAdoption?.releaseLever === 'throwaway-attach'
      ? THROWAWAY_RELEASE_TIMEOUT_MS + 5000
      : 5000;
    this.isStopped = false;
    this.lastProxyPid = null;
    this.adapterStderrTail = [];
    // The init progress describes the worker this start() launches.
    this.initProgress = { transportConnected: false };
    // The latch tracks the process this start() launches (issue #530)
    this.everInitialized = false;
    this.lastExitDetails = undefined;
    this.initializationStopSeen = false;

    // Initialize functional core state
    this.dapState = createInitialState(config.sessionId);
    
    const { executablePath, proxyScriptPath, env } = await this.prepareSpawnContext(config);
    this.checkStarting();

    this.logger.info(`[ProxyManager] Spawning proxy for session ${config.sessionId}. Path: ${proxyScriptPath}`);
    
    try {
      this.proxyProcess = this.proxyProcessLauncher.launchProxy(
        proxyScriptPath,
        config.sessionId,
        env
      );
    } catch (error) {
      this.logger.error(`[ProxyManager] Failed to spawn proxy:`, error);
      throw error;
    }

    if (!this.proxyProcess || typeof this.proxyProcess.pid === 'undefined') {
      // Clear the handle so this manager is not permanently stuck on the
      // 'Proxy already running' guard above (issue #420).
      this.proxyProcess = null;
      throw new Error('Proxy process is invalid or PID is missing');
    }

    this.lastProxyPid = this.proxyProcess.pid ?? null;
    this.logger.info(`[ProxyManager] Proxy spawned with PID: ${this.proxyProcess.pid}`);

    // Set up event handlers
    this.setupEventHandlers();

    // Wait a brief moment for the process to start before sending init
    await new Promise(resolve => setTimeout(resolve, 50));

    // Send initialization command with retry logic
    const initCommand = {
      cmd: 'init',
      sessionId: config.sessionId,
      language: config.language,
      executablePath: executablePath,  // Using resolved executable path
      adapterHost: config.adapterHost,
      adapterPort: config.adapterPort,
      logDir: config.logDir,
      scriptPath: config.scriptPath,
      scriptArgs: config.scriptArgs,
      stopOnEntry: config.stopOnEntry,
      justMyCode: config.justMyCode,
      initialBreakpoints: config.initialBreakpoints,
      initialFunctionBreakpoints: config.initialFunctionBreakpoints,
      debuggerOff: config.debuggerOff,
      logLevel: config.logLevel,
      breakOnExceptions: config.breakOnExceptions,
      // The deadline this start() is held to; the worker's DAP connect window
      // in spawn mode ends just after it, not before (issue #963).
      initializationTimeoutMs: this.initializationTimeoutMs,
      launchConfig: config.launchConfig,
      backendVersion: config.backendVersion,
      // Pass adapter command info for language-agnostic adapter spawning
      adapterCommand: config.adapterCommand
    };

    // Debug log the command being sent
    this.logger.info(`[ProxyManager] Sending init command with adapterCommand:`, {
      hasAdapterCommand: !!config.adapterCommand,
      adapterCommand: config.adapterCommand ? {
        command: config.adapterCommand.command,
        args: config.adapterCommand.args,
        hasEnv: !!config.adapterCommand.env
      } : null
    });

    // From here on, any failure must detach the listeners just installed on
    // the proxy process: start()'s caller discards this manager on failure,
    // and a stale process handle still wired to handleProxyExit would reject
    // pending requests into a void (issue #420).
    try {
      await this.startInitializationSequence(initCommand);
    } catch (error) {
      this.detachProxyEventHandlers();
      throw error;
    }
  }

  /** Send init (with retry) and await readiness; extracted so start() can detach on any failure. */
  private async startInitializationSequence(initCommand: StartConfig): Promise<void> {
    // Send init command with retry logic
    await this.sendInitWithRetry(initCommand);

    // Wait for initialization
    return new Promise((resolve, reject) => {
      const fail = (failure: StartFailure) => {
        cleanup();
        reject(startFailure(initCommand, this.startEnding, this.initProgress, failure,
          this.rawExit, this.isStopped, this.stderrBuffer));
      };
      const timeout = setTimeout(() => fail({ kind: 'timeout', seconds: this.initializationTimeoutMs / 1000 }),
        this.initializationTimeoutMs);
      const handleTerminated = () => fail({ kind: 'terminated' });
      const cleanup = () => {
        clearTimeout(timeout);
        this.removeListener('initialized', handleInitialized);
        this.removeListener('error', handleError);
        this.removeListener('exit', handleExit);
        this.removeListener('terminated', handleTerminated);
      };

      const handleInitialized = () => {
        this.isInitialized = true;
        this.everInitialized = true;
        cleanup();
        resolve();
      };

      const handleError = (error: Error) => fail({ kind: 'error', error });
      const handleExit = (code: number | null, signal?: string) => fail({ kind: 'exit', code, signal });

      this.once('initialized', handleInitialized);
      this.once('error', handleError);
      this.once('exit', handleExit);
      this.on('terminated', handleTerminated);
    });
  }

  stop(): Promise<WorkerStopResult> {
    if (this.endingRecord) this.endingRecord.stopRequested ??= true;
    if (this.stopPromise) return this.stopPromise;
    // Publish before fanWorkerExit can synchronously re-enter stop().
    let resolve!: (stop: Promise<WorkerStopResult>) => void;
    this.stopPromise = new Promise<WorkerStopResult>(done => { resolve = done; });
    resolve(this.stopWorker().finally(() => {
      this.stopSettled = true;
      this.childViews.clear();
    }));
    return this.stopPromise;
  }

  private async stopWorker(): Promise<WorkerStopResult> {
    // The session tree (issue #1081): a child view still attached when the
    // worker goes down deliberately learns of it as an expected exit.
    const result: WorkerStopResult = { exitObserved: false };
    this.fanWorkerExit(null, undefined, true);
    if (!this.proxyProcess) {
      // No proxy process, but still dispose adapter to release instance slot
      this.cleanup();
      result.exitObserved = this.rawExit?.kind === 'worker-exit';
      return result;
    }

    this.logger.info(`[ProxyManager] Stopping proxy for session ${this.sessionId}`);

    // Give in-flight DAP requests a bounded window to settle before we stop
    // processing messages and cancel them. On natural termination the DAP
    // 'terminated' event often races ahead of the final continue/step
    // response, which is typically already in the IPC pipe — cancelling
    // immediately would turn a successful operation into an error
    // (issue #122 follow-up; observed with js-debug in container e2e).
    await this.drainPendingDapRequests(this.stopDrainTimeoutMs);

    // Cleanup may have cleared the process handle during the drain.
    const ending = this.endingRecord;
    const process = this.proxyProcess;
    if (!process) {
      this.isStopped = true;
      this.cleanup();
      result.exitObserved = this.rawExit?.kind === 'worker-exit';
      return result;
    }

    // From here until settlement, accept only evidence and output.
    this.isStopped = true;
    const sessionIdSnapshot = this.sessionId;

    // Cleanup (cancels whatever is still pending after the drain)
    this.cleanup();

    // Gate on actual exit evidence, not ChildProcess.killed — Node latches
    // .killed when any signal is *delivered*, not when the process dies, so a
    // prior kill() made both the terminate send and the SIGKILL escalation
    // silent no-ops against a still-live worker (issue #502).
    const hasExited = () => process.exitCode != null || process.signalCode != null;

    // Send terminate command if process is still running
    try {
      if (!hasExited()) {
        process.send({ cmd: 'terminate', sessionId: sessionIdSnapshot });
      }
    } catch (error) {
      this.logger.error(`[ProxyManager] Error sending terminate command:`, error);
    }

    // Wait for graceful exit or force kill after timeout
    return new Promise((resolve) => {
      const onExit = () => {
        result.exitObserved = true;
        clearTimeout(timeout);
        resolve(result);
      };

      const timeout = setTimeout(() => {
        this.logger.warn(
          `[ProxyManager] Timeout waiting for proxy exit. Force killing pid ${this.lastProxyPid ?? 'unknown'}.`
        );
        if (!hasExited()) {
          let message: string | undefined;
          try {
            const accepted = process.kill('SIGKILL');
            if (!accepted && 'killError' in process && typeof process.killError === 'string') message = process.killError;
            // The process wrapper refuses to signal a PID whose exit is
            // still held for the IPC drain. No signal was attempted then.
            if (accepted || message || (!process.hasExited && !hasExited())) {
              result.kill = accepted ? 'accepted' : message ? 'threw' : 'rejected';
            }
          } catch (error) {
            result.kill = 'threw';
            message = String(error);
          }
          if (result.kill) ending?.recordAct({ kind: 'kill', outcome: result.kill, ...(message && { message }) });
        }
        result.exitObserved ||= hasExited() || !!process.hasExited;
        if (result.exitObserved && ending && !ending.details.some(d => d.kind === 'worker-exit') && ending.first?.kind !== 'worker-exit') {
          ending.observe({ kind: 'worker-exit', expected: true });
        }
        // Detach the once-listener: it never fired, and leaving it would
        // accumulate a dead handler on the process object (issue #420).
        process.removeListener('exit', onExit);
        resolve(result);
      }, this.stopTimeoutMs);

      process.once('exit', onExit);

      // If already exited, resolve immediately
      if (hasExited()) {
        result.exitObserved = true;
        clearTimeout(timeout);
        process.removeListener('exit', onExit);
        resolve(result);
      }
    });
  }

  /**
   * Wait (bounded) for in-flight DAP requests to settle. While draining,
   * isStopped is still false, so responses already in the IPC pipe are
   * processed normally and resolve their pending promises — the common case
   * completes within one poll interval. Requests still pending at the
   * deadline are cancelled by the caller via cleanup().
   */
  private async drainPendingDapRequests(timeoutMs: number, pollIntervalMs = 20): Promise<void> {
    if (this.pendingDapRequests.size === 0) {
      return;
    }
    this.logger.debug(
      `[ProxyManager] Draining ${this.pendingDapRequests.size} in-flight DAP request(s) before stop (max ${timeoutMs}ms)`
    );
    const deadline = Date.now() + timeoutMs;
    while (this.pendingDapRequests.size > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }
    if (this.pendingDapRequests.size > 0) {
      this.logger.warn(
        `[ProxyManager] ${this.pendingDapRequests.size} DAP request(s) still pending after ${timeoutMs}ms drain; cancelling`
      );
    }
  }

  async sendDapRequest<T extends DebugProtocol.Response>(
    command: string,
    args?: unknown,
    options?: DapRequestOptions
  ): Promise<T> {
    const record = command === 'disconnect' ? this.endingRecord : undefined;
    const kind = (args as { terminateDebuggee?: boolean })?.terminateDebuggee === false ? 'detach' : 'terminate-disconnect';
    record?.recordAct({ kind, outcome: 'sent' });
    const refusedLocally = record && (this.loss || !this.proxyProcess || !this.isInitialized || this.proxyProcess.killed);
    const pending = this.sendDapRequestAs<T>(this.sessionId, command, args, options);
    if (!refusedLocally && (command !== 'disconnect' || kind !== 'detach')) return pending;
    return pending.catch(async error => {
      if (refusedLocally) {
        record.recordAct({ kind, outcome: 'not-sent', written: false, message: String(error) });
      } else if (error instanceof DapRequestFailure && error.kind === 'shutdown' && this.stopPromise) {
        // Cleanup cancelled the session request, but the worker may still
        // receive a response (including a refusal) before its socket closes.
        // Keep the cancellation and let releaseAttachedTarget read the final
        // detach_result after the already-running stop drains worker IPC.
        if (record) record.disconnectCancellation = error.message;
        // T only calls for waiting. The worker checks the physical match.
        // Other teardown paths retain the original cancellation reason.
        if (record?.first?.kind === 'terminated' || record?.details.some(fact => fact.kind === 'terminated')) {
          await this.stopPromise.catch(() => {});
        }
      }
      throw error;
    });
  }

  /**
   * Send a DAP command on a session's envelope (the session tree, issue
   * #1081): the root's own, or an adopted child's, whose connection lives in
   * the same worker. The launch barrier and the functional core's pending
   * mirror are the root's alone; the request/response correlation is shared.
   *
   * Not async itself: without a deadline it hands back the dispatch's own
   * promise, so a request settles on the same microtask turn as it did
   * before deadlines existed. Every throw is inside an async body, so a
   * caller that chains `.catch` on the call still sees every failure.
   */
  sendDapRequestAs<T extends DebugProtocol.Response>(
    sessionId: string | null,
    command: string,
    args?: unknown,
    options?: DapRequestOptions
  ): Promise<T> {
    const view = sessionId === this.sessionId ? this : this.childViews.get(sessionId ?? '');
    if (view?.loss) return Promise.reject(new Error(view.loss.note));
    const deadline = options?.deadline;
    if (deadline) {
      return this.sendUnderDeadline<T>(sessionId, command, args, deadline, options?.timeoutMs, options);
    }
    return this.dispatchDapRequest<T>(sessionId, command, args, options?.timeoutMs, options);
  }

  /**
   * Under a deadline: the deadline decides whether the command goes out at
   * all, gives the worker the time that remains, and abandons the entry at
   * its backstop or on a cancellation from outside. Whether a response that
   * arrives is still held is asked of the deadline before the response
   * touches anything (handleProxyMessage).
   */
  private async sendUnderDeadline<T extends DebugProtocol.Response>(
    sessionId: string | null,
    command: string,
    args: unknown,
    deadline: Deadline,
    requestedTimeoutMs: number | undefined,
    request?: DapRequestOptions
  ): Promise<T> {
    if (!this.proxyProcess || !this.isInitialized) {
      throw new Error('Proxy not initialized');
    }
    // Anchor the IPC budget at admission, before any synchronous setup
    // can spend the remaining time sampled by Deadline.request.
    const sentAtMs = requestClockMs();
    try {
      return await deadline.request<T>((remainingMs, abandoned, held) =>
        this.dispatchDapRequest<T>(
          sessionId,
          command,
          args,
          requestedTimeoutMs !== undefined ? Math.min(requestedTimeoutMs, remainingMs) : remainingMs,
          request,
          { abandoned, held, sentAtMs }
        )
      );
    } catch (error) {
      if (error instanceof DeadlineExpired && error.why === 'backstop') {
        throw new Error(ErrorMessages.dapRequestNoAnswerWithin(command, deadline.budgetMs, PARENT_GRACE_MS), { cause: error });
      }
      throw error;
    }
  }

  /**
   * One DAP command to the worker. Without `within` it is bounded as it
   * always was: the worker's timeout, and a parent timer `dapParentMarginMs`
   * after it. With `within` (a deadline's request), the deadline's backstop
   * stands in for the parent timer: the abandonment signal's abort removes
   * the pending entry, or ends the launch barrier's wait, and rejects; and a
   * cancellation that arrives while the command is being set up (from a
   * barrier's own callback) sends nothing.
   */
  private async dispatchDapRequest<T extends DebugProtocol.Response>(
    sessionId: string | null,
    command: string,
    args: unknown,
    timeoutMs: number | undefined,
    request?: DapRequestOptions,
    within?: { abandoned: AbortSignal; held: () => boolean; sentAtMs: number }
  ): Promise<T> {
    if (!this.proxyProcess || !this.isInitialized) {
      throw new Error('Proxy not initialized');
    }
    const sentAtMs = within?.sentAtMs ?? requestClockMs();
    const abandoned = within?.abandoned;
    const options = timeoutMs !== undefined ? { timeoutMs } : undefined;
    const forRoot = sessionId === this.sessionId;
    const barrier = forRoot ? this.adapter?.createLaunchBarrier?.(command, args) : undefined;
    const requestId = uuidv4();
    const view = forRoot ? this : this.childViews.get(sessionId ?? '');
    const originAllStopped = movement(command) && !!view && stopOrder(view).originAllStopped;
    const threadId = (args as { threadId?: number } | undefined)?.threadId;
    const commandToSend = {
      ...(originAllStopped && { originAllStopped }),
      cmd: 'dap',
      sentAtMs,
      sessionId,
      requestId,
      dapCommand: command,
      dapArgs: args,
      // Conditional so the key is truly absent (not undefined) in IPC payloads
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {})
    };

    const send = () => {
      if (view && (movement(command) || ['restart', 'goto', 'disconnect', 'terminate'].includes(command) ||
          this.resumeCommands.includes(command))) {
        stopOrder(view).dispatch(command, threadId, originAllStopped, request?.stepOwner);
      } else if (view && command === 'pause') {
        stopOrder(view).interruptStep();
      }
      this.sendCommand(commandToSend);
    };

    if (barrier && !barrier.awaitResponse) {
      this.logger.info(
        `[ProxyManager] Sending DAP command with adapter barrier (fire-and-forget): ${command}, requestId: ${requestId}`
      );
      this.setActiveLaunchBarrier(barrier, requestId);
      barrier.onRequestSent(requestId);

      // The barrier's readiness is this command's answer. Under a deadline its
      // wait ends where a pending entry's would: at the backstop, or at once
      // on a cancellation. Disposing the barrier settles the wait (its
      // contract), and the deadline has answered the caller already.
      const onAbandoned = (): void => this.clearActiveLaunchBarrier(barrier);
      abandoned?.addEventListener('abort', onAbandoned, { once: true });
      if (within && !within.held()) {
        // Abandoned while being set up: the command does not go out. This
        // runs inside the deadline's send, where its abandonment signal is
        // not delivered yet, so the deadline is asked.
        abandoned?.removeEventListener('abort', onAbandoned);
        this.clearActiveLaunchBarrier(barrier);
        throw new Error(`'${command}' was abandoned before it was sent`);
      }

      try {
        send();
      } catch (error) {
        abandoned?.removeEventListener('abort', onAbandoned);
        this.clearActiveLaunchBarrier(barrier);
        throw error;
      }

      try {
        await barrier.waitUntilReady();
        return {} as T;
      } finally {
        abandoned?.removeEventListener('abort', onAbandoned);
        this.clearActiveLaunchBarrier(barrier);
      }
    }

    this.logger.info(`[ProxyManager] Sending DAP command: ${command}, requestId: ${requestId}`);
    if (barrier) {
      this.setActiveLaunchBarrier(barrier, requestId);
      barrier.onRequestSent(requestId);
    }

    return new Promise<T>((resolve, reject) => {
      // The one removal of both records of this request (and of the launch
      // barrier it carries), on every path that ends it here.
      const removeEntry = (): void => {
        this.pendingDapRequests.delete(requestId);
        if (this.dapState) {
          this.dapState = removePendingRequest(this.dapState, requestId);
        }
        if (this.activeLaunchBarrier && this.activeLaunchBarrierRequestId === requestId) {
          this.clearActiveLaunchBarrier();
        }
      };
      let timer: NodeJS.Timeout | undefined;
      let detach: (() => void) | undefined;
      if (abandoned) {
        // A deadline's request: its backstop (or a cancellation) abandons the
        // entry; the deadline has already answered the caller by then.
        const onAbandoned = (): void => {
          if (this.pendingDapRequests.has(requestId)) {
            removeEntry();
            reject(abandoned.reason instanceof Error ? abandoned.reason : new Error(String(abandoned.reason)));
          }
        };
        abandoned.addEventListener('abort', onAbandoned, { once: true });
        detach = () => abandoned.removeEventListener('abort', onAbandoned);
      } else {
        // Timeout handler. The worker timeout (timeoutMs, default 30s)
        // fires first and produces the actionable error; this parent timer is a
        // backstop that only fires if the worker never responds at all. The
        // handle is stored on the pending entry and cleared wherever the entry
        // settles — a fired-but-uncleared backstop would otherwise reject with
        // nobody listening long after the caller has moved on (issue #420).
        const effectiveTimeoutMs =
          (options?.timeoutMs ?? DEFAULT_DAP_REQUEST_TIMEOUT_MS) + this.dapParentMarginMs;
        timer = setTimeout(() => {
          const entry = this.pendingDapRequests.get(requestId);
          if (entry) {
            removeEntry();
            reject(withUnchecked(
              new DapRequestFailure('backstop', ErrorMessages.dapRequestTimeout(command, Math.round(effectiveTimeoutMs / 1000))),
              entry.unchecked
            ));
          }
        }, effectiveTimeoutMs);
        timer.unref?.();
      }

      this.pendingDapRequests.set(requestId, {
        resolve: resolve as (value: DebugProtocol.Response) => void,
        reject,
        command,
        originAllStopped,
        read: request?.boundRead,
        threadId,
        sessionId,
        timer,
        detach,
        held: within?.held
      });

      // Mirror into functional core for observability (seq is placeholder; ProxyManager remains authoritative)
      if (forRoot && this.dapState) {
        this.dapState = addPendingRequest(this.dapState, {
          requestId,
          command,
          seq: 0,
          timestamp: Date.now()
        });
      }

      if (within && !within.held()) {
        // Abandoned while being set up (a barrier's callback cancelled the
        // deadline): the command does not go out, and nothing of it stays.
        // Asked of the deadline: inside its send the abandonment signal is
        // not delivered yet.
        detach?.();
        removeEntry();
        reject(new Error(`'${command}' was abandoned before it was sent`));
        return;
      }

      try {
        send();
      } catch (error) {
        if (timer) clearTimeout(timer);
        detach?.();
        removeEntry();
        if (barrier) {
          this.clearActiveLaunchBarrier(barrier);
        }
        reject(error);
      }
    });
  }

  isRunning(): boolean {
    // Actual-exit evidence, not .killed: a delivered signal latches .killed
    // while the process may still be alive (issue #502). Loose null checks:
    // test doubles may leave signalCode undefined.
    return (
      this.proxyProcess !== null &&
      this.proxyProcess.exitCode == null &&
      this.proxyProcess.signalCode == null
    );
  }

  getProxyPid(): number | null {
    return this.lastProxyPid;
  }

  // ----- the session tree (issue #1081) -----

  createChildView(childSessionId: string): IChildProxyView {
    const view = new ChildProxyView(this, childSessionId, this.logger);
    this.childViews.set(childSessionId, view);
    this.detachedChildIds.delete(childSessionId);
    return view;
  }

  /** Forget a child's view (its connection is closed or gone); its late messages are then dropped quietly. */
  detachChildView(childSessionId: string): void {
    if (this.childViews.delete(childSessionId)) {
      this.detachedChildIds.add(childSessionId);
    }
  }

  /**
   * Release a reported child the server will not adopt: the worker answers
   * the adapter's request `success: false` and the child runs undebugged.
   */
  releaseReportedChild(connectionSessionId: string, reportId: string, reason: string): void {
    this.sendDapRequestAs(connectionSessionId, CHILD_RELEASE_COMMAND, { reportId, reason }, { timeoutMs: 5000 }).catch((error) => {
      this.logger.warn(
        `[ProxyManager] Releasing reported child ${reportId} failed: ${error instanceof Error ? error.message : String(error)}`
      );
    });
  }

  private handleChildReported(message: Extract<ProxyStatusMessage, { status: 'child_reported' }>): void {
    const report = childReportedOf(message);
    this.logger.info(`[ProxyManager] Child reported on session ${message.sessionId}: ${report.name} (${report.targetId})`);
    if (this.listenerCount('child-reported') > 0) {
      this.emit('child-reported', report);
    } else {
      // A report nobody adopts is released at once: an acked-but-never-attached
      // child stays parked forever (docs/python/spike-notes-subprocess.md).
      this.releaseReportedChild(message.sessionId, report.reportId, 'no child-session adopter on the server');
    }
  }

  /** The worker is gone or going: every child view learns of it once. */
  private fanWorkerExit(code: number | null, signal?: string, expected?: boolean): void {
    for (const view of this.childViews.values()) {
      view.onWorkerExit(code, signal, expected);
    }
  }

  getCurrentThreadId(): number | null {
    return this.currentThreadId;
  }

  getPreDetachResume(): PreDetachResume | undefined {
    return this.preDetachResume;
  }

  getDetachResult(): DetachResult | undefined {
    return this.detachResult;
  }

  getAdapterStderrTail(): readonly string[] {
    return this.adapterStderrTail;
  }

  setCurrentThreadId(threadId: number): void {
    this.currentThreadId = threadId;
  }

  private checkStarting(): void {
    if (this.stopPromise) throw new Error('The session was closed while starting.');
  }

  private async prepareSpawnContext(config: ProxyConfig): Promise<{
    executablePath: string;
    proxyScriptPath: string;
    env: Record<string, string>;
  }> {
    let executablePath = config.executablePath;

    // Direct-connect attach spawns no local adapter or debuggee process, so the
    // local toolchain is not required — skip environment probing (issue #331).
    const isDirectConnectAttach =
      config.attachMode === true && this.adapter?.usesDirectConnectForAttach?.() === true;

    if (this.adapter && !isDirectConnectAttach) {
      // Validate the interpreter the user configured (if any) rather than an auto-detected one,
      // so a venv that has debugpy is not rejected because the system Python lacks it (issue #106).
      const validation = await this.adapter.validateEnvironment(executablePath);
      this.checkStarting();
      if (!validation.valid) {
        throw new Error(
          `Invalid environment for ${this.adapter.language}: ${validation.errors[0].message}`
        );
      }

      if (!executablePath) {
        executablePath = await this.adapter.resolveExecutablePath();
        this.checkStarting();
        this.logger.info(`[ProxyManager] Adapter resolved executable path: ${executablePath}`);
      }
    } else if (isDirectConnectAttach && !executablePath) {
      // Nominal, unverified name — connect mode never spawns it
      executablePath = this.adapter?.getDefaultExecutableName?.() ?? config.language;
    } else if (!executablePath) {
      throw new Error('No executable path provided and no adapter available to resolve it');
    }

    const proxyScriptPath = await this.findProxyScript();
    this.checkStarting();

    if (!executablePath) {
      throw new Error('Executable path could not be determined after validation');
    }

    const env = this.cloneProcessEnv();

    return {
      executablePath,
      proxyScriptPath,
      env
    };
  }

  private cloneProcessEnv(): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) {
        env[key] = value;
      }
    }
    return env;
  }

  private async findProxyScript(): Promise<string> {
    const modulePath = fileURLToPath(this.runtimeEnv.moduleUrl);
    const moduleDir = path.dirname(modulePath);
    const dirParts = moduleDir.split(path.sep);
    const cwd = this.runtimeEnv.cwd();
    const lastPart = dirParts[dirParts.length - 1];
    const secondLast = dirParts[dirParts.length - 2];

    let distPath: string;
    if (lastPart === 'dist') {
      distPath = path.join(moduleDir, 'proxy', 'proxy-bootstrap.js');
    } else if (lastPart === 'proxy' && secondLast === 'dist') {
      distPath = path.join(moduleDir, 'proxy-bootstrap.js');
    } else {
      // Fallback to development layout
      distPath = path.resolve(moduleDir, '../../dist/proxy/proxy-bootstrap.js');
    }

    this.logger.info(`[ProxyManager] Checking for proxy script at: ${distPath}`);

    const exists = await this.fileSystem.pathExists(distPath);
    this.checkStarting();
    if (!exists) {
      throw new Error(
        `Bootstrap worker script not found at: ${distPath}\n` +
        `Module directory: ${moduleDir}\n` +
        `Current working directory: ${cwd}\n` +
        `This usually means:\n` +
        `  1. You need to run 'npm run build' first\n` +
        `  2. The build failed to copy proxy files\n` +
        `  3. The TypeScript compilation structure is unexpected`
      );
    }

    return distPath;
  }

  private async sendInitWithRetry(initCommand: object): Promise<void> {
    const maxRetries = 5;
    const delays = [500, 1000, 2000, 4000, 8000]; // More generous backoff for Windows CI
    let lastError: Error | undefined;

    // Latch the ack for the whole retry sequence (issue #512): the worker
    // acks exactly once, and on a slow boot (>500ms — inspected or heavily
    // loaded host) that ack lands between attempt windows. A per-attempt
    // listener silently drops it, and every remaining retry then fails against
    // a process that already did its job.
    let acked = false;
    const onAck = () => {
      acked = true;
    };
    this.on('init-received', onAck);

    // Wait up to ms, ending early (true) the moment the ack arrives — or
    // immediately when it was already latched by the long-lived listener
    const waitForAck = (ms: number): Promise<boolean> =>
      new Promise<boolean>((resolve) => {
        if (acked) {
          resolve(true);
          return;
        }
        let settled = false;
        const settle = (value: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          this.removeListener('init-received', onAckNow);
          resolve(value);
        };
        const onAckNow = () => settle(true);
        this.on('init-received', onAckNow);
        const timer = setTimeout(() => settle(false), ms);
      });

    // Attempts actually made, for the failure message: a fast-fail on a dead
    // worker must not report the full retry budget as spent (issue #517)
    let attemptsMade = 0;
    let failedFast = false;

    try {
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        if (acked) {
          this.logger.info(`[ProxyManager] Init command acknowledged before attempt ${attempt + 1}`);
          return;
        }
        const timeoutMs = delays[Math.min(attempt, delays.length - 1)];
        attemptsMade = attempt + 1;

        let sendFailed = false;
        try {
          this.sendCommand(initCommand);
        } catch (error) {
          lastError = error as Error;
          sendFailed = true;
          this.logger.warn(
            `[ProxyManager] Error sending init on attempt ${attempt + 1}: ${lastError.message}`
          );
          // Once the worker has exited without acking, no ack can arrive —
          // fail fast with the detailed exit message instead of burning the
          // remaining retries against a process that is gone (issue #512)
          if (this.lastExitDetails) {
            failedFast = true;
            break;
          }
        }

        // A failed send delivered nothing to wait for; an earlier attempt's
        // late ack is still caught by the latch during the backoff below
        if (!sendFailed) {
          if (await waitForAck(timeoutMs)) {
            this.logger.info(`[ProxyManager] Init command acknowledged on attempt ${attempt + 1}`);
            return;
          }

          this.logger.warn(
            `[ProxyManager] Init not acknowledged, attempt ${attempt + 1}/${maxRetries + 1}`
          );
        }

        if (attempt < maxRetries) {
          const waitMs = delays[Math.min(attempt, delays.length - 1)];
          if (await waitForAck(waitMs)) {
            this.logger.info(
              `[ProxyManager] Init command acknowledged during backoff after attempt ${attempt + 1}`
            );
            return;
          }
        }
      }
    } finally {
      this.removeListener('init-received', onAck);
    }

    // Report the attempts actually made: "after 6 attempts" on a launch that
    // fast-failed on attempt 2 misreads how long the launch spent trying
    // (issue #517)
    const attemptSummary = failedFast
      ? `after ${attemptsMade} attempt${attemptsMade === 1 ? '' : 's'} (proxy exited; further retries skipped)`
      : `after ${attemptsMade} attempts`;
    let detailMessage = `Failed to initialize proxy ${attemptSummary}. ${
      lastError ? `Last error: ${lastError.message}` : 'Init command not acknowledged'
    }`;

    if (this.lastExitDetails) {
      const { code, signal, capturedStderr } = this.lastExitDetails;
      const stderrSnippet = capturedStderr.length
        ? capturedStderr.slice(-10).join('\n')
        : '<<no stderr captured>>';
      detailMessage += ` Proxy exit details -> code=${code} signal=${signal} stderr:\n${stderrSnippet}`;
    }

    throw new Error(detailMessage);
  }

  private sendCommand(command: object): void {
    if (!this.proxyProcess || this.proxyProcess.killed) {
      if (this.lastExitDetails) {
        this.logger.error(
          `[ProxyManager] Attempted to send command after proxy unavailable. Last exit -> code=${this.lastExitDetails.code} signal=${this.lastExitDetails.signal}`,
          this.lastExitDetails.capturedStderr
        );
      } else {
        this.logger.error('[ProxyManager] Attempted to send command but proxy process is not available (no exit details recorded).');
      }
      throw new Error('Proxy process not available');
    }

    const rawChild =
      (this.proxyProcess as unknown as { childProcess?: { connected?: boolean; pid?: number; killed?: boolean } })
        .childProcess;
    const requestId = (command as { requestId?: string }).requestId;
    const cmd = (command as { cmd?: string }).cmd;
    const dapCommand = (command as { dapCommand?: string }).dapCommand;

    const connectedBefore =
      rawChild && typeof rawChild.connected === 'boolean' ? rawChild.connected : undefined;
    const childPid = rawChild?.pid;

    this.logger.debug(
      `[ProxyManager] IPC pre-send pid=${childPid ?? 'unknown'} connected=${connectedBefore} cmd=${cmd}${
        dapCommand ? `/${dapCommand}` : ''
      } requestId=${requestId ?? 'n/a'}`
    );

    this.logger.info(`[ProxyManager] Sending command to proxy: ${JSON.stringify(sanitizePayloadForLogging(command)).substring(0, 500)}`);

    try {
      this.proxyProcess.sendCommand(command);
      this.logger.info(`[ProxyManager] Command dispatched via proxy process`);

      const connectedAfter =
        rawChild && typeof rawChild.connected === 'boolean' ? rawChild.connected : undefined;
      this.logger.debug(
        `[ProxyManager] IPC post-send pid=${childPid ?? 'unknown'} connected=${connectedAfter} cmd=${cmd}${
          dapCommand ? `/${dapCommand}` : ''
        } requestId=${requestId ?? 'n/a'}`
      );
    } catch (error) {
      const connectedAfter =
        rawChild && typeof rawChild.connected === 'boolean' ? rawChild.connected : undefined;
      this.logger.error(
        `[ProxyManager] Failed to send command (pid=${childPid ?? 'unknown'} connected=${connectedAfter} cmd=${cmd}${
          dapCommand ? `/${dapCommand}` : ''
        } requestId=${requestId ?? 'n/a'})`,
        error
      );
      if (connectedAfter === false || this.isIpcLoss(String(error))) {
        this.workerDisconnected(error instanceof Error ? error.message : 'IPC disconnected');
      }
      throw error;
    }
  }

  private setupEventHandlers(): void {
    if (!this.proxyProcess) return;

    // Track every listener installed here so a failed start() can detach the
    // lot (issue #420); see trackedProxyListeners.
    this.trackedProxyListeners = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const track = (emitter: RemovableEmitter, event: string, listener: (...args: any[]) => void) => {
      emitter.on(event, listener);
      this.trackedProxyListeners.push({ emitter, event, listener });
    };
    const proc = this.proxyProcess as unknown as RemovableEmitter;

    // Handle IPC messages
    const generation = this.trackedProxyListeners;
    const rootId = this.sessionId;
    track(proc, 'message', (rawMessage: unknown) => {
      if (generation === this.trackedProxyListeners) this.handleProxyMessage(rawMessage, rootId);
    });

    track(proc, 'ipc-send-start', (data: { pid?: number; connectedBefore?: boolean; summary?: string; timestamp?: number }) => {
      this.logger.debug(
        `[ProxyManager] IPC send start pid=${data?.pid ?? 'unknown'} connected=${data?.connectedBefore} summary=${data?.summary ?? 'n/a'}`
      );
    });

    track(proc, 'ipc-send-complete', (data: { pid?: number; connectedAfter?: boolean; summary?: string; timestamp?: number; queueSizeBefore?: number; queueSizeAfter?: number }) => {
      this.logger.debug(
        `[ProxyManager] IPC send complete pid=${data?.pid ?? 'unknown'} connected=${data?.connectedAfter} summary=${data?.summary ?? 'n/a'} queueBefore=${data?.queueSizeBefore ?? 'n/a'} queueAfter=${data?.queueSizeAfter ?? 'n/a'}`
      );
    });

    track(proc, 'ipc-send-failed', (data: { pid?: number; killed?: boolean; childProcessKilled?: boolean | string; summary?: string; timestamp?: number }) => {
      this.logger.warn(
        `[ProxyManager] IPC send returned false pid=${data?.pid ?? 'unknown'} killed=${data?.killed} childKilled=${data?.childProcessKilled} summary=${data?.summary ?? 'n/a'}`
      );
    });

    track(proc, 'ipc-send-error', (data: { pid?: number; error?: string; summary?: string; timestamp?: number }) => {
      this.logger.error(
        `[ProxyManager] IPC send error pid=${data?.pid ?? 'unknown'} error=${data?.error ?? 'unknown'} summary=${data?.summary ?? 'n/a'}`
      );
      if (data.error && this.isIpcLoss(data.error)) this.workerDisconnected(data.error);
    });

    // Handle stderr. Chunks arrive at arbitrary byte boundaries, so they are
    // line-buffered before sanitization — a secret assignment split across
    // two chunks would otherwise leak its tail past the key/value redaction
    // patterns (issue #151). Scoped to this process's handlers so a pending
    // partial line survives until this stream's own 'end'/'close', and never
    // bleeds into a later process's stderr.
    const stderr = this.proxyProcess.stderr as unknown as RemovableEmitter | null;
    if (stderr) {
      const stderrLineBuffer = new LineBuffer();
      const stderrLogState: WorkerStderrLogState = { level: 'error' };
      track(stderr, 'data', (data: Buffer | string) => {
        this.recordStderrLines(stderrLineBuffer.append(data.toString()), stderrLogState);
      });
      // Flush the trailing partial line only once the stream itself is done.
      // Flushing on process 'exit' would be wrong: the pipe can still deliver
      // the rest of a split line afterwards, re-creating the straddle leak.
      const flushStderr = () => this.recordStderrLines(stderrLineBuffer.flush(), stderrLogState);
      track(stderr, 'end', flushStderr);
      track(stderr, 'close', flushStderr);
    }

    // Drain stdout too. The worker's protocol rides the IPC channel and its
    // own loggers write nothing to stdout (issue #967), but an embedder's
    // launcher or a dependency still can, and a piped stdout nobody reads
    // blocks the worker solid once the OS buffer fills (64 KB on Windows):
    // deaf to IPC, its DAP socket unread — found by a 14 s connect loop whose
    // console logging filled the buffer (issue #963). Logged at debug.
    // Sanitized like stderr: a stray line can quote a launch environment.
    const stdout = this.proxyProcess.stdout as unknown as RemovableEmitter | null;
    if (stdout) {
      const stdoutLineBuffer = new LineBuffer();
      const recordStdoutLines = (lines: string[]) => {
        for (const line of sanitizeStderr(lines.filter(line => line.trim().length > 0))) {
          this.logger.debug(`[ProxyManager STDOUT] ${line}`);
        }
      };
      track(stdout, 'data', (data: Buffer | string) => {
        recordStdoutLines(stdoutLineBuffer.append(data.toString()));
      });
      const flushStdout = () => recordStdoutLines(stdoutLineBuffer.flush());
      track(stdout, 'end', flushStdout);
      track(stdout, 'close', flushStdout);
    }

    // Handle exit
    track(proc, 'exit', (code: number | null, signal: string | null) => {
      this.logger.info(`[ProxyManager] Proxy exited. Code: ${code}, Signal: ${signal}`);

      this.lastExitDetails = {
        code,
        signal,
        timestamp: Date.now(),
        capturedStderr: [...this.stderrBuffer],
      };

      // everInitialized, not isInitialized: stop() runs cleanup() (which
      // resets isInitialized) before this event fires, so the reset flag
      // would report every orderly shutdown as a pre-init death (issue #530)
      if (!this.everInitialized) {
        this.logger.error(
          `[ProxyManager] Proxy exited before initialization. code=${code} signal=${signal} stderrLines=${this.stderrBuffer.length}`,
          this.stderrBuffer
        );
      }

      this.handleProxyExit(code, signal);
    });

    track(proc, 'disconnect', () => this.workerDisconnected('IPC disconnected'));
    track(proc, 'error', (err: Error) => {
      this.logger.error(`[ProxyManager] Proxy error:`, err);
      if (this.isInitialized && !this.isStopped) {
        this.workerDisconnected(err.message);
        return;
      }
      this.emit('error', err);
      this.cleanup();
    });
  }

  /**
   * Remove the listeners setupEventHandlers installed on the proxy process.
   * Called when start() fails: the manager is about to be discarded, and a
   * stale process handle must not keep driving handleProxyExit/cleanup —
   * those reject pending requests with nobody left to listen (issue #420).
   * A terminal event can already have started a stop. Its remaining
   * evidence and output still belong to this generation until settlement.
   */
  private detachProxyEventHandlers(): void {
    const generation = this.trackedProxyListeners;
    const detach = () => {
      for (const { emitter, event, listener } of generation) {
        try {
          emitter.removeListener(event, listener);
        } catch {
          // Best-effort: a torn-down stream may throw on removeListener.
        }
      }
      if (this.trackedProxyListeners === generation) this.trackedProxyListeners = [];
    };
    if (this.stopPromise) void this.stopPromise.then(detach, detach);
    else detach();
  }

  /**
   * Log and capture complete stderr lines, sanitized. Lines can arrive after
   * the process 'exit' event snapshotted the buffer (the pipe drains last),
   * so late lines are also appended to the captured exit details.
   */
  private recordStderrLines(lines: string[], logState: WorkerStderrLogState): void {
    const filtered = lines.filter(line => line.trim().length > 0);
    const sanitized = sanitizeStderr(filtered);
    for (let index = 0; index < sanitized.length; index++) {
      const line = sanitized[index];
      const level = classifyWorkerStderrLine(filtered[index], logState);
      const message = `[ProxyManager STDERR] ${line}`;
      if (level === 'debug') this.logger.debug(message);
      else if (level === 'info') this.logger.info(message);
      else if (level === 'warn') this.logger.warn(message);
      else this.logger.error(message);
      // Capture sanitized stderr for error reporting during initialization.
      // Bounded so a chatty proxy cannot grow the buffer (and everything it
      // gets copied into) without limit.
      if (!this.isInitialized) {
        if (this.stderrBuffer.length >= 100) {
          this.stderrBuffer.shift();
        }
        this.stderrBuffer.push(line);
      }
      if (this.lastExitDetails) {
        if (this.lastExitDetails.capturedStderr.length >= 100) {
          this.lastExitDetails.capturedStderr.shift();
        }
        this.lastExitDetails.capturedStderr.push(line);
      }
    }
  }

  /**
   * The worker resumed (or failed to resume) a stopped target ahead of a
   * detaching disconnect (issue #763); the detach result reports it, and the
   * log keeps it for the senders that have no result (close, shutdown).
   */
  private recordPreDetachResume(message: Extract<ProxyStatusMessage, { status: 'pre_detach_resume' }>): void {
    const { trigger, threadId, resumed, error } = message;
    this.preDetachResume = {
      trigger,
      ...(threadId !== undefined ? { threadId } : {}),
      resumed,
      ...(error !== undefined ? { error } : {})
    };
    this.logger.info(
      `[ProxyManager] Pre-detach resume (${trigger}): ${resumed ? 'continued' : 'refused'}${error !== undefined ? ` — ${error}` : ''}`
    );
  }

  /**
   * What the adapter did with a detaching disconnect (issue #1148). The
   * session's detach answer and the close answer say "released" from this,
   * not from the session's mode.
   */
  private recordDetachResult(message: Extract<ProxyStatusMessage, { status: 'detach_result' }>): void {
    const { trigger, acknowledged, by, debuggeeExited, error } = message;
    this.detachResult = {
      trigger,
      acknowledged: acknowledged === true,
      ...(by !== undefined ? { by } : {}),
      ...(debuggeeExited === true ? { debuggeeExited: true } : {}),
      ...(error !== undefined ? { error } : {})
    };
    this.logger.info(
      `[ProxyManager] Detaching disconnect (${trigger}): ${acknowledged ? `acknowledged by ${by ?? 'the adapter'}` : `not acknowledged${error !== undefined ? ` — ${error}` : ''}`}`
    );
  }

  private handleProxyMessage(rawMessage: unknown, rootId = this.sessionId): void {
    // Cleanup clears sessionId before the shutdown disconnect. Keep the
    // original address and the normal dispatch path for evidence and output.
    if (this.stopSettled) return;
    if (this.isStopped) {
      if (!isValidProxyMessage(rawMessage)) return;
      const m = rawMessage;
      if (!(m.type === 'dapEvent' && ['output', 'terminated', 'exited'].includes(m.event)) &&
          !(m.type === 'status' && ['terminated', 'adapter_exited', 'dap_connection_closed',
            'pre_detach_resume', 'detach_result'].includes(m.status)) &&
          m.type !== 'error') return;
    }
    if ((rawMessage as { type?: string })?.type === DAP_REQUEST_NOTE) {
      // Before the request's answer, and before a loss settles it (issue #1487).
      // Accepted only for a pending request of that session whose expression
      // the funnel judges, bounded; anything else is ignored.
      const note = rawMessage as Partial<DapRequestNoteMessage>;
      const pending = typeof note.requestId === 'string' ? this.pendingDapRequests.get(note.requestId) : undefined;
      const unchecked = uncheckedNoteField(note.unchecked);
      if (pending && unchecked !== undefined && note.sessionId === pending.sessionId &&
          ENGINE_EXPRESSION_COMMANDS.has(pending.command)) {
        pending.unchecked = unchecked;
      }
      return;
    }
    if ((rawMessage as { type?: string })?.type === IPC_HEARTBEAT) {
      const heartbeat = rawMessage as { counter?: number; timestamp?: number };
      this.logger.debug(
        `[ProxyManager] Received worker heartbeat counter=${heartbeat.counter ?? 'n/a'} timestamp=${heartbeat.timestamp ?? 'n/a'}`
      );
      return;
    }
    if ((rawMessage as { type?: string })?.type === IPC_HEARTBEAT_TICK) {
      const heartbeatTick = rawMessage as { timestamp?: number };
      this.logger.debug(
        `[ProxyManager] Received worker heartbeat tick timestamp=${heartbeatTick.timestamp ?? 'n/a'}`
      );
      return;
    }
    this.proxyMessageCounter += 1;
    // Sanitized: dapResponse payloads can carry secrets (e.g. the mirror
    // endpoint token from mirrorExpose, issue #217).
    this.logger.debug(
      `[ProxyManager] Received message #${this.proxyMessageCounter}:`,
      sanitizePayloadForLogging(rawMessage)
    );

    // Validate message format
    if (!isValidProxyMessage(rawMessage)) {
      this.logger.warn(`[ProxyManager] Invalid message format:`, rawMessage);
      return;
    }

    let message = rawMessage as ProxyMessage;

    // A response to a request sent under a deadline is accepted only if the
    // deadline still holds the request, asked on the deadline's own clock
    // before the response touches anything (the functional core's mirror,
    // the thread anchor, the caller): one that arrives past the backstop,
    // with the backstop's timer not yet run, is dropped as a later one is.
    if (message.type === 'dapResponse') {
      const requestId = (message as ProxyDapResponseMessage).requestId;
      const pending = this.pendingDapRequests.get(requestId);
      if (!pending && (requestId !== this.activeLaunchBarrierRequestId || message.sessionId !== rootId)) {
        this.logger.debug(`[ProxyManager] Received response for unknown/cancelled request: ${requestId}`);
        return;
      }
      if (pending && message.sessionId !== pending.sessionId) {
        this.logger.debug(
          `[ProxyManager] Ignoring mistagged response for request ${requestId}: expected ${pending.sessionId}, got ${message.sessionId}`
        );
        return;
      }
      const held = pending?.held;
      if (held && !held()) {
        this.logger.debug(`[ProxyManager] Dropping response for request ${requestId}: its deadline abandoned it`);
        return;
      }
    }

    if (message.type === 'status' && message.sessionId === rootId) {
      if (message.status === 'terminated' && Array.isArray(message.data)) {
        for (const act of message.data) {
          if (act?.kind === 'terminate' || act?.kind === 'tree-shutdown') this.endingRecord?.recordAct(act);
        }
      }
      if ('disconnect' in message && message.disconnect) this.endingRecord?.recordAct(message.disconnect);
      if (message.status === 'pre_detach_resume' && message.outcome) {
        this.endingRecord?.recordAct({ kind: 'resume', outcome: message.outcome, motion: message.motion, motionAnswered: message.motionAnswered,
          threadId: message.threadId, message: message.error });
      }
    }

    // Preserve decode order before emitting anything, after checking the
    // response address and deadline. A child never inherits the root latch.
    if (message.ending) {
      const view = message.sessionId === rootId ? this : this.childViews.get(message.sessionId);
      if (view === this && !this.everInitialized) {
        this.startEnding ??= { ...message.ending };
        this.startEnding.exit ??= message.ending.exit;
      }
      view?.receiveEnding?.(message.ending, this.pendingDapRequests.size > 0);
    }

    // The adapter's stderr tail travels with the worker's terminal status or
    // error report (issue #897). Recorded before anything is emitted: the
    // session layer stops this manager from inside the exit/error handlers,
    // even when the worker is still draining output.
    if (message.type === 'status' || message.type === 'error') {
      const tail = (message as { stderrTail?: unknown }).stderrTail;
      if (Array.isArray(tail) && tail.length > 0) {
        this.adapterStderrTail = tail.filter((line): line is string => typeof line === 'string');
      }
    }

    // Keep the original status for each addressed view before zero is
    // normalized and before rejecting requests clears the pending bit.
    if (message.type === 'status' &&
        (message.status === 'adapter_exited' || message.status === 'dap_connection_closed')) {
      const view = message.sessionId === rootId ? this : this.childViews.get(message.sessionId);
      const raw: RawExit = {
        kind: message.status === 'adapter_exited' ? 'adapter-exit' : 'connection-closed',
        code: message.code ?? null, signal: message.signal || undefined, expected: message.expected,
        interrupted: this.pendingDapRequests.size > 0
      };
      if (view?.rawExit?.kind === 'connection-closed' && view.loss && raw.kind === 'adapter-exit' &&
          raw.expected === false && (raw.code != null || raw.signal)) {
        view.loss.note += '. Debug adapter exited ' + exitDetails(raw.code ?? null, raw.signal);
      }
      if (view) view.rawExit = raw;
      if (view === this && raw.kind === 'adapter-exit') {
        for (const child of this.childViews.values()) child.rawExit = raw;
      }
    }

    // Reject before exit listeners start shutdown and cancel requests. Promise
    // consumers resume after the synchronous exit handlers publish the state.
    if (message.type === 'status' &&
        (message.status === 'adapter_exited' || message.status === 'dap_connection_closed') &&
        message.expected === false) {
      const wholeTree = message.status === 'adapter_exited' && message.sessionId === rootId;
      const view = message.sessionId === rootId ? this : this.childViews.get(message.sessionId);
      const reason = { note: unexpectedExitReason(message.code ?? null, message.signal) };
      // A zero exit with an unanswered request is a lost connection. Keep
      // the code in the note, out of the state machine's clean-exit guard.
      if (message.code === 0 && (message.status === 'dap_connection_closed' || this.pendingDapRequests.size)) {
        message = { ...message, code: null };
      }
      if (view && message.code !== 0) {
        view.loss ??= reason;
      }
      if (wholeTree && message.code !== 0) {
        for (const child of this.childViews.values()) child.loss ??= { ...reason };
      }
      for (const [requestId, pending] of this.pendingDapRequests) {
        if (wholeTree || pending.sessionId === message.sessionId) {
          this.handleDapResponse({
            type: 'dapResponse', requestId, sessionId: pending.sessionId ?? message.sessionId,
            success: false, error: reason.note
          });
        }
      }
    }

    if (message.type === 'dapEvent') {
      const view = message.sessionId === rootId ? this : this.childViews.get(message.sessionId);
      if (view && message.event === 'stopped') {
        const order = stopOrder(view);
        if (!message.body || typeof message.body !== 'object') message.body = { reason: 'unknown' };
        const body = message.body as DebugProtocol.StoppedEvent['body'];
        order.recordStop(body, message.stopSeq, { view: message.sessionId, error: text => this.logger.error(text) });
      } else if (view) {
        stopOrder(view).observe(message.event, message.body as DebugProtocol.ContinuedEvent['body']);
      }
    }

    // The session tree (issue #1081): a message tagged with an adopted child's
    // id goes to its view, except responses handled by the shared request
    // map after the tag check above. An unknown event tag is rejected before the root's
    // event handlers; one whose view was detached is dropped quietly.
    if (rootId !== null && message.sessionId !== rootId) {
      if (message.type === 'dapResponse') {
        this.handleDapResponse(message as ProxyDapResponseMessage);
        return;
      }
      const view = this.childViews.get(message.sessionId);
      if (view) {
        view.dispatch(message);
        return;
      }
      if (this.detachedChildIds.has(message.sessionId)) {
        this.logger.debug(`[ProxyManager] Ignoring message for closed child session ${message.sessionId}`);
        return;
      }
      this.logger.warn(`Session ID mismatch. Expected ${this.sessionId}, got ${message.sessionId}`);
      return;
    }

    // Fast-path: always forward DAP events to consumers to avoid missing stops/output
    if (message.type === 'dapEvent') {
      this.handleDapEvent(message as ProxyDapEventMessage);
    }
    
    // Handle status messages
    if (message.type === 'status') {
      this.handleStatusMessage(message as ProxyStatusMessage);
    }

    if (this.isStopped) {
      if (message.type === 'error' && this.listenerCount('error')) this.emit('error', new Error(message.message));
      return;
    }

    // Use functional core if state is initialized
    if (this.dapState) {
      const result = handleProxyMessage(this.dapState, message);
      
      // Execute commands from functional core
      for (const command of result.commands) {
        switch (command.type) {
          case 'log':
            this.logger[command.level](command.message, command.data);
            break;
            
          case 'emitEvent':
            {
              // Skip emitEvent commands for DAP events — they are already handled
              // by the fast-path handleDapEvent() call above to avoid double emission.
              // Status messages need no such skip: the core issues no commands
              // for them at all, because the imperative handleStatusMessage
              // above owns every status emit and its latch (issue #713).
              if (message.type === 'dapEvent') break;
              const args = (command.args as unknown[]) ?? [];
              this.emit(command.event as keyof ProxyManagerEvents, ...(args as never[]));
            }
            break;
            
          case 'killProcess':
            this.proxyProcess?.kill();
            break;
            
          case 'sendToProxy':
            this.sendCommand(command.command);
            break;

          case 'sendToClient':
            // sendToClient is not used in ProxyManager context
            break;
        }
      }
      
      // Update state if changed
      if (result.newState) {
        this.dapState = result.newState;
        
        // Sync local state with functional core state
        this.isInitialized = result.newState.initialized;
        if (result.newState.initialized) {
          this.everInitialized = true;
        }
        // currentThreadId is imperative-only: the fast-path stopped handler
        // in handleDapEvent writes it, and the core keeps no copy (issues
        // #496, #913).
      }
      
      // Resolve/reject pending DAP request Promises. The functional core above only
      // tracks state; response resolution remains imperative because it involves
      // Promise callbacks that cannot be expressed as pure commands.
      if (message.type === 'dapResponse') {
        this.handleDapResponse(message as ProxyDapResponseMessage);
      }
    } else {
      // Fallback if state not initialized (shouldn't happen)
      this.logger.error(`[ProxyManager] DAP state not initialized`);
    }
  }

  private handleDapResponse(message: ProxyDapResponseMessage): void {
    const pending = this.pendingDapRequests.get(message.requestId);
    if (!pending) {
      // During shutdown, it's normal to receive responses for requests that were cancelled
      if (this.proxyProcess) {
        this.logger.debug(`[ProxyManager] Received response for unknown/cancelled request: ${message.requestId}`);
      }
      return;
    }

    this.pendingDapRequests.delete(message.requestId);
    if (pending.timer) clearTimeout(pending.timer);
    pending.detach?.();
    // Mirror completion into functional core
    if (this.dapState) {
      this.dapState = removePendingRequest(this.dapState, message.requestId);
    }

    if (this.activeLaunchBarrier && this.activeLaunchBarrierRequestId === message.requestId) {
      this.clearActiveLaunchBarrier();
    }

    if (message.success) {
      // If this was a 'threads' response and no thread is anchored yet, capture a
      // usable thread id as a fallback for adapters that omit threadId from
      // 'stopped' events. Never overwrite an existing anchor: a list_threads call
      // (or internal threads poll) while paused on a non-first thread must not
      // retarget stackTrace/scopes/evaluate to threads[0] (issue #396).
      try {
        // The anchor belongs to the session the request was sent for: a
        // child's thread list never anchors the root (issue #1081).
        const target = pending.sessionId === this.sessionId ? this : this.childViews.get(pending.sessionId ?? '');
        if (target && message.writtenAfter !== undefined) {
          const all = (message.response as DebugProtocol.ContinueResponse | undefined)?.body?.allThreadsContinued;
          stopOrder(target).resume(message.writtenAfter, pending.threadId, resumesAll(pending.command, all, pending.originAllStopped));
        }
        if (target) pending.read?.onAccepted(target, stopOrder(target).latestStopSeq);
        if (pending.command === 'threads' && target && target.getCurrentThreadId() == null) {
          const resp = (message.response || message.body) as DebugProtocol.ThreadsResponse | undefined;
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const threads = (resp && (resp as any).body && Array.isArray((resp as any).body.threads)) ? (resp as any).body.threads : [];
          const first = threads.length ? threads[0]?.id : undefined;
          if (typeof first === 'number') {
            if (pending.read) {
              pending.read.defer(() => {
                if (target.getCurrentThreadId() == null) target.setCurrentThreadId(first);
              });
            } else {
              target.setCurrentThreadId(first);
            }
          }
        }
      } catch {
        // ignore capture errors
      }
      pending.resolve(withUncheckedBody((message.response || message.body) as DebugProtocol.Response, pending.unchecked));
    } else {
      // The adapter's own error response travels as `response` (issue #754):
      // reject with DapResponseError so a caller can tell a refusal from a
      // transport failure, a timeout or a shutdown.
      pending.reject(withUnchecked(
        message.response
          ? new DapResponseError(message.response)
          : message.failureKind
            ? new DapRequestFailure(message.failureKind, message.error ?? 'DAP request failed', message.writtenAfter)
            : new Error(message.error || `DAP request '${pending.command}' failed`),
        pending.unchecked
      ));
    }
  }

  private handleDapEvent(message: ProxyDapEventMessage): void {
    this.activeLaunchBarrier?.onDapEvent(
      message.event,
      message.body as DebugProtocol.Event['body'] | undefined
    );

    // Debuggee output is logged by shape only (issue #852); see describeDapEventBodyForLog.
    this.logger.info(`[ProxyManager] DAP event: ${message.event}`, describeDapEventBodyForLog(message.event, message.body));

    if (message.event === 'stopped') {
      this.initializationStopSeen = true;
    }
    // One mapping for the root and every child view (issue #1081).
    forwardDapEvent(
      {
        emit: (event, ...args) => this.emit(event, ...args),
        onStopped: (threadId) => {
          this.currentThreadId = threadId;
        }
      },
      message.event,
      message.body
    );
  }

  private handleStatusMessage(message: ProxyStatusMessage): void {
    this.activeLaunchBarrier?.onProxyStatus(message.status, message);

    switch (message.status) {
      case 'proxy_minimal_ran_ipc_test':
        this.logger.info(`[ProxyManager] IPC test message received`);
        this.proxyProcess?.kill();
        break;

      case 'init_received':
        this.logger.info(`[ProxyManager] Init command acknowledged by proxy`);
        this.emit('init-received');
        break;

      case 'program_target_connected':
        this.logger.info(`[ProxyManager] Program target connected`);
        this.emit('program-target-connected');
        break;

      case 'adapter_configured_and_launched':
        this.logger.info(`[ProxyManager] Adapter configured and launched`);
        // Some adapters (notably rdbg) emit `stopped` synchronously with
        // configurationDone. If that early dapEvent did not reach the parent
        // before readiness, replay the worker's initialization snapshot. This
        // remains a real adapter event — SessionManager records lastStop before
        // entering PAUSED — and is deduped when the normal dapEvent arrived.
        if (message.lastStop && !this.initializationStopSeen) {
          stopOrder(this).recordStop(message.lastStop, message.stopSeq, {
            view: message.sessionId, error: text => this.logger.error(text)
          });
          this.handleDapEvent({
            type: 'dapEvent',
            sessionId: message.sessionId,
            event: 'stopped',
            body: message.lastStop
          });
        }
        this.emit('adapter-configured');
        if (!this.isInitialized) {
          this.isInitialized = true;
          this.everInitialized = true;
          this.emit('initialized');
        }
        break;
      
      case 'adapter_connected':
        if (message.expectsProgramTarget === true) {
          this.emit('expects-program-target');
        }
        // Adapter transport is up; allow client to proceed with DAP handshake.
        this.logger.info(`[ProxyManager] Adapter transport connected. Marking initialized to unblock client handshake.`);
        if (!this.isInitialized) {
          this.isInitialized = true;
          this.everInitialized = true;
          this.emit('initialized');
        }
        break;

      case 'adapter_capabilities':
        // Emitted here, like every status-derived event: the functional core
        // issues no commands for status messages at all (issue #713).
        this.logger.info(`[ProxyManager] Adapter capabilities received`);
        this.emit('adapter-capabilities', message.capabilities);
        break;

      case 'adapter_spawned':
        // Both launch and attach tree-kill a spawned adapter. Direct connects
        // have no process to kill. Count the helper once per worker.
        if (process.platform === 'win32' && this.initProgress.adapterPid === undefined && typeof message.pid === 'number') {
          this.stopTimeoutMs += TASKKILL_TIMEOUT_MS;
        }
        this.initProgress.adapterPid = typeof message.pid === 'number' ? message.pid : undefined;
        this.logger.info(`[ProxyManager] Adapter process spawned (PID ${message.pid ?? 'unknown'})`);
        break;

      case 'direct_connect':
        // Progress fact for the init-timeout diagnosis (issue #1139): no
        // adapter was spawned, the worker dials a listener that is already
        // there. Recorded only when it names an endpoint the message can
        // quote; anything else leaves the spawned-adapter wording in force.
        if (typeof message.host === 'string' && message.host.length > 0 && typeof message.port === 'number') {
          this.initProgress.directConnect = {
            host: message.host,
            port: message.port,
            ...(typeof message.listener === 'string' && message.listener.length > 0 ? { listener: message.listener } : {})
          };
        }
        this.logger.info(`[ProxyManager] Direct connect to ${message.host}:${message.port} (no adapter process)`);
        break;

      case 'detach_result':
        this.recordDetachResult(message);
        break;

      case 'pre_detach_resume':
        this.recordPreDetachResume(message);
        break;

      case 'dap_handshake_stage':
        // Progress facts for the init-timeout diagnosis (issue #493).
        if (message.stage === 'transport_connected') {
          this.initProgress.transportConnected = true;
        } else if (message.command) {
          const { command } = message;
          const start = command === 'launch' || command === 'attach';
          if (message.stage === 'request_pending') {
            if (start) {
              // Submitting the start settles initialize even when rdbg
              // acted on it without sending a response (#492).
              const init = this.handshakeRequests.indexOf('initialize');
              if (init !== -1) this.handshakeRequests.splice(init, 1);
              this.startStatus = 'pending';
            }
            this.handshakeRequests.push(command);
          } else if (message.stage === 'response_received') {
            const index = this.handshakeRequests.indexOf(command);
            if (index !== -1) {
              this.handshakeRequests.splice(index, 1);
              if (start) this.startStatus = 'succeeded';
            }
          }
          this.initProgress.pendingCommand = this.handshakeRequests.at(-1);
        }
        this.logger.info(
          `[ProxyManager] DAP handshake stage: ${message.stage}${message.command ? ` (${message.command})` : ''}`
        );
        break;

      case 'function_breakpoints_synced':
        // Emitted here, like every status-derived event (issue #302).
        this.logger.info(`[ProxyManager] Pre-launch function-breakpoint sync results received`);
        this.emit('function-breakpoints-synced', message.functionBreakpoints ?? []);
        break;

      case 'breakpoints_synced':
        // Emitted here, like every status-derived event (issue #439).
        this.logger.info(`[ProxyManager] Pre-launch breakpoint sync results received`);
        this.emit('breakpoints-synced', message.breakpoints ?? []);
        break;

      case 'adapter_notice':
        // Emitted here, like every status-derived event (issue #746).
        if (typeof message.note === 'string' && message.note.length > 0) {
          this.logger.info(`[ProxyManager] Adapter notice: ${message.note}`);
          this.emit('adapter-notice', message.note);
        }
        break;
      
      case 'child_reported':
        this.handleChildReported(message);
        break;

      case 'adapter_exited':
      case 'dap_connection_closed':
      case 'terminated':
        this.logger.info(`[ProxyManager] Status: ${message.status}`);
        if (message.status === 'adapter_exited') {
          // The adapter is gone, and every child connection with it (issue
          // #1081). The root's own connection close or terminated is not
          // fanned: with a worker deferring its shutdown for live children,
          // it means the root's socket only.
          this.fanWorkerExit(message.code ?? null, message.signal || undefined, message.expected);
        }
        if (!this.exitEmitted) {
          this.exitEmitted = true;
          // No fabricated code (issue #258): the closure statuses are
          // codeless, and inventing 1 made every clean rdbg run an error.
          this.emit('exit', message.code ?? null, message.signal || undefined, message.expected);
        }
        break;
    }
  }

  private isIpcLoss(message: string): boolean {
    return /EPIPE|ECONNRESET|ERR_IPC_CHANNEL_CLOSED|channel closed|already exited/i.test(message);
  }

  private workerDisconnected(cause: string): void {
    if (!this.isInitialized || this.isStopped || this.workerLoss) return;
    this.handleProxyExit(null, null, cause);
  }

  private handleProxyExit(code: number | null, signal: string | null, ipcCause?: string): void {
    // The process listener survives cleanup. Once IPC has failed the OS
    // exit supplies detail only, even if the process exits with code zero.
    if (this.workerLoss) {
      if (code !== null || signal) this.workerLoss.note += '. Proxy exited ' + exitDetails(code, signal);
      this.cleanup();
      return;
    }
    const ipcLoss = ipcCause !== undefined;
    const pending = this.handshakeRequests.length > 0 || (this.isInitialized && this.pendingDapRequests.size > 0);
    const interrupted = pending && code === 0;
    this.rawExit = {
      kind: ipcLoss ? 'ipc-loss' : 'worker-exit', code, signal: signal || undefined,
      interrupted: pending
    };
    if (this.endingRecord?.stopRequested && !this.stopSettled) this.endingRecord.observe(this.rawExit);
    for (const child of this.childViews.values()) child.rawExit = this.rawExit;
    const loss = ipcLoss
      ? { note: 'Proxy connection lost: ' + sanitizeStderr([ipcCause])[0] }
      : code || signal || interrupted ? { note: unexpectedExitReason(code, signal, true) } : undefined;
    if (loss) {
      if (ipcLoss) this.workerLoss = loss;
      this.loss ??= loss;
      for (const child of this.childViews.values()) child.loss ??= { ...loss };
    }
    this.activeLaunchBarrier?.onProxyExit(code, signal);
    this.clearActiveLaunchBarrier();

    // Clean up pending requests
    this.pendingDapRequests.forEach(pending => {
      if (pending.timer) clearTimeout(pending.timer);
      pending.detach?.();
      pending.reject(withUnchecked(new Error(loss?.note ?? 'Proxy exited'), pending.unchecked));
    });
    this.pendingDapRequests.clear();

    // Every child session the worker served ends with it (issue #1081).
    if (ipcLoss || interrupted) this.fanWorkerExit(null, undefined, false);
    else this.fanWorkerExit(code, signal || undefined);

    // Emit exit event
    if (!this.exitEmitted) {
      this.exitEmitted = true;
      if (ipcLoss || interrupted) this.emit('exit', null, undefined, false);
      else this.emit('exit', code, signal || undefined);
    }

    // An IPC failure can precede OS exit. Leave the handle for stop().
    if (!ipcLoss) this.cleanup();
  }

  private cleanup(): void {
    // Clear pending DAP requests to avoid "unknown request" warnings during shutdown
    if (this.pendingDapRequests.size > 0) {
      this.logger.debug(`[ProxyManager] Clearing ${this.pendingDapRequests.size} pending DAP requests during cleanup`);
      for (const pending of this.pendingDapRequests.values()) {
        if (pending.timer) clearTimeout(pending.timer);
        pending.detach?.();
        pending.reject(withUnchecked(
          new DapRequestFailure('shutdown', `Request cancelled during proxy shutdown: ${pending.command}`),
          pending.unchecked
        ));
      }
      this.pendingDapRequests.clear();
    }
    // Clear functional core mirror
    if (this.dapState) {
      this.dapState = clearPendingRequests(this.dapState);
    }

    // Clear adapter-provided launch barriers
    this.clearActiveLaunchBarrier();

    // Dispose the adapter so AdapterRegistry releases the instance slot.
    // Fire-and-forget because cleanup() is synchronous and runs on the exit
    // path, but through the shared helper, which AWAITS dispose() inside its
    // own guard: the `dispose().catch(...)` this replaces could not see a
    // dispose that threw synchronously, and that throw escaped mid-teardown
    // (issue #573).
    if (this.adapter) {
      void disposeAdapterQuietly(
        this.adapter,
        this.logger,
        '[ProxyManager] Error disposing adapter during cleanup'
      );
      this.adapter = null;
    }

    this.proxyProcess = null;
    this.isInitialized = false;
    this.currentThreadId = null;
    this.stderrBuffer = [];
    this.sessionId = null;
    // Keep exitEmitted through settlement. The process listeners can still
    // receive the OS exit after a status already reported it.
  }

  private setActiveLaunchBarrier(barrier: AdapterLaunchBarrier, requestId: string): void {
    if (this.activeLaunchBarrier && this.activeLaunchBarrier !== barrier) {
      this.activeLaunchBarrier.dispose();
    }
    this.activeLaunchBarrier = barrier;
    this.activeLaunchBarrierRequestId = requestId;
  }

  private clearActiveLaunchBarrier(barrier?: AdapterLaunchBarrier | null): void {
    if (!this.activeLaunchBarrier) {
      return;
    }
    if (barrier && this.activeLaunchBarrier !== barrier) {
      return;
    }
    try {
      this.activeLaunchBarrier.dispose();
    } catch (error) {
      this.logger.warn('[ProxyManager] Error disposing adapter launch barrier', error);
    }
    this.activeLaunchBarrier = null;
    this.activeLaunchBarrierRequestId = null;
  }
}
