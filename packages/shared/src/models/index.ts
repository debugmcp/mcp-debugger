/**
 * Session-related data models
 */
import { DebugProtocol } from '@vscode/debugprotocol';
import type { LogMessageVerdict } from '../interfaces/adapter-policy.js';

/**
 * Custom launch arguments interface extending DebugProtocol.LaunchRequestArguments
 */
export interface CustomLaunchRequestArguments extends DebugProtocol.LaunchRequestArguments {
  stopOnEntry?: boolean;
  justMyCode?: boolean;
  console?: string;
  cwd?: string;
  env?: Record<string, string>;
}

/**
 * Process identifier type for attach operations
 */
export enum ProcessIdentifierType {
  /** Attach to process by ID (PID) */
  PID = 'pid',
  /** Attach to process by name */
  NAME = 'name',
  /** Attach to remote debugger by host:port */
  REMOTE = 'remote'
}

/**
 * Where an attach session's target lives relative to the mcp-debugger host
 * (issue #903): 'pid' — attached by processId, this host by construction;
 * 'loopback' — a port on a loopback host, or a debugger URI whose hostname is
 * loopback; 'remote' — any other host; 'unknown' — the request named no
 * addressing the core can read (a VM-service info file, say). Decides whether
 * the file on this host is the debuggee's own source (issue #899).
 */
export type AttachLocality = 'pid' | 'loopback' | 'remote' | 'unknown';

/**
 * Generic attach configuration (common across languages)
 */
export interface GenericAttachConfig {
  /** Request type */
  request: 'attach';

  /** Process identifier type */
  identifierType?: ProcessIdentifierType;

  /** Process ID (for PID-based attach) */
  processId?: number | string;

  /** Process name (for name-based attach) */
  processName?: string;

  /** Remote host (for remote debugging) */
  host?: string;

  /** Remote port (for remote debugging) */
  port?: number;

  /** Connection timeout in milliseconds */
  timeout?: number;

  /** Source paths for mapping (optional) */
  sourcePaths?: string[];

  /** Stop on entry after attaching */
  stopOnEntry?: boolean;

  /** Just my code (exclude library code) */
  justMyCode?: boolean;

  /** Environment variables */
  env?: Record<string, string>;

  /** Working directory */
  cwd?: string;

  /** Additional language-specific options */
  [key: string]: unknown;
}

/**
 * Language-specific attach configuration (resolved by adapter)
 */
export type LanguageSpecificAttachConfig = Record<string, unknown>;

/**
 * Supported debugger languages
 */
export enum DebugLanguage {
  PYTHON = 'python',
  RUBY = 'ruby',
  JAVASCRIPT = 'javascript',
  RUST = 'rust',
  GO = 'go',
  JAVA = 'java',
  DOTNET = 'dotnet',
  CPP = 'cpp',    // C and C++ share one adapter (CodeLLDB), like dotnet covers C#
  COBOL = 'cobol', // GnuCOBOL programs: CodeLLDB behind the COBOL DAP shim (issue #759)
  DART = 'dart',   // Dart and Flutter: the SDK's own DAP servers behind a stdio bridge (issue #790)
  MOCK = 'mock',  // Mock adapter for testing
}

/**
 * Session lifecycle state - represents the session's existence
 */
export enum SessionLifecycleState {
  /** Session is created but not initialized */
  CREATED = 'created',
  /** Session is active and can accept debug operations */
  ACTIVE = 'active',
  /** Session has been terminated and cannot accept operations */
  TERMINATED = 'terminated'
}

/**
 * Execution state - represents the debugger's execution state
 * Only meaningful when SessionLifecycleState is ACTIVE
 */
export enum ExecutionState {
  /** Debug adapter is initializing */
  INITIALIZING = 'initializing',
  /** Program is running */
  RUNNING = 'running',
  /** A resume may have run without confirmation. */
  UNKNOWN = 'unknown',
  /** Program is paused (at breakpoint, step, etc.) */
  PAUSED = 'paused',
  /** Program has terminated but session is still active */
  TERMINATED = 'terminated',
  /** Debug adapter encountered an error */
  ERROR = 'error'
}

/**
 * Debug session state (legacy - for backward compatibility)
 * @deprecated Use SessionLifecycleState and ExecutionState instead
 */
export enum SessionState {
  /** Session is created but not initialized */
  CREATED = 'created',
  /** Session is initializing */
  INITIALIZING = 'initializing',
  /** Session is ready to start debugging */
  READY = 'ready',
  /** Session is running */
  RUNNING = 'running',
  /** A resume may have run without confirmation. */
  UNKNOWN = 'unknown',
  /** Session is paused at a breakpoint */
  PAUSED = 'paused',
  /** Session has stopped */
  STOPPED = 'stopped',
  /** Session encountered an error */
  ERROR = 'error'
}

/**
 * Whether a session has reached a state it never leaves under its own power:
 * the debuggee ended (STOPPED) or the session failed (ERROR). Both are
 * "no live debuggee, and the recorded facts are final" — which is what the
 * `lastStop` projection keys on (issue #720).
 */
export function isTerminalSessionState(state: SessionState | undefined): boolean {
  return state === SessionState.STOPPED || state === SessionState.ERROR;
}

/**
 * Whether a session is at rest with facts to report: paused at a stop, or
 * over. The `lastStop` projection gate (issue #720), the launch hold's settle
 * condition and `wait_for_stop`'s wake-up all ask this one question; it was
 * spelled inline in each until issue #735.
 */
export function isSettledSessionState(state: SessionState | undefined): boolean {
  return state === SessionState.PAUSED || isTerminalSessionState(state);
}

/**
 * Whether a session's lifecycle is over (TERMINATED): the gate every tool
 * that needs a live debuggee applies before touching a proxy. Kept a function
 * rather than an inline comparison because callers ask either side of an
 * await, and an inline check would be narrowed away by control-flow analysis
 * that cannot see the core mutating the session meanwhile (issue #735).
 */
export function isSessionTerminated(session: { sessionLifecycle?: SessionLifecycleState }): boolean {
  return session.sessionLifecycle === SessionLifecycleState.TERMINATED;
}

/**
 * Maps legacy SessionState to new state model
 */
export function mapLegacyState(legacyState: SessionState): { lifecycle: SessionLifecycleState; execution?: ExecutionState } {
  switch (legacyState) {
    case SessionState.CREATED:
      return { lifecycle: SessionLifecycleState.CREATED };
    case SessionState.INITIALIZING:
    case SessionState.READY:
      return { lifecycle: SessionLifecycleState.ACTIVE, execution: ExecutionState.INITIALIZING };
    case SessionState.UNKNOWN:
      return { lifecycle: SessionLifecycleState.ACTIVE, execution: ExecutionState.UNKNOWN };
    case SessionState.RUNNING:
      return { lifecycle: SessionLifecycleState.ACTIVE, execution: ExecutionState.RUNNING };
    case SessionState.PAUSED:
      return { lifecycle: SessionLifecycleState.ACTIVE, execution: ExecutionState.PAUSED };
    case SessionState.STOPPED:
      return { lifecycle: SessionLifecycleState.TERMINATED };
    case SessionState.ERROR:
      return { lifecycle: SessionLifecycleState.ACTIVE, execution: ExecutionState.ERROR };
    default: {
      const _exhaustive: never = legacyState;
      throw new Error(`Unknown session state: ${_exhaustive}`);
    }
  }
}

/**
 * Maps new state model to legacy SessionState
 */
export function mapToLegacyState(lifecycle: SessionLifecycleState, execution?: ExecutionState): SessionState {
  if (lifecycle === SessionLifecycleState.CREATED) {
    return SessionState.CREATED;
  }
  if (lifecycle === SessionLifecycleState.TERMINATED) {
    return SessionState.STOPPED;
  }
  // ACTIVE state - check execution state
  switch (execution) {
    case ExecutionState.INITIALIZING:
      return SessionState.INITIALIZING;
    case ExecutionState.UNKNOWN:
      return SessionState.UNKNOWN;
    case ExecutionState.RUNNING:
      return SessionState.RUNNING;
    case ExecutionState.PAUSED:
      return SessionState.PAUSED;
    case ExecutionState.TERMINATED:
      return SessionState.STOPPED;
    case ExecutionState.ERROR:
      return SessionState.ERROR;
    default:
      return SessionState.READY;
  }
}

/**
 * Debug session configuration
 */
export interface SessionConfig {
  /** Programming language */
  language: DebugLanguage;
  /** Session name */
  name: string;
  /** Optional executable path for the language runtime */
  executablePath?: string;
}

/**
 * Breakpoint definition
 */
export interface Breakpoint {
  /** Unique identifier */
  id: string;
  /** File path */
  file: string;
  /** Line number */
  line: number;
  /** Conditional expression (if any) */
  condition?: string;
  /** Logpoint: log this interpolated message instead of pausing (DAP logMessage), as the caller wrote it */
  logMessage?: string;
  /**
   * What goes to the adapter in place of `logMessage` (issues #1334, #1349):
   * set only while the run whose check produced it lasts — the policy's
   * checked repair of a message that cannot run as written. Cleared by the
   * next launch, restart or attach before anything is sent. Never shown as
   * such: answers project it as `logMessageSent`.
   */
  wireLogMessage?: string;
  /** The policy's check of `logMessage` for the current run (issues #1334, #1349); absent when nothing checked it. */
  logMessageVerdict?: LogMessageVerdict;
  /** Suspend policy: 'all' suspends all threads (default), 'thread' only suspends the event thread */
  suspendPolicy?: 'all' | 'thread';
  /** Whether the breakpoint is verified */
  verified: boolean;
  /**
   * What proved `verified` (issue #673): 'adapter' — a setBreakpoints answer
   * or breakpoint event said so; 'hit' — the only proof so far is a stop that
   * named this breakpoint's id. An adapter answer of "unbound" does not
   * downgrade a hit-proven record: js-debug answers that for a location it
   * cannot map to a source while the breakpoint underneath keeps firing.
   */
  verifiedBy?: 'adapter' | 'hit';
  /** Validation message from DAP adapter */
  message?: string;
  /**
   * Who wrote `message` when it is not the adapter's verdict on this
   * breakpoint (issue #754). `'refusal'`: the adapter refused the last
   * re-send that covered the breakpoint — a note that explains an unverified
   * record and is dropped the moment anything verifies it. `'curated'`: a
   * note of the server's own (capability drift, a re-resolved anchor at
   * restart, never bound), which a refusal never displaces. Absent: the
   * adapter's own words about the breakpoint. Never sent to the adapter.
   */
  messageOrigin?: 'curated' | 'refusal';
  /**
   * The engine-wire funnel's "Not checked (the check failed: …); sent as
   * written." for the last write of this breakpoint (issue #1487): the
   * server's fact, kept in `message` beside the adapter's own words until the
   * next answer to a write of it, whatever later breakpoint events say.
   */
  uncheckedNote?: string;
  /** Breakpoint id assigned by the debug adapter (from setBreakpoints responses / breakpoint events) */
  adapterId?: number;
  /**
   * Durable 1-based line the breakpoint was requested at in every addressing
   * mode (issue #1593). Unlike `line`, which binding responses and events may
   * overwrite with the bound line, `sourceLine` changes only on an approved
   * statement-anchor move. Omitted from public tool answers by
   * `publicBreakpoint`; `requestedLine` keeps its loud-snapping contract.
   */
  sourceLine?: number;
  /**
   * Source file the adapter actually bound the breakpoint in when that is a
   * different file from the request — a source-mapped `.ts` request that
   * js-debug verifies under its generated `dist/*.js` (issue #673). `file`
   * and `line` keep describing the request; this pair says where it landed.
   * Absent when the binding file is the requested one.
   */
  boundFile?: string;
  /** Line in `boundFile` the adapter bound the breakpoint at (issue #673) */
  boundLine?: number;
  /**
   * The line originally requested by the client, recorded before the adapter
   * had a chance to bind elsewhere. Present only in assert/content addressing
   * modes (issue #271); `line` !== `requestedLine` means the adapter snapped
   * the breakpoint. Never sent to the adapter.
   */
  requestedLine?: number;
  /**
   * Content anchor this breakpoint was addressed by (issue #271).
   * restart_debugging re-resolves the anchor against the current file so the
   * breakpoint survives the edit that was the point of the session. Never
   * sent to the adapter.
   */
  anchor?: {
    statement: string;
    nearLine?: number;
  };
}

/**
 * Function breakpoint (issue #271, phase 3): addressed by symbol name via DAP
 * setFunctionBreakpoints. Session-global (not file-scoped); names survive
 * file edits better than lines or statements.
 */
export interface FunctionBreakpoint {
  /** Unique identifier (same UUID namespace as line breakpoints) */
  id: string;
  /** Symbol name the breakpoint is addressed by */
  functionName: string;
  /** Conditional expression (if any) */
  condition?: string;
  /** Whether the breakpoint is verified */
  verified: boolean;
  /** What proved `verified` — see Breakpoint.verifiedBy (issue #673) */
  verifiedBy?: 'adapter' | 'hit';
  /** Validation message from DAP adapter */
  message?: string;
  /** See Breakpoint.messageOrigin (issue #754) */
  messageOrigin?: 'curated' | 'refusal';
  /** See Breakpoint.uncheckedNote (issue #1487) */
  uncheckedNote?: string;
  /** Breakpoint id assigned by the debug adapter */
  adapterId?: number;
  /** Source file the adapter bound the function to (from the DAP response) */
  boundFile?: string;
  /** Line the adapter bound the function to (from the DAP response) */
  boundLine?: number;
}

/**
 * Debug session information
 */
export interface DebugSession {
  /** Unique session ID */
  id: string;
  /** Programming language */
  language: DebugLanguage;
  /** Session name */
  name: string;
  /** Session state (legacy) */
  state: SessionState;
  /** Session lifecycle state */
  sessionLifecycle: SessionLifecycleState;
  /** Execution state */
  executionState?: ExecutionState;
  /** Current file */
  currentFile?: string;
  /** Current line */
  currentLine?: number;
  /** Created timestamp */
  createdAt: Date;
  /** Updated timestamp */
  updatedAt: Date;
  /** Active breakpoints mapped by ID */
  breakpoints: Map<string, Breakpoint>;
}

/**
 * Details of the most recent user-visible stop (issue #214).
 * Auto-continued entry stops are not recorded.
 */
export interface SessionStopInfo {
  /** DAP stop reason, e.g. 'breakpoint', 'exception', 'step', 'pause', 'entry' */
  reason: string;
  /**
   * The adapter-reported reason before policy normalization (e.g. CodeLLDB's
   * 'exception' for a SIGSTOP-delivered pause). Present only when
   * normalization changed the reason.
   */
  rawReason?: string;
  threadId?: number;
  /**
   * Whether the adapter's `stopped` event reported that all threads stopped.
   * `false` means other threads may still be running (e.g. a Java breakpoint
   * with `suspendPolicy: "thread"`), so a pause with no thread named must still
   * be sent to the engine (issue #1599).
   */
  allThreadsStopped?: boolean;
  /** Epoch milliseconds when the stop was observed */
  timestamp: number;
  /** DAP stopped-event description, e.g. the exception class ('ZeroDivisionError') */
  description?: string;
  /** DAP stopped-event text, e.g. the exception message ('division by zero') */
  text?: string;
  /**
   * Best-effort DAP exceptionInfo enrichment for exception stops (issue #243).
   * Requested asynchronously after the pause, so it may appear a moment after
   * the stop is first observable; absent when the adapter doesn't support
   * exceptionInfo or the request failed.
   */
  exceptionInfo?: SessionStopExceptionInfo;
}

/**
 * Lean projection of the DAP exceptionInfo response merged into
 * SessionStopInfo (issue #243).
 */
export interface SessionStopExceptionInfo {
  /** Adapter-specific exception identifier, e.g. the exception class */
  exceptionId: string;
  /** DAP ExceptionBreakMode: 'never' | 'always' | 'unhandled' | 'userUnhandled' */
  breakMode: string;
  description?: string;
  details?: {
    message?: string;
    typeName?: string;
    fullTypeName?: string;
    stackTrace?: string;
  };
}

/**
 * Abstract break-on-exception mode (issue #220). Mapped per-language to
 * concrete DAP exceptionBreakpointFilters by the adapter policy.
 */
export type ExceptionBreakMode = 'uncaught' | 'all' | 'none';

/**
 * One captured debuggee output event (issue #218).
 * Buffered per launch; exposed via the get_output tool and the
 * debug://sessions/{id}/output resource.
 */
export interface SessionOutputEntry {
  /** Public id of the logpoint when the producer can be identified. */
  breakpointId?: string;
  /** Monotonic per-launch sequence number, starting at 1 */
  seq: number;
  /** DAP output category: 'stdout', 'stderr', 'console', 'important', ... ('console' when the adapter omits it) */
  category: string;
  /** Output text as emitted by the adapter (chunking is adapter-defined; may end with a newline) */
  output: string;
  /** Epoch milliseconds when the server received the event */
  timestamp: number;
  /** Present and true when the entry exceeded the per-entry size cap and was cut */
  truncated?: boolean;
  /** Present and true when secret-shaped values were masked in this entry (issue #237) */
  redacted?: boolean;
}

/** Pointers that make an errored session's proxy failure actionable. */
export interface SessionFailureDiagnostics {
  /** Server-host path to the current launch attempt's proxy log. */
  proxyLogPath?: string;
  /** MCP resource URI for remote-safe access to the proxy log, when available. */
  proxyLogResource?: string;
}

/**
 * Public session snapshot returned by create/list operations. Unlike the
 * internal DebugSession, it carries no live handles and adds observed
 * runtime facts (exitCode, exposure). The session list adds a stop projection.
 */
export interface DebugSessionInfo {
  id: string;
  language: DebugLanguage;
  name: string;
  /**
   * Read-only in the type: a snapshot is read. The server writes a live
   * session's state in its session store (#1362).
   */
  readonly state: SessionState;
  createdAt: Date;
  updatedAt?: Date; // Optional, as it might not always be present or needed for list views
  /** Debuggee exit code from the DAP 'exited' event, when the adapter reports one */
  exitCode?: number;
  /** The adapter's reading of the program's end (issue #877): a note and data such as `availableDevices`. */
  programEnd?: { note?: string; data?: Record<string, unknown> };
  /** Present when the session is in ERROR because its proxy failed. */
  diagnostics?: SessionFailureDiagnostics;
  /**
   * Present (`true`) while the current launch runs with the debugger off:
   * the launch carried `noDebug: true` and the adapter honours it (issue
   * #710), so no breakpoint can bind. A projection of the session's
   * `launchDebuggerOff` record, made only while the launch is live
   * (initializing, running or paused) — see `isDebuggerOff` in
   * `src/session/debugger-off.ts` (issue #749).
   */
  debuggerDisabled?: boolean;
  /**
   * Live DAP mirror endpoint from expose_session (issue #217), host/port
   * only — the attach token is returned solely by the expose_session tool.
   */
  exposure?: { host: string; port: number };
  /**
   * The session that spawned this one (the session tree, issue #1081):
   * present on child rows only. A child is created by the server when the
   * adapter reports a process the debuggee started (debugpy's
   * `startDebugging`), never by `create_debug_session`; it inherits the
   * parent's `language` and carries the adapter's own name for the process.
   */
  parentSessionId?: string;
}


/**
 * Variable information
 */
export interface Variable {
  /** Variable name */
  name: string;
  /** Variable value */
  value: string;
  /** Variable type */
  type: string;
  /** Whether the variable is expandable */
  expandable: boolean;
  /** Variable children (for complex objects) */
  children?: Variable[];
  /** Present and true when the value was masked as a secret (issue #237) */
  redacted?: boolean;
  /** Present and true when the value was cut at the per-variable size cap (issue #359) */
  truncated?: boolean;
}

/**
 * Stack frame information
 */
export interface StackFrame {
  /** Frame ID */
  id: number;
  /** Frame name */
  name: string;
  /** Source file */
  file: string;
  /** Line number */
  line: number;
  /** Column number */
  column?: number;
  /**
   * True when `file` is a label rather than an openable path: the adapter
   * reported the source with a non-zero DAP `sourceReference` and no
   * placeholder path (js-debug for a source-mapped original the package did
   * not ship, issue #655; CodeLLDB for a native frame without debug info it
   * names `@symbol`, issue #816), or the paused frame the display filter kept
   * carries a relative label (the JDI bridge's `java/io/PrintStream.java`,
   * issue #672). What it means under each adapter is the policy's to say
   * (`describeUnresolvedSource`); the `get_stack_trace` note carries it.
   */
  unresolvedSource?: boolean;
  /**
   * True for a frame the exception at this stop has already left (issue
   * #1143): its variables are readable, but execution is not in it and a
   * step does not continue from it. The first frame without the flag is
   * where the program is paused. Absent on every other frame, and on every
   * stop whose frame 0 is live.
   */
  unwound?: true;
}

/**
 * Debug location information
 */
export interface DebugLocation {
  /** Source file */
  file: string;
  /** Line number */
  line: number;
  /** Column number */
  column?: number;
  /** Source code around the location */
  sourceLines?: string[];
  /** The specific line number in the source lines array that corresponds to the current location */
  sourceLine?: number;
}
