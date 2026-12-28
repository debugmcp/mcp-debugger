/**
 * Core interfaces and types for the DAP Proxy system
 * These abstractions enable dependency injection and testability
 */

import { ChildProcess, SpawnOptions } from 'child_process';
import { DebugProtocol } from '@vscode/debugprotocol';
import type { AdapterPolicy, LanguageSpecificLaunchConfig, LogpointGateContext, QueuedDapCommand } from '@debugmcp/shared';
import type { IDapMirrorServerFactory } from './dap-mirror-server.js';

// ===== Core Message Types =====

export interface ProxyInitPayload {
  cmd: 'init';
  sessionId: string;
  /** Debug language for this session; selects the adapter policy directly.
   *  Optional for backward compatibility — absent on legacy payloads, where
   *  the policy is inferred from adapterCommand instead. */
  language?: string;
  executablePath: string;
  adapterHost: string;
  adapterPort: number;
  logDir: string;
  scriptPath: string;
  scriptArgs?: string[];
  stopOnEntry?: boolean;
  justMyCode?: boolean;
  initialBreakpoints?: { id?: string; file: string; line: number; condition?: string; logMessage?: string; suspendPolicy?: 'all' | 'thread' }[];
  initialFunctionBreakpoints?: { name: string; condition?: string }[];
  /** The launcher's debugger-off decision for this launch (issues #710, #746). */
  debuggerOff?: boolean;
  /** Effective log level for the per-session proxy logger; absent on legacy
   *  payloads, where the worker keeps its historical 'debug' default (issue #403) */
  logLevel?: string;
  /** Abstract break-on-exception mode; resolved to concrete DAP filters via the adapter policy (issue #220) */
  breakOnExceptions?: 'uncaught' | 'all' | 'none';
  /**
   * The parent's initialization deadline (ms), the one `ProxyManager.start`
   * holds the whole init to. The worker sizes its DAP connect window from it
   * in spawn mode (issue #963): the window ends when the adapter exits or just
   * after this deadline, never before — a slow adapter boot gets the parent's
   * stage-aware timeout message, not a premature `ECONNREFUSED`. Absent on
   * legacy payloads, where the connect window keeps its historical ~12.5 s.
   */
  initializationTimeoutMs?: number;
  launchConfig?: LanguageSpecificLaunchConfig;
  /** Resolved version of the debug engine binary (zero-spawn file read, issue #1358). */
  backendVersion?: string | null;
  // Adapter command info for language-agnostic adapter spawning
  adapterCommand?: {
    command: string;
    args: string[];
    env?: Record<string, string>;
  };
}

/**
 * A queued DAP command as the worker carries it: the policy-visible fields
 * (QueuedDapCommand, which processQueuedCommands reorders) plus the transport
 * fields only the worker needs.
 */
export interface DapCommandPayload extends QueuedDapCommand {
  cmd: 'dap';
  sessionId: string;
  /** Snapshot of the origin at dispatch, before any intervening stopped event. */
  originAllStopped?: boolean;
  /** One budget including IPC, queueing and routing. */
  timeoutMs?: number;
  /** Monotonic milliseconds on the same host as the worker. */
  sentAtMs?: number;
}

export interface TerminatePayload {
  cmd: 'terminate';
  sessionId?: string;
}

export type ParentCommand = ProxyInitPayload | DapCommandPayload | TerminatePayload;

// ===== Response Types =====

export interface ProxyMessage {
  ending?: import('./ending-latch.js').DecodeEvidence;
  type: 'status' | 'dapResponse' | 'dapEvent' | 'error';
  sessionId: string;
  [key: string]: unknown;
}

export interface StatusMessage extends ProxyMessage {
  type: 'status';
  status: string;
  code?: number | null;
  signal?: NodeJS.Signals | null;
  /**
   * The adapter process's last stderr lines, on 'adapter_exited' and
   * 'dap_connection_closed' (issue #897): the parent processes only the
   * first terminal message before it stops the proxy, so the tail travels
   * with it. Absent when there is no adapter process (connect mode) or it
   * wrote nothing.
   */
  stderrTail?: string[];
  command?: string;
  script?: string;
  /** Adapter initialize response body, on 'adapter_capabilities' (issue #243) */
  capabilities?: DebugProtocol.Capabilities;
  /**
   * An adapter's own answer the caller should see although the launch goes
   * on, on 'adapter_notice' (issue #746 — a configuration request refused
   * under an honoured noDebug). The parent records it like a policy
   * annotation (#441): launch-result warning plus an output entry.
   */
  note?: string;
  /**
   * Pre-launch setFunctionBreakpoints results in request order, on
   * 'function_breakpoints_synced' (issue #302). Carries the adapter-assigned
   * ids to the parent, whose store otherwise learns them only from the
   * post-launch re-sync — too late for a stop that hits a function
   * breakpoint immediately at launch.
   */
  functionBreakpoints?: FunctionBreakpointSyncResult[];
  /**
   * Pre-launch setBreakpoints results, on 'breakpoints_synced' (issue #439).
   * For a launch that never pauses (logpoint-only short program) the
   * post-launch re-sync is gated off — the session is already STOPPED — so
   * this is the only path that ever stamps verified/adapterId in the store.
   */
  breakpoints?: BreakpointSyncResult[];
  /**
   * A stop observed while the worker was still completing its initialization
   * handshake. The parent normally receives the corresponding dapEvent, but
   * this snapshot closes the initialization/event ordering gap for adapters
   * such as rdbg that stop synchronously with configurationDone.
   */
  stopSeq?: number;
  lastStop?: DebugProtocol.StoppedEvent['body'];
  /**
   * A child the debuggee started, on 'child_reported' (the session tree,
   * issue #1081): the worker holds the adapter's request under `reportId`
   * until the parent process adopts (CHILD_ADOPT_COMMAND) or releases
   * (CHILD_RELEASE_COMMAND) it. `sessionId` is the session whose connection
   * the report arrived on, which is the child's parent.
   */
  reportId?: string;
  /** The adapter's identity for the reported process (debugpy: the pid). */
  targetId?: string;
  /** The adapter's own label for the reported process (`Subprocess <pid>`). */
  name?: string;
  /** The configuration the adapter delivered with the report, verbatim. */
  configuration?: Record<string, unknown>;
}

/** One entry of StatusMessage.breakpoints (issue #439). */
export interface BreakpointSyncResult {
  /**
   * Store breakpoint id echoed from the init payload — an exact-match key
   * immune to the worker's path.resolve canonicalization. Absent on legacy
   * payloads that carried no id.
   */
  id?: string;
  /** Requested file, as sent in initialBreakpoints (pre-resolution) */
  file: string;
  /** Requested line */
  line: number;
  verified: boolean;
  /** Adapter-assigned breakpoint id */
  adapterId?: number;
  /** Line the adapter actually bound (may differ from requested) */
  boundLine?: number;
  message?: string;
  /**
   * `message` is the adapter's refusal of the whole pre-launch set (issues
   * #750, #754), not its verdict on this breakpoint — the parent marks the
   * record accordingly.
   */
  refused?: boolean;
  /** The engine-wire funnel's "Not checked" note for this entry (issue #1487): a typed field, never in `message`. */
  uncheckedNote?: string;
}

/** One entry of StatusMessage.functionBreakpoints (issue #302). */
export interface FunctionBreakpointSyncResult {
  name: string;
  verified: boolean;
  id?: number;
  line?: number;
  source?: string;
  /** The adapter's own message — a refused pre-launch set echoes its refusal here (issues #750, #754). */
  message?: string;
  /** `message` is the refusal of the whole set, not a verdict on this breakpoint (#754). */
  refused?: boolean;
  /** The engine-wire funnel's "Not checked" note for this entry (issue #1487): a typed field, never in `message`. */
  uncheckedNote?: string;
  /**
   * On terminal statuses (issue #258): true when the worker had already seen
   * orderly debuggee termination (a terminated/exited DAP event was forwarded
   * or shutdown was underway), so the parent can distinguish a normal
   * teardown from an adapter dying or dropping the socket mid-run.
   */
  expected?: boolean;
}

export interface DapResponseMessage extends ProxyMessage {
  type: 'dapResponse';
  writtenAfter?: number;
  failureKind?: import('./dap-response-error.js').WorkerFailureKind;
  requestId: string;
  success: boolean;
  body?: unknown;
  response?: DebugProtocol.Response;
  error?: string;
}

/**
 * The worker tells the parent, before the request's answer, that the
 * engine-wire funnel sent it unchecked (issue #1487): the parent keeps the
 * note on the pending request and puts it on whatever settles it, an answer,
 * an error answer, or the loss of the adapter.
 */
export const DAP_REQUEST_NOTE = 'dapRequestNote';
export interface DapRequestNoteMessage {
  type: typeof DAP_REQUEST_NOTE;
  sessionId: string;
  requestId: string;
  unchecked: string;
}

export interface DapEventMessage extends ProxyMessage {
  type: 'dapEvent';
  stopSeq?: number;
  event: string;
  body: unknown;
}

export interface ErrorMessage extends ProxyMessage {
  type: 'error';
  message: string;
  /** The adapter process's last stderr lines, as on StatusMessage (issue #897). */
  stderrTail?: string[];
}

// ===== Core Abstractions =====

/**
 * Logger interface for dependency injection
 */
export interface ILogger {
  info(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
  debug(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
}

/**
 * File system operations abstraction
 */
export interface IFileSystem {
  ensureDir(path: string): Promise<void>;
  pathExists(path: string): Promise<boolean>;
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  remove(path: string): Promise<void>;
}

/**
 * Process spawning abstraction
 */
export interface IProcessSpawner {
  spawn(command: string, args: string[], options: SpawnOptions): ChildProcess;
}

/**
 * DAP client abstraction matching MinimalDapClient interface
 */
export interface IDapClient {
  readonly programEnding?: import('./ending-latch.js').EndingLatch;
  readonly disconnectEnding?: import('./ending-latch.js').EndingLatch;
  readonly ending?: import('./ending-latch.js').EndingLatch;
  connect(): Promise<void>;
  /** Throw when this client's transport is closed, destroyed, or disconnecting. */
  assertTransportOpen?(): void;
  sendRequest<T extends DebugProtocol.Response = DebugProtocol.Response>(
    command: string,
    args?: unknown,
    timeoutMs?: number,
    /** Immediately before writing, after any routing or stepper preparation. */
    onWrite?: () => void,
    /** The worker owns expiry when present, including on a routed socket. */
    expiry?: RequestExpiry,
    /**
     * The engine-wire funnel's guard failed and the request goes out unchecked
     * (issue #1487): called with the "Not checked" note before it is written.
     */
    onUnchecked?: (note: string) => void
  ): Promise<T>;
  disconnect(): void;
  /**
   * Reject all pending requests, clear timers, dispose resources.
   * Should be idempotent.
   */
  shutdown(reason?: string): void;
  // EventEmitter surface. Every implementation IS an EventEmitter, whose
  // on/off/once/removeAllListeners return `this` (issue #691).
  on(event: string, handler: (...args: any[]) => void): this; // eslint-disable-line @typescript-eslint/no-explicit-any
  off(event: string, handler: (...args: any[]) => void): this; // eslint-disable-line @typescript-eslint/no-explicit-any
  once(event: string, handler: (...args: any[]) => void): this; // eslint-disable-line @typescript-eslint/no-explicit-any
  removeAllListeners(event?: string): this;
  /**
   * Answer a reverse request the client handed out as a `child-report` and
   * holds unanswered (the session tree, issue #1081). Optional: only
   * MinimalDapClient implements it.
   */
  respondToReverseRequest?(request: DebugProtocol.Request, body: unknown, success: boolean, message?: string): boolean | void;
  /**
   * Record the session's break-on-exception mode so DAP child sessions can
   * apply the same exception filters (issue #220). Optional: only
   * MinimalDapClient (js-debug child sessions) implements it.
   */
  setExceptionBreakMode?(mode: 'uncaught' | 'all' | 'none'): void;
  /**
   * Resolves once all child-session events enqueued so far (output included)
   * have been forwarded (issue #366). Optional: only MinimalDapClient
   * implements it. Absent method or an undefined return both mean the client
   * has no child sessions — nothing to flush (issue #378).
   */
  flushChildEvents?(): Promise<void> | undefined;
  /**
   * Whether the session steps through skipped code, as its start request
   * said (issue #1130). Optional: only MinimalDapClient implements it, and
   * it answers undefined for an adapter with no proxy stepper.
   */
  stepsThroughSkippedCode?(): boolean | undefined;
  /** Supply the run's engine version and configuration gate to the engine-wire funnel (breakpoints #1358, expressions #1487). */
  setBreakpointGate?(getGate: () => LogpointGateContext): void;
}

/**
 * Factory for creating DAP clients
 */
/** Per-connection options a factory passes to the client it makes. */
export interface DapClientCreateOptions {
  /** The DAP trace's `conn` label: `parent` by default; `child:<id>` for a child session's connection (issue #1081). */
  traceLabel?: string;
}

export interface IDapClientFactory {
  create(host: string, port: number, policy?: AdapterPolicy, options?: DapClientCreateOptions): IDapClient;
}

/**
 * Message sender abstraction for IPC communication
 */
export interface IMessageSender {
  send(message: unknown): void;
}

/**
 * Logger factory for delayed initialization
 */
export interface ILoggerFactory {
  (sessionId: string, logDir: string, level?: string): Promise<ILogger>;
}

// ===== Configuration Types =====

/**
 * Configuration for spawning the debug adapter
 */
export interface AdapterConfig {
  executablePath: string;
  host: string;
  port: number;
  logDir: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Spawn result from adapter manager
 */
export interface AdapterSpawnResult {
  process: ChildProcess;
  pid: number;
  /**
   * Hand over whatever the line buffers of the adapter's stdio still hold —
   * the last line a program printed without a newline — through the same
   * onStdioLine path as a complete line, marked partial. For an adapter that
   * outlives its debuggee the pipes stay open after the program ends, so
   * the worker asks for it when its exit-time drain settles (issue #860).
   * Nothing pending, nothing forwarded; a later stream close finds nothing.
   */
  flushStdio?: () => void;
  /**
   * The last lines the adapter process wrote to stderr, sanitized and
   * blank-free like the log copy, oldest first (issue #897). The worker
   * sends them with its terminal status or error report so a failed attach
   * or launch can quote the adapter's own last word instead of a bare exit
   * code. Bounded (RECENT_STDERR_LINES / RECENT_STDERR_LINE_CHARS); a copy.
   */
  recentStderr?: () => string[];
}

// ===== State Management =====

/**
 * Proxy worker state for state machine pattern
 */
export enum ProxyState {
  UNINITIALIZED = 'uninitialized',
  INITIALIZING = 'initializing',
  CONNECTED = 'connected',
  SHUTTING_DOWN = 'shutting_down',
  TERMINATED = 'terminated'
}

/**
 * Request tracking information
 */
export interface TrackedRequest {
  requestId: string;
  command: string;
  timer: NodeJS.Timeout;
  timestamp: number;
}

/** The tracker owns the timer. Routed clients observe its expiry. */
export interface RequestExpiry {
  readonly signal: AbortSignal;
  /** Check the same deadline even when I/O runs before an overdue timer. */
  expired(): boolean;
}

export interface IRequestTracker {
  track(requestId: string, command: string, timeoutMs?: number, sentAtMs?: number): RequestExpiry;
  complete(requestId: string): void;
  clear(): void;
  getPending(): Map<string, TrackedRequest>;
}

// ===== Worker Dependencies =====

/**
 * All dependencies needed by DapProxyWorker
 */
export interface DapProxyDependencies {
  loggerFactory: ILoggerFactory;
  fileSystem: IFileSystem;
  processSpawner: IProcessSpawner;
  dapClientFactory: IDapClientFactory;
  messageSender: IMessageSender;
  /**
   * Factory for the per-session DAP mirror listener (issue #217). Optional:
   * a worker without it answers mirrorExpose with a clean error, and unit
   * tests that don't exercise the mirror need no fake.
   */
  mirrorServerFactory?: IDapMirrorServerFactory;
  /**
   * Re-points redirectable module loggers (minimal-dap, child-session-manager,
   * cdp-*) at the per-session proxy log at worker init (issue #519). Optional:
   * tests that don't exercise logging need no fake.
   */
  redirectProxyLoggers?: (options: { file: string; level?: string }) => number;
}

// ===== DAP mirror pseudo-commands (issue #217) =====
// Sent by the parent through the normal `dap` envelope and intercepted at
// the top of DapProxyWorker.handleDapCommand — they never reach the adapter.

export const MIRROR_EXPOSE_COMMAND = 'mirrorExpose';
export const MIRROR_UNEXPOSE_COMMAND = 'mirrorUnexpose';

// The proxy's JavaScript stepper (issue #1130) ended a step by resuming the
// program: the step reached skipped code with nothing of the program below
// it, so the stack it started on is gone and the step will not land. A DAP
// event of the proxy's own, sent to the parent process only (the mirror does
// not forward it); a pending step's answer reads it.
export const PROXY_STEP_LEFT_STACK_EVENT = 'proxyStepLeftStack';

// The proxy's JavaScript stepper (issue #1130) is walking a step_into through
// skipped code: sent just before the walk's first engine step there, and again
// when a walk whose record was withdrawn goes on. Body: `{ threadId, stepLimit }`,
// the engine steps the walk may take before it steps out.
export const PROXY_STEP_WALK_STARTED_EVENT = 'proxyStepWalkStarted';

// The walk recorded by PROXY_STEP_WALK_STARTED_EVENT is no longer known to be
// going: it reached its step limit and the step is stepping out (`why: 'limit'`,
// sent just before the step-out), or js-debug resumed a pause of its own during
// the walk, after which whether V8 still carries the step is not known
// (`why: 'resumed'`). An acknowledged step superseded by another request
// uses `why: 'superseded'` before reporting the target state. Body: `{ threadId, why }`.
export const PROXY_STEP_WALK_ENDED_EVENT = 'proxyStepWalkEnded';

/**
 * Every record the proxy's stepper sends of a step: forwarded to the parent
 * process, never to a mirror client. The latest one a pending step has seen
 * says what the step was doing when the grace window ended.
 */
export const PROXY_STEP_RECORD_EVENTS: readonly string[] = [
  PROXY_STEP_WALK_STARTED_EVENT,
  PROXY_STEP_WALK_ENDED_EVENT,
  PROXY_STEP_LEFT_STACK_EVENT
];

// The session tree (issue #1081): the parent process's answers to a
// 'child_reported' status, and the close of an adopted child's connection.
// They ride the `dap` envelope too; the envelope's sessionId names the
// connection: the reporting session's for a release, the child's for an
// adopt or a close.
export const CHILD_ADOPT_COMMAND = 'childAdopt';
export const CHILD_RELEASE_COMMAND = 'childRelease';
export const CHILD_CLOSE_COMMAND = 'childClose';

/** `dapArgs` of CHILD_ADOPT_COMMAND: the held report and the parent's breakpoints to re-send before configurationDone (the shapes of ProxyInitPayload's initial sets). */
export interface ChildAdoptArgs {
  reportId: string;
  breakpoints?: Array<{ id?: string; file: string; line: number; condition?: string; logMessage?: string; suspendPolicy?: 'all' | 'thread' }>;
  functionBreakpoints?: Array<{ name: string; condition?: string }>;
}

/** `dapArgs` of CHILD_RELEASE_COMMAND. */
export interface ChildReleaseArgs {
  reportId: string;
  reason?: string;
}

/** `dapArgs` of CHILD_CLOSE_COMMAND. */
export interface ChildCloseArgs {
  reportId?: string;
  reap?: boolean;
  terminateDebuggee: boolean;
}

// IPC watchdog message types sent by the worker (dap-proxy-core.ts) and
// matched by ProxyManager.handleProxyMessage — shared so the coupling is
// compiler-checked rather than a keep-in-sync comment.
export const IPC_HEARTBEAT = 'ipc-heartbeat';
export const IPC_HEARTBEAT_TICK = 'ipc-heartbeat-tick';

/**
 * Error code stamped by `MinimalDapClient.connect` when an outgoing TCP connect
 * loops back onto its own ephemeral port before the debug adapter listens (#963, #1145).
 */
export const ERR_DAP_SELF_CONNECT = 'ERR_DAP_SELF_CONNECT';

// ===== DAP Types Extensions =====

/**
 * Extended initialize arguments with our custom fields
 */
export interface ExtendedInitializeArgs extends DebugProtocol.InitializeRequestArguments {
  clientID: string;
  clientName: string;
  adapterID: string;
  pathFormat: 'path';
  linesStartAt1: boolean;
  columnsStartAt1: boolean;
  supportsVariableType: boolean;
  supportsRunInTerminalRequest: boolean;
  locale: string;
}
