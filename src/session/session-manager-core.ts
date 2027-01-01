/**
 * Core session management functionality including lifecycle, state management,
 * and event handling.
 */
import { idleLogOutcome, withChildWarnings, adapterExitNote, diagnosticNote, endingFor, type EndingFields } from './endings/composer.js';
import { bindStop, observeStep } from './inspection/bound-stop-reader.js';
import { resumeScope, stopOrder } from '../proxy/stop-order.js';
import { EventEmitter } from 'events';
import { visibleTo } from '../server/owner-key.js';
import { IDLE_EXPIRY_RECORD_LIMIT, type IdleExpiryRecord } from './idle-policy.js';
import {
  SessionState, SessionLifecycleState, DebugLanguage, DebugSessionInfo, mapLegacyState,
  isTerminalSessionState, AdapterPolicy, SessionOutputEntry, redactSecretsInString
} from '@debugmcp/shared';
import type {
  AttachFootprint,
  Breakpoint,
  DapClientBehavior,
  FunctionBreakpoint,
  LogMessageChecker,
  LogpointGateContext,
  ProgramEndExplanation,
  StackFrame,
  StopTopFrameLine
} from '@debugmcp/shared';
import { isBreakpointId, toInitialBreakpoint, uncheckedNoteField } from '@debugmcp/shared';
import { USER_BREAK_REASONS, BREAKPOINT_STOP_REASONS, privateStateNotice, privateStatePath } from '@debugmcp/shared';
import { stopProvesDebuggerOn } from './debugger-off.js';
import { StateShadow, shadowMode } from './machine/shadow.js';
import type { StateWrite, TestSetupWrite } from './machine/transition-table.js';
import { isRedactionEnabled } from '../utils/redaction-mode.js';
import { isSnapshotEnabled } from '../utils/snapshot-mode.js';
import { getVariableAccessMode, type VariableAccessMode } from '../utils/variable-access.js';
import type { FrameSummary } from './inspection/frame-anchor-resolver.js';
import { ValidationResultCache } from '../utils/language-availability.js';
import { unexpectedExitReason } from '../proxy/exit-reason.js';
import { EndingEvidence, classifyEnding } from './endings/evidence.js';

import { SessionStore, ManagedSession, borrowsProgram } from './session-store.js';
import type { UnhitBreakpointSummary } from './breakpoints/launch-warnings.js';
import type { ListedSession, ChildReleaseCause, ToolchainValidationState } from './session-store.js';
import { OutputRingBuffer } from './output-buffer.js';
import {
  beginProxyGeneration,
  clearPauseIntent,
  getCurrentPauseIntent
} from './execution/pause-intent.js';
import { recordStopScope } from './execution/stop-scope.js';
import { describeTreeAnswer } from './execution/tree-settle.js';
import { DebugProtocol } from '@vscode/debugprotocol'; 
import { 
  IFileSystem, 
  INetworkManager, 
  ILogger,
  IEnvironment
} from '@debugmcp/shared';
import { ISessionStoreFactory } from '../factories/session-store-factory.js';
import { IProxyManager, type ChildReportedEvent } from '../proxy/proxy-manager.js';
import { isChildProxyView } from '../proxy/child-proxy-view.js';
import { maxChildSessions, MAX_CHILD_SESSIONS_ENV } from './child-session-cap.js';
import { connectionBehaviorOf } from './connection-behavior.js';
import { rootOfTree, runFactsOf, tracksProgramTarget } from './run-facts.js';
import { releaseAttachedTarget, type TargetRelease } from './attach/target-release.js';
import { IProxyManagerFactory } from '../factories/proxy-manager-factory.js';
import type { BreakpointSyncResult, FunctionBreakpointSyncResult } from '../proxy/dap-proxy-interfaces.js';
import { CHILD_RELEASE_COMMAND } from '../proxy/dap-proxy-interfaces.js';
import { consumeChildOrigin } from '../utils/child-origin-events.js';
import { isPidAlive } from '../utils/jvm-orphan-reaper.js';
import { IAdapterRegistry } from '@debugmcp/shared';
import {
  collectProxyFailureDiagnostics,
  logProxyFailure,
  type ProxyFailureDiagnostics,
  lastAdapterStderrLine,
  quotesAdapterStderrLine
} from './launch/proxy-failure-diagnostics.js';
import type { AnchorResolution } from './breakpoints/anchor-resolution.js';
import { LogMessageCheckers, unavailableChecker } from './log-message-checkers.js';
import { checkLogpoints, clearLogMessageCheck, type LogpointCheckNote } from './breakpoints/logpoint-checks.js';
import {
  applyBoundLocation,
  applyHitBreakpointIds,
  keepHitProven,
  normalizeBreakpointAnswer,
  mirrorsBreakpointsToChild,
  recordTreeVerifiedBreakpoint,
  resetBinding,
  samePath,
  setAdapterMessage,
  setCuratedMessage,
  settleStoredMessage,
  soleHolderOf,
  stampRefusalMessage
} from './breakpoints/hit-verification.js';


// Custom launch arguments interface extending DebugProtocol.LaunchRequestArguments
export interface CustomLaunchRequestArguments extends DebugProtocol.LaunchRequestArguments {
  stopOnEntry?: boolean;
  justMyCode?: boolean;
}

/**
 * The `data` bag a debug operation returns alongside its state.
 *
 * A closed set of typed common fields rather than a discriminated union:
 * `startDebugging` alone returns three shapes (dry run, launch, toolchain
 * refusal) and `restartDebugging` spreads whatever the launch produced, so a
 * union would force narrowing at every server read for no gain. Keeping the
 * optional field set closed makes misspelled reads and writes fail typecheck.
 */
export interface DebugResultData extends ProxyFailureDiagnostics {
  /** Human-readable status for the tool result. */
  message?: string;
  /** Advisory notes joined by the operation (unbound breakpoints, dropped keys, ...). */
  warning?: string;
  /**
   * The debuggee is still running and the operation completes asynchronously.
   * Shared rather than step-specific: `pause` reports it too when its grace
   * window elapses before a `stopped` event arrives.
   */
  pending?: boolean;
  /** Dry-run response fields. */
  dryRun?: boolean;
  command?: string;
  script?: string;
  /** Launch result fields. */
  reason?: string;
  stopOnEntrySuccessful?: boolean;
  toolchainValidation?: ToolchainValidationState;
  /**
   * Run-to-completion fields (issue #701): set when the launch ended before
   * any user-visible stop. `exitCode` only when the debuggee reported one.
   */
  exitCode?: number;
  processEnded?: true;
  released?: true;
  connectionClosedBy?: 'server' | 'adapter';
  detail?: string;
  unhitBreakpoints?: UnhitBreakpointSummary[];
  /** Last non-empty output lines captured on this session for a non-zero exit (issues #1254, #1136). */
  outputTail?: string[];
  /** Restart result fields. */
  breakpointsReapplied?: number;
  outputReset?: boolean;
  /** The restart went through the adapter's own restart request — same process, output buffer kept (issue #876). */
  hotRestart?: boolean;
  anchorResolution?: AnchorResolution;
  /**
   * Detach result field (issue #763): whether the paused target was resumed
   * ahead of the disconnect — `false` when the policy asked for it and the
   * continue was refused (`warning` then says so). Absent when the policy
   * asks for no resume or the target was not paused.
   */
  resumedBeforeDetach?: boolean;
  /** The logpoints whose check has something to say (issues #1334, #1349): launch, restart and attach answers. */
  logMessageChecks?: LogpointCheckNote[];
}

/**
 * Where the debuggee is stopped, as a result payload reports it.
 *
 * Always derived from the top `StackFrame`, so it is defined as that frame's
 * location fields rather than restated: `column` is optional on `StackFrame`
 * too, so the wire shape is exactly what the five hand-copied literals this
 * replaces produced.
 */
export type StopLocation = Pick<StackFrame, 'file' | 'line' | 'column' | 'unresolvedSource'>;

/**
 * What a location-bearing answer (pause, step, wait_for_stop, and a launch
 * that stopped) carries about where the stop landed, read through the frame-anchor resolver (issue
 * #904): the first visible frame when the stack could be read; the thread
 * the answer is anchored on, only when it is not the thread the stop was
 * reported on; and a note when there is something to say — a sibling
 * thread adopted, or no frame of the shown stack being program code.
 */
export type StopLandingFields = {
  location?: StopLocation;
  threadId?: number;
  note?: string;
};

/**
 * The exception half of a stop snapshot (issue #982): what the adapter
 * reported, secret-redacted — the stop event's description/text, topped up
 * with whatever exceptionInfo had merged by the time the answer was built
 * (never awaited). All fields optional: a CodeLLDB panic relabel reports
 * nothing, and then the whole object is omitted.
 */
export interface SnapshotException {
  type?: string;
  message?: string;
  /** exceptionInfo's description, only when it adds to `message`. */
  details?: string;
}

/**
 * One entry of a snapshot's `changedVariables` (issue #1140). The side that
 * does not exist is left out, and a flag says why — no placeholder stands in
 * for a value, because any text can be a value:
 *
 * - `{ before, after }`: the value changed;
 * - `{ after, new: true }`: the variable was not among the locals last shown;
 * - `{ before, gone: true }`: it was, and is no longer among the locals.
 *
 * A flag is only set when it is known. The locals a snapshot shows are
 * capped, so a name missing from a list that was cut may simply not have
 * fitted, and a failed scope read also makes a list incomplete. A variable
 * absent from an incomplete previous list is `{ after }` with no
 * `new`, and one absent from an incomplete current list is not listed at all.
 */
export interface ChangedVariable {
  /** The value last shown. Absent for a variable that was not among the locals last shown. */
  before?: string;
  /** The value now. Absent for a variable that is no longer among the locals. */
  after?: string;
  /** The variable was not there at the previous stop, whose list was complete. */
  new?: true;
  /** The variable is no longer among the locals, whose list is complete. */
  gone?: true;
}

/**
 * The bounded state snapshot a PAUSED answer carries (issue #982), composed
 * from the landing read's own stack: top visible frames, flat redacted
 * top-frame locals under tight caps, and the exception when the stop is one.
 * Orientation, not navigation — get_local_variables / get_variables remain
 * the way to go deeper.
 */
export interface StopSnapshot {
  exception?: SnapshotException;
  frames: FrameSummary[];
  locals?: Record<string, string>;
  /**
   * In place of `locals` on a repeated stop in the same frame (issue #983):
   * only what differs from the locals last shown, one entry per variable —
   * a changed value, a variable that appeared, a variable that left scope
   * (`ChangedVariable`, issue #1140). An empty object means nothing visible
   * changed — that is information.
   */
  changedVariables?: Record<string, ChangedVariable>;
  /** What was cut, pointing at get_local_variables for the full list. */
  truncation?: string;
  /** What expired or was withheld, and any locals anchor note. */
  note?: string;
}

/** The landing fields plus the snapshot: what every stop answer may carry. */
export type StopAnswerFields = StopLandingFields & { snapshot?: StopSnapshot };

/**
 * What a step operation returns: `message` is always set, plus where it
 * landed. `stopReason`/`rawStopReason` and `lastStop` (redacted, matching
 * `wait_for_stop` and `continue_execution`, issue #1614) are present only when
 * the stop that ended the step was recorded and was not the step itself (issue
 * #678) — a breakpoint or exception that fired first, or a pause from elsewhere.
 */
export type StepResultData = DebugResultData & StopAnswerFields & {
  message: string;
  stopReason?: string;
  rawStopReason?: string;
  lastStop?: import('./inspection/arrival.js').PublishedStop;
};

/**
 * What a pause returns. `stopReason`/`rawStopReason` are present only when
 * this pause's own stop was recorded (never a stale earlier one), and
 * `location` only when the stack was readable by the time it settled.
 */
export type PauseResultData = DebugResultData & StopAnswerFields & {
  message: string;
  stopReason?: string;
  rawStopReason?: string;
};

/**
 * What wait_for_stop returns (issue #849): `message` always. For a paused
 * session, the stop record the session listing shows and — when the stack was
 * readable — where it is. A session that ended keeps `lastStop` only for a
 * stop that landed during the wait itself. The other two answers use
 * `DebugResultData`'s own fields: `exitCode` for a session that ended and
 * reported one, `pending` when the timeout passed first.
 */
/** How much of the output's tail a policy reads the program's end from (issue #877). */
const PROGRAM_END_OUTPUT_TAIL_CHARS = 8000;

/**
 * Ceiling on the entire held-stop source lookup (issue #1097), including
 * the stack request and file read. If either stalls, keep the adapter's
 * reason. The same bound as the exceptionInfo enrichment.
 */
const TOP_FRAME_LINE_TIMEOUT_MS = 3000;

/**
 * One descendant in a `children` answer (the session tree, issue #1081):
 * the row's id, the adapter's name for the process, its state, and the
 * session that spawned it — listed depth first in adoption order, the order
 * the tree-aware wait selects in.
 */
export interface ChildSessionSummary {
  sessionId: string;
  name: string;
  state: SessionState;
  parentSessionId: string;
}

/**
 * When a launch or restart answers `state: 'running'` on the root while an
 * adopted child session is already genuinely `paused`, its stop landing and
 * bounded snapshot ride here (issue #1150) so the caller can inspect, step,
 * or continue `sessionId` immediately without spending an extra wait_for_stop
 * turn. Never set for a child that is running, stopped, or in error.
 */
export interface PausedChildSummary extends StopAnswerFields {
  sessionId: string;
  name: string;
  state: SessionState.PAUSED;
  reason: string;
  context?: {
    lineContent: string;
    surrounding: Array<{ line: number; content: string }>;
  };
}

/**
 * What an answer on a session with a tree carries
 * (docs/architecture/session-tree.md, "wait_for_stop is tree-aware").
 */
export interface TreeAnswerFields {
  /** Every descendant with its state; absent when the session has none. */
  children?: ChildSessionSummary[];
  /**
   * Reports released without adoption in this session's subtree during
   * this run (beyond the cap, or a failed adoption whose release the adapter
   * confirmed): a running total, never consumed, so concurrent waiters read
   * the same number.
   */
  childrenReleased?: number;
  /** Descendants this operation closed (a relaunch, a close) — when any. */
  childrenClosed?: number;
}

export type WaitForStopResultData = DebugResultData & StopAnswerFields & TreeAnswerFields & {
  /**
   * The session this answer is about (issue #1081): the one asked for, or the
   * descendant the tree-aware selection named — the id to inspect, step and
   * continue with.
   */
  sessionId: string;
  message: string;
  lastStop?: import('./inspection/arrival.js').PublishedStop;
  /**
   * What the adapter read into the program's end (issue #877; e.g. the Dart policy's
   * `availableDevices`), for a session that ended — the same shape the session listing
   * carries. Nested so the tool handler can hoist its data beside the message without
   * knowing the keys; the note is already in `message`.
   */
  programEnd?: ProgramEndExplanation;
};

/**
 * What a launch (start_debugging, and restart_debugging, which replays one)
 * returns: the common fields — `reason`/`stopOnEntrySuccessful` for a stop,
 * the run-to-completion fields for a program that ended, `pending` for one
 * still running when the hold elapsed — plus, for a stop, where it landed
 * (issue #951): the same landing read a step, a pause or wait_for_stop makes,
 * so the answer names the frame the program is paused in and the handler can
 * read the line and the build behind it.
 */
export type LaunchResultData = DebugResultData & StopAnswerFields & TreeAnswerFields & {
  /** Present on launch/restart running answers when an adopted child is already paused (#1150). */
  pausedChild?: PausedChildSummary;
};

/**
 * What a detach returns on top of the common fields (the session tree, issue
 * #1081): the children whose detach was acknowledged, or a
 * terminating detach closed.
 */
export type DetachResultData = DebugResultData & Pick<TreeAnswerFields, 'childrenReleased' | 'childrenClosed'> & {
  /** Attach side effects that survive this detach (#1288). */
  note?: string;
  /** What the run's attach left in its target (issue #1261); the server words it. */
  attachFootprint?: AttachFootprint;
};

/**
 * Rows removed by this close and the observations on each connection.
 * The top-level fate fields describe only the named session.
 */
export interface CloseSessionOutcome {
  endingAnswer?: EndingFields;
  closed: boolean;
  /** Every id removed, deepest first then the named session. */
  closedSessionIds: string[];
  /** Closed ids whose targets were released, captured as each session was closed. */
  releasedSessionIds?: string[];
  childAnswers?: Map<string, EndingFields & { stopFailed?: string }>;
  /** Descendants closed with the named session, when any. */
  childrenClosed?: number;
  /** An observed program exit on the named connection. */
  processEnded?: true;
  /** The named connection acknowledged its detach. */
  released?: true;
  /**
   * The named session borrowed its program and nothing acknowledged the
   * detach (issue #1148): why. Neither `released` nor `processEnded` is set.
   */
  releaseUnconfirmed?: string;
  /**
   * Stopping the named session's worker failed, and why (issue #1325). The
   * row is removed all the same, so whether the worker's connection to the
   * adapter was closed is not something the close saw.
   */
  stopFailed?: string;
  /** What the closed root's attach left in its target (issue #1261); the server words it. */
  attachFootprint?: AttachFootprint;
}

/** What a close did to the program its session borrowed, as the close answer states it. */
interface BorrowedProgramFate {
  released: boolean;
  processEnded: boolean;
  unconfirmed?: string;
}

/** The close answer's reading of the release it sent (issue #1325). */
function fateOfRelease(release: TargetRelease): BorrowedProgramFate {
  switch (release.fate) {
    case 'released':
      return { released: true, processEnded: false };
    case 'program-ended':
      return { released: false, processEnded: true };
    case 'unconfirmed':
      return { released: false, processEnded: false, unconfirmed: release.reason };
  }
}

/**
 * What a successful attach returns on top of the common fields: the same
 * landing an ordinary stop answer carries (issue #982 gave attach parity —
 * location/threadId/note/snapshot; before that only the `note` survived,
 * issue #900).
 */
export type AttachResultData = DebugResultData & StopAnswerFields & {
  /** What the attach left in its target (issue #1261), on success and failure; the server words it. */
  attachFootprint?: AttachFootprint;
};

export interface DebugResult<TData extends DebugResultData = DebugResultData> {
  success: boolean;
  state: SessionState;
  error?: string;
  data?: TData;
  canContinue?: boolean;
  // Machine-readable error identity for tests and callers (avoid string assertions)
  errorType?: string; // e.g., 'PythonNotFoundError'
  errorCode?: number; // e.g., -32602 (MCP InvalidParams)
}

/**
 * Complete dependencies for SessionManager
 */
export interface SessionManagerDependencies {
  fileSystem: IFileSystem;
  networkManager: INetworkManager;
  logger: ILogger;
  proxyManagerFactory: IProxyManagerFactory;
  sessionStoreFactory: ISessionStoreFactory;
  environment: IEnvironment;
  adapterRegistry: IAdapterRegistry;
}

declare module './session-store.js' {
  interface ManagedSession {
    ending?: EndingEvidence;
  }
}

/**
 * Configuration for SessionManager
 */
export interface SessionManagerConfig {
  /**
   * Where session logs go: the embedder's own choice, used as given (the server passes
   * `sessions` next to `--log-file`). Without one, `sessions` in this account's private
   * state directory, decided at each use: a server runs for days, and a directory that was
   * lost must not be used on under its old name.
   */
  logDirBase?: string;
  defaultDapLaunchArgs?: Partial<CustomLaunchRequestArguments>;
}

/**
 * Core session management functionality.
 *
 * Emits:
 * - 'output-captured' (sessionId: string, entry: SessionOutputEntry) — a debuggee
 *   output event was appended to the session's output buffer (issue #218).
 */
export abstract class SessionManagerCore extends EventEmitter {
  protected sessionStore: SessionStore;
  private readonly configuredLogDirBase?: string;
  protected get logDirBase(): string {
    return this.configuredLogDirBase || privateStatePath('sessions');
  }
  protected logger: ILogger;
  protected fileSystem: IFileSystem;
  protected networkManager: INetworkManager;
  protected environment: IEnvironment;
  protected proxyManagerFactory: IProxyManagerFactory;
  protected sessionStoreFactory: ISessionStoreFactory;
  public adapterRegistry: IAdapterRegistry;

  protected defaultDapLaunchArgs: Partial<CustomLaunchRequestArguments>;

  // A relaunched session may outlive several independently settling views.
  private readonly endingViews = new WeakSet<IProxyManager>();
  protected sessionEventHandlers = new WeakMap<IProxyManager, Map<string, (...args: unknown[]) => void>>();

  /**
   * Who wants to know when a session's state changes (issue #849): told after
   * every `_updateSessionState` transition and when the session is removed.
   * A plain per-session registry rather than an EventEmitter channel, so any
   * number of concurrent waits stays clear of the emitter's listener ceiling.
   */
  private readonly sessionStateListeners = new Map<string, Set<() => void>>();

  /**
   * Who wants to know when a session's subtree changes (the session tree,
   * issue #1081): told after every transition of the session or any
   * descendant — a child's first transition is its adoption — and after any
   * of them is removed. The tree-aware wait_for_stop subscribes here.
   */
  private readonly subtreeListeners = new Map<string, Set<() => void>>();

  /** Do not admit new descendants while an explicit close or relaunch tears down a subtree. */
  private readonly closingSubtrees = new Map<string, number>();

  /**
   * TTL cache for launch-gate toolchain probes (issue #360) — shares the
   * semantics of the list_supported_languages cache so repeated
   * start_debugging calls don't re-probe toolchains.
   */
  protected launchValidationCache = new ValidationResultCache();

  /**
   * The idle policy's clocks (issue #1025, step 2): last activity per ROOT
   * session id — a tool call naming any session in a tree refreshes its root,
   * and only roots expire. Cleared when the root is removed.
   */
  private readonly lastActivityAt = new Map<string, number>();
  /** Roots a tool call in flight protects from idle expiry, with the number of holds (issue #1127). */
  private readonly idleHolds = new Map<string, number>();
  /**
   * Sessions the idle sweep is closing right now, each with the promise that
   * settles when its close is over and recorded (issue #1127). Set before the
   * close's first await, so a call that names one of them can wait for the
   * outcome instead of running against a session that is being torn down.
   * The owner scope rides along: a child's row is removed before the tree's
   * close is over, and a caller outside the scope must not be made to wait
   * on an id that, for it, does not exist.
   */
  private readonly idleClosing = new Map<string, { over: Promise<void>; ownerKey: string | undefined }>();
  /** What the idle sweep closed, by session id, oldest first and bounded (issue #1025). */
  private readonly idleExpired = new Map<string, IdleExpiryRecord>();

  /**
   * The processes that check logpoint messages on a run's own runtime (issues
   * #1334, #1349), keyed by root session. A run's checkers end with the run
   * (its root's state goes terminal, or the root is removed), with the
   * session's close (awaited below) and with closeAllSessions.
   */
  protected readonly logMessageCheckers: LogMessageCheckers;
  /**
   * The transition table's shadow check (src/session/machine/shadow.ts):
   * every gate call and every note is judged against the table and recorded.
   * It observes only; nothing it records changes a state or an answer.
   */
  protected readonly stateShadow: StateShadow;

  /**
   * Constructor with full dependency injection
   */
  constructor(
    config: SessionManagerConfig,
    dependencies: SessionManagerDependencies
  ) {
    super();
    this.logger = dependencies.logger;
    this.fileSystem = dependencies.fileSystem;
    this.networkManager = dependencies.networkManager;
    this.environment = dependencies.environment;
    this.proxyManagerFactory = dependencies.proxyManagerFactory;
    this.sessionStoreFactory = dependencies.sessionStoreFactory;
    this.adapterRegistry = dependencies.adapterRegistry;
    
    this.sessionStore = this.sessionStoreFactory.create();
    this.configuredLogDirBase = config.logDirBase;
    this.defaultDapLaunchArgs = config.defaultDapLaunchArgs || {
      stopOnEntry: false,
      justMyCode: true
    };

    this.stateShadow = new StateShadow({
      logger: () => this.logger,
      rootOf: (session) => this.rootOf(session as ManagedSession),
      descendantsOf: (session) => this.descendantsDeepestFirst(session.id).length
    });

    this.fileSystem.ensureDirSync(this.logDirBase);
    this.logMessageCheckers = new LogMessageCheckers({
      logger: this.logger,
      // The run is the tree's: it lasts while the root or any descendant is being debugged.
      watch: (sessionId, listener) => this.onSubtreeStateChange(sessionId, listener),
      runEnded: (sessionId) => {
        const session = this.sessionStore.get(sessionId);
        return !session || [session, ...this.descendantsDeepestFirst(sessionId)].every((s) => isTerminalSessionState(s.state));
      }
    });
    this.logger.info(`[SessionManager] Initialized. Session logs will be stored in: ${this.logDirBase}`);
    // The adapters' caches and helpers live in the state directory whatever the log directory
    // is: when it is not in its usual place, say which one is used and why.
    try {
      const notice = privateStateNotice();
      if (notice) {
        this.logger.warn(`[SessionManager] ${notice}`);
      }
    } catch {
      // No state directory to be had: each user of it reports that when it needs one.
    }
  }

  /**
   * Secret redaction of tool-facing values (issue #237): on unless the
   * environment opts out via DEBUG_MCP_NO_REDACT. Read per call — cheap, and
   * keeps construction order irrelevant.
   */
  protected redactionEnabled(): boolean {
    return isRedactionEnabled(this.environment);
  }

  /** Stop-snapshot switch (issue #982): on unless DEBUG_MCP_NO_SNAPSHOT opts out. */
  protected snapshotEnabled(): boolean {
    return isSnapshotEnabled(this.environment);
  }

  /**
   * Least-privilege variable access mode (issue #237). The snapshot reads it
   * so auto-locals never bypass what the inspection tools enforce.
   */
  protected variableAccessMode(): VariableAccessMode {
    return getVariableAccessMode(this.environment);
  }

  /**
   * The write-time redaction every buffer entry gets (issue #237): the text
   * to store and whether anything was masked, so the entry can be flagged.
   */
  private redactForBuffer(text: string): { text: string; redacted: boolean } {
    if (!this.redactionEnabled()) {
      return { text, redacted: false };
    }
    const result = redactSecretsInString(text);
    return result.redacted ? { text: result.value, redacted: true } : { text, redacted: false };
  }

  async createSession(params: { language: DebugLanguage; name?: string; executablePath?: string; ownerKey?: string; }): Promise<DebugSessionInfo> {
    const createParams = {
      language: params.language,
      name: params.name,
      executablePath: params.executablePath,
      // The caller's scope (issue #1025, step 2); absent = the shared anonymous scope.
      ...(params.ownerKey !== undefined ? { ownerKey: params.ownerKey } : {})
    };
    const sessionInfo = this.sessionStore.createSession(createParams);
    this.touchActivity(sessionInfo.id);
    this.logger.info(`[SessionManager] Created new session: ${sessionInfo.name} (ID: ${sessionInfo.id}), state: ${sessionInfo.state}`);
    return sessionInfo;
  }

  /**
   * Whether a caller in `callerKey`'s scope may see and drive this session
   * (issue #1025, step 2). An unknown id is visible to nobody. The key lives on
   * the managed row only, so the public listing never carries it.
   */
  isSessionVisibleTo(sessionId: string, callerKey: string | undefined): boolean {
    const session = this.sessionStore.get(sessionId);
    return session !== undefined && visibleTo(session.ownerKey, callerKey);
  }

  /**
   * The public listing, filtered to the caller's scope (issue #1025, step 2).
   * The owner keys are read off the managed rows themselves, never through a
   * lookup by id: a lookup can be hidden for the current call (session-scope),
   * and a session whose key cannot be read must not pass for an anonymous one.
   */
  getSessionsVisibleTo(callerKey: string | undefined): ListedSession[] {
    const visible = new Set(
      this.sessionStore.getAllManaged()
        .filter((session) => visibleTo(session.ownerKey, callerKey))
        .map((session) => session.id)
    );
    return this.sessionStore.getAll().filter((info) => visible.has(info.id));
  }

  /**
   * Activity for the idle policy (issue #1025, step 2): a tool call naming any
   * session in a tree refreshes the tree's root; only roots have a clock. An
   * unknown id is a no-op. The dispatch stamps it when a call starts and again
   * when it answers, so the clock runs from the END of the last call (issue
   * #1127): a slow launch does not use up the window it was made in.
   */
  touchActivity(sessionId: string): void {
    const session = this.sessionStore.get(sessionId);
    if (!session) {
      return;
    }
    this.lastActivityAt.set(this.rootOf(session).id, Date.now());
  }

  /**
   * A tool call on a session, for the idle policy (issue #1127): stamps the
   * tree's clock, holds the tree while the call runs, and hands back the
   * release — which ends the hold and stamps the clock again, so the window
   * starts over when the call answers. The root is captured here: a call that
   * removes the session it named (closing a child) still restarts the clock of
   * the tree it was working on. The dispatch takes it for every tool that
   * names a session; create_debug_session takes it around the attach it runs
   * itself, on the session it just made. Releasing twice is harmless, and an
   * unknown id yields a no-op.
   */
  holdForCall(sessionId: string): () => void {
    const session = this.sessionStore.get(sessionId);
    if (!session) {
      return () => undefined;
    }
    const rootId = this.rootOf(session).id;
    this.lastActivityAt.set(rootId, Date.now());
    const releaseHold = this.holdIdle(rootId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseHold();
      // Only a root that is still there has a clock to restart.
      if (this.sessionStore.get(rootId)) {
        this.lastActivityAt.set(rootId, Date.now());
      }
    };
  }

  /**
   * Protect a session's tree from idle expiry while a tool call naming it is
   * in flight (issue #1127; first wait_for_stop alone, issue #1025 step 2).
   * Returns the release; releasing twice is harmless, and an unknown id yields
   * a no-op pair. Callers want holdForCall, which also keeps the clock.
   */
  holdIdle(sessionId: string): () => void {
    const session = this.sessionStore.get(sessionId);
    if (!session) {
      return () => undefined;
    }
    const rootId = this.rootOf(session).id;
    this.idleHolds.set(rootId, (this.idleHolds.get(rootId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (this.idleHolds.get(rootId) ?? 1) - 1;
      if (remaining > 0) {
        this.idleHolds.set(rootId, remaining);
      } else {
        this.idleHolds.delete(rootId);
      }
    };
  }

  /**
   * The idle policy's sweep (issue #1025, step 2): close every root whose tree
   * has seen no tool call for `windowMs` and is not held, through the normal
   * close cascade (a launch root closes its subtree, an attach root releases
   * its targets). Skipped entirely while a client is attending the process,
   * and when the window is 0 (the policy is off). Answers the closed root ids.
   */
  async sweepIdle(windowMs: number, options: { now?: number; attended?: boolean | (() => boolean) } = {}): Promise<string[]> {
    const attended = (): boolean =>
      typeof options.attended === 'function' ? options.attended() : options.attended === true;
    if (windowMs <= 0 || attended()) {
      return [];
    }
    const now = options.now ?? Date.now();
    const closed: string[] = [];
    const roots = this.sessionStore.getAllManaged().filter((session) => !session.parentSessionId);
    for (const root of roots) {
      const last = this.lastActivityAt.get(root.id);
      if (last === undefined) {
        // A root with no clock yet (not created through createSession): start it now.
        this.lastActivityAt.set(root.id, now);
        continue;
      }
      const idleMs = now - last;
      if (idleMs <= windowMs || this.idleHolds.has(root.id)) {
        continue;
      }
      // Asked again right before each close: a client that arrived while an
      // earlier close in this sweep ran stops the rest.
      if (attended()) {
        break;
      }
      this.logger.info(
        `Closing idle debug session ${root.id} (idle ${Math.round(idleMs / 1000)}s): ` +
        `no tool call named it or its tree for ${Math.round(windowMs / 1000)}s`
      );
      // Which sessions of the tree had no running program when the policy came
      // for it: never launched, or already over. Read now, at the decision —
      // the close removes the rows, and a child that ends during the cascade
      // was running when the policy decided. A child an earlier detach
      // released can still have a recorded detach on its stopped row.
      // (The attach root that detach left behind is: nothing is attached to
      // it any more, so it reads "closed" beside its children's "released".)
      const tree = [root, ...this.descendantsDeepestFirst(root.id)];
      const withoutProgram = new Set(
        tree
          .filter((session) =>
            (session.state === SessionState.CREATED || isTerminalSessionState(session.state)) &&
            (!session.parentSessionId || !session.ending?.acts.some(a => a.kind === 'detach')))
          .map((session) => session.id)
      );
      // Marked before the first await (issue #1127): from here the tree is
      // being closed, and a call that names it now waits for the outcome —
      // idleCloseInFlight — rather than run against a session mid-teardown.
      // Settled only after the records are written, so the waiter finds them.
      let closeIsOver!: () => void;
      const closing = { over: new Promise<void>((resolve) => { closeIsOver = resolve; }), ownerKey: root.ownerKey };
      for (const session of tree) {
        this.idleClosing.set(session.id, closing);
      }
      try {
        await this.closeIdleTree(root, { now, idleMs, windowMs, withoutProgram });
      } finally {
        for (const session of tree) {
          if (this.idleClosing.get(session.id) === closing) {
            this.idleClosing.delete(session.id);
          }
        }
        closeIsOver();
      }
      closed.push(root.id);
    }
    return closed;
  }

  /** One idle expiry: the close, the record each closed session leaves, and the log line. */
  private async closeIdleTree(
    root: ManagedSession,
    decision: { now: number; idleMs: number; windowMs: number; withoutProgram: ReadonlySet<string> }
  ): Promise<void> {
    const { now, idleMs, windowMs, withoutProgram } = decision;
    const ownerKey = root.ownerKey;
    const report = await this.closeSessionReporting(root.id);
    if (!report.closed) {
      return;
    }
    // An attach root's close releases its targets; a launch root's ends its
    // program; a session with nothing running had nothing done to it.
    const outcomeOf = (sessionId: string): IdleExpiryRecord['outcome'] => {
      const child = report.childAnswers?.get(sessionId);
      if (child?.released) return 'released';
      if (child?.warning) return 'unconfirmed';
      if (withoutProgram.has(sessionId)) {
        return 'closed';
      }
      // A borrowed root whose detach nothing acknowledged (issue #1148) is
      // neither: the close did not see what became of its process.
      if (sessionId === root.id && report.releaseUnconfirmed !== undefined) {
        return 'unconfirmed';
      }
      return sessionId === root.id && report.released ? 'released' : 'ended';
    };
    for (const sessionId of report.closedSessionIds) {
      const outcome = outcomeOf(sessionId);
      const child = report.childAnswers?.get(sessionId);
      this.recordIdleExpiry({
        sessionId,
        rootId: root.id,
        ...(ownerKey !== undefined ? { ownerKey } : {}),
        closedAt: now,
        idleMs,
        windowMs,
        outcome,
        // The connection is said to be closed only when the stop succeeded (issue #1325).
        ...(child?.warning ? { reason: child.warning } : {}),
        ...(child?.stopFailed ? { stopFailed: child.stopFailed } : {}),
        ...(sessionId === root.id && outcome === 'unconfirmed' && report.stopFailed !== undefined ? { stopFailed: report.stopFailed } : {})
      });
    }
    const others = report.closedSessionIds.length - 1;
    const did = idleLogOutcome(outcomeOf(root.id));
    this.logger.info(
      `Idle debug session ${root.id} closed: ${did}` +
      (others > 0 ? ` (with ${others} child session${others === 1 ? '' : 's'})` : '')
    );
  }

  /**
   * The idle sweep's close of this session's tree, when one is running right
   * now (issue #1127): a promise that settles — never rejects — once the close
   * is over and its expiry records are written. Undefined otherwise, and for
   * a caller outside the scope the session was in, as for idleExpiryOf.
   */
  idleCloseInFlight(sessionId: string, callerKey: string | undefined): Promise<void> | undefined {
    const closing = this.idleClosing.get(sessionId);
    return closing && visibleTo(closing.ownerKey, callerKey) ? closing.over : undefined;
  }

  private recordIdleExpiry(record: IdleExpiryRecord): void {
    this.idleExpired.delete(record.sessionId);
    this.idleExpired.set(record.sessionId, record);
    while (this.idleExpired.size > IDLE_EXPIRY_RECORD_LIMIT) {
      const oldest = this.idleExpired.keys().next().value;
      if (oldest === undefined) break;
      this.idleExpired.delete(oldest);
    }
  }

  /**
   * What the idle policy did to a session that is gone (issue #1025), for a
   * caller in the scope the session was in; undefined for everyone else and
   * for a session that ended any other way.
   */
  idleExpiryOf(sessionId: string, callerKey: string | undefined): IdleExpiryRecord | undefined {
    const record = this.idleExpired.get(sessionId);
    return record && visibleTo(record.ownerKey, callerKey) ? record : undefined;
  }

  /**
   * How long a root's tree has been idle, in ms; a child reports its root's.
   * Zero while a call naming the tree is in flight (issue #1127): it is being
   * used, and the sweep will not take it. Undefined for an unknown id.
   */
  idleMsOf(sessionId: string, now = Date.now()): number | undefined {
    const session = this.sessionStore.get(sessionId);
    if (!session) {
      return undefined;
    }
    const rootId = this.rootOf(session).id;
    const last = this.lastActivityAt.get(rootId);
    if (last === undefined) {
      return undefined;
    }
    return this.idleHolds.has(rootId) ? 0 : Math.max(0, now - last);
  }

  protected async findFreePort(): Promise<number> {
    return this.networkManager.findFreePort();
  }

  protected _getSessionById(sessionId: string): ManagedSession {
    return this.sessionStore.getOrThrow(sessionId);
  }

  /**
   * The one gate for a session's public state. `write` names the site and the
   * event of the transition (src/session/machine/transition-table.ts). The
   * gate writes as it always has. The shadow takes the facts its guards read
   * just before the write (the listeners the write runs may change the
   * session), and judges after all of it; it observes and refuses nothing
   * (src/session/machine/shadow.ts). A write the gate itself refuses (its
   * PAUSED-needs-a-stop invariant) is never judged.
   */
  protected _updateSessionState(session: ManagedSession, newState: SessionState, write: StateWrite | TestSetupWrite): void {
    const from = session.state;
    const boundary = this.stateShadow.begin(session, write);
    this.writeSessionState(session, newState);
    this.stateShadow.check(session, from, newState, write, boundary);
  }

  private writeSessionState(session: ManagedSession, newState: SessionState): void {
    if (newState === SessionState.PAUSED && !session.lastStop) {
      throw new Error(
        `Invariant violation: session ${session.id} cannot enter PAUSED without lastStop`
      );
    }
    if (session.state === newState) return;
    this.logger.info(`[SM _updateSessionState ${session.id}] State change: ${session.state} -> ${newState}`);
    
    // Update legacy state
    this.sessionStore.updateState(session.id, newState);
    
    // Update new state model based on legacy state
    const { lifecycle, execution } = mapLegacyState(newState);
    this.sessionStore.update(session.id, {
      sessionLifecycle: lifecycle,
      executionState: execution
    });
    this.notifySessionStateListeners(session.id);
    this.notifySubtreeListeners(session);
  }

  /**
   * Subscribe to a session's subtree (issue #1081): the session's own
   * transitions and removal, and those of every descendant, present or
   * adopted later. Returns the unsubscribe.
   */
  protected onSubtreeStateChange(sessionId: string, listener: () => void): () => void {
    let listeners = this.subtreeListeners.get(sessionId);
    if (!listeners) {
      listeners = new Set();
      this.subtreeListeners.set(sessionId, listeners);
    }
    listeners.add(listener);
    return () => {
      const current = this.subtreeListeners.get(sessionId);
      if (current?.delete(listener) && current.size === 0) {
        this.subtreeListeners.delete(sessionId);
      }
    };
  }

  /**
   * A stop the agent can see, recorded on `session`, counts for every ancestor
   * (issue #1128): the end summary of a parent that never stopped itself must
   * not say its run hit nothing when a child session stopped. Auto-continued
   * entry stops are not recorded and are not counted.
   */
  private countStopOnAncestors(session: ManagedSession): void {
    const seen = new Set<string>([session.id]);
    let current = session.parentSessionId ? this.sessionStore.get(session.parentSessionId) : undefined;
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      current.descendantStops = (current.descendantStops ?? 0) + 1;
      current = current.parentSessionId ? this.sessionStore.get(current.parentSessionId) : undefined;
    }
  }

  /**
   * Record a confirmed or unconfirmed child-release outcome on `parent` and
   * every ancestor (issues #1150, #1221): a root's `childrenReleased` and
   * unconfirmed-release disclosure speak for its whole subtree, grandchildren
   * included, while a child session's own answer speaks for its subtree.
   */
  private recordChildReleaseOnLineage(
    parent: ManagedSession,
    cause: ChildReleaseCause,
    cap: number | undefined,
    confirmed: boolean
  ): void {
    const seen = new Set<string>();
    let current: ManagedSession | undefined = parent;
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      if (confirmed) {
        current.releasedChildReports = (current.releasedChildReports ?? 0) + 1;
        current.releasedChildCauses = {
          ...current.releasedChildCauses,
          [cause]: (current.releasedChildCauses?.[cause] ?? 0) + 1
        };
        if (cap !== undefined && cap > 0) {
          current.releasedChildCap = cap;
        }
      } else {
        current.unconfirmedChildReleases = (current.unconfirmedChildReleases ?? 0) + 1;
      }
      current = current.parentSessionId ? this.sessionStore.get(current.parentSessionId) : undefined;
    }
  }

  /**
   * Wait for any in-flight CHILD_RELEASE_COMMAND round-trips on `sessionId`'s
   * run (issue #1221), bounded to at most 1,500 ms, never past the caller's
   * remaining deadline, and cancelled immediately when `options.signal` aborts.
   */
  protected async settleInFlightChildReleases(
    sessionId: string,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<void> {
    const CHILD_RELEASE_SETTLE_MAX_MS = 1_500;
    const session = this.sessionStore.get(sessionId);
    const inFlight = session?.run.inFlightChildReleases;
    if (!inFlight || inFlight.size === 0 || options?.signal?.aborted) {
      return;
    }
    const budgetMs = options?.timeoutMs !== undefined
      ? Math.min(CHILD_RELEASE_SETTLE_MAX_MS, Math.max(0, options.timeoutMs))
      : CHILD_RELEASE_SETTLE_MAX_MS;
    if (budgetMs <= 0) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const signal = options?.signal;
    let onAbort: (() => void) | undefined;
    try {
      await Promise.race([
        Promise.allSettled([...inFlight]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, budgetMs);
          if (signal) {
            if (signal.aborted) {
              resolve();
              return;
            }
            onAbort = () => resolve();
            signal.addEventListener('abort', onAbort, { once: true });
          }
        })
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    }
  }

  /** Tell the subtree listeners of a session and of each of its ancestors. */
  private notifySubtreeListeners(session: ManagedSession): void {
    const seen = new Set<string>();
    let current: ManagedSession | undefined = session;
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      const listeners = this.subtreeListeners.get(current.id);
      if (listeners) {
        for (const listener of [...listeners]) {
          try {
            listener();
          } catch (error) {
            this.logger.warn(
              `[SessionManager] Subtree listener threw for session ${current.id}: ${error instanceof Error ? error.message : String(error)}`
            );
          }
        }
      }
      current = current.parentSessionId ? this.sessionStore.get(current.parentSessionId) : undefined;
    }
  }

  /**
   * Subscribe to one session's state changes; returns the unsubscribe. The
   * listener runs inside the transition, so it must not read the state as
   * final there: an auto-continued entry stop enters PAUSED and leaves it
   * again before the `stopped` handler returns. `waitForSessionState` is the
   * reader built for that.
   */
  protected onSessionStateChange(sessionId: string, listener: () => void): () => void {
    let listeners = this.sessionStateListeners.get(sessionId);
    if (!listeners) {
      listeners = new Set();
      this.sessionStateListeners.set(sessionId, listeners);
    }
    listeners.add(listener);
    return () => {
      const current = this.sessionStateListeners.get(sessionId);
      if (current?.delete(listener) && current.size === 0) {
        this.sessionStateListeners.delete(sessionId);
      }
    };
  }

  private notifySessionStateListeners(sessionId: string): void {
    const listeners = this.sessionStateListeners.get(sessionId);
    if (!listeners) {
      return;
    }
    // A copy: a listener may unsubscribe while it is being told.
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch (error) {
        // A listener must never be able to break a state transition.
        this.logger.warn(
          `[SessionManager] Session state listener threw for session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  }

  /**
   * Get the adapter policy for a session's language.
   */
  public getSessionPolicy(sessionId: string): AdapterPolicy {
    const session = this.sessionStore.getOrThrow(sessionId);
    return this.sessionStore.selectPolicy(session.language);
  }

  /**
   * The DAP client behaviour of the connection a session talks through
   * (issue #1211): its policy's for a root, the child-safe derivative's for
   * an adopted child. The one way this layer reads client behaviour; see
   * `connectionBehaviorOf`.
   */
  public clientBehaviorOf(session: Pick<ManagedSession, 'language' | 'parentSessionId'>): Partial<DapClientBehavior> {
    return connectionBehaviorOf(session, this.sessionStore.selectPolicy(session.language));
  }


  public getSession(sessionId: string): ManagedSession | undefined {
    return this.sessionStore.get(sessionId);
  }
  
  public getAllSessions(): ListedSession[] {
    return this.sessionStore.getAll();
  }
  
  async closeSession(sessionId: string): Promise<boolean> {
    return (await this.closeSessionReporting(sessionId)).closed;
  }

  /**
   * An attach root's close outcome (issue #1325): the release this close
   * sent, when it sent one; but an unconfirmed release whose worker then
   * detached by itself (the request never reached it, or it was already
   * shutting down) answers from that detach, when it was acknowledged or
   * reported the program's exit.
   */
  private fateOfClose(release: TargetRelease | undefined, proxy: IProxyManager | undefined): BorrowedProgramFate {
    if (!release) {
      return this.borrowedProgramFate(proxy);
    }
    if (release.fate === 'unconfirmed') {
      const own = this.borrowedProgramFate(proxy);
      if (own.released || own.processEnded) {
        return own;
      }
    }
    return fateOfRelease(release);
  }

  /**
   * What became of a borrowed program when its session closed (issue
   * #1148), from the worker's report of the detaching disconnect: released
   * when the adapter acknowledged it, ended when the adapter reported the
   * program's exit, otherwise not confirmed, with why. No proxy means the
   * program was already gone from this session: nothing is claimed.
   */
  private borrowedProgramFate(proxy: IProxyManager | undefined): BorrowedProgramFate {
    if (!proxy) {
      return { released: false, processEnded: false };
    }
    // Only the worker's own detaching disconnect is this close's: a report
    // left by an earlier detach_from_process says nothing about it.
    const reported = proxy.getDetachResult();
    const report = reported && reported.trigger !== 'detach' ? reported : undefined;
    if (report?.debuggeeExited) {
      return { released: false, processEnded: true };
    }
    if (report?.acknowledged) {
      return { released: true, processEnded: false };
    }
    return {
      released: false,
      processEnded: false,
      unconfirmed: report ? report.error ?? 'the debug adapter did not answer the detach' : 'the debug adapter reported nothing about the detach'
    };
  }

  /**
   * Close descendants deepest first. Ownership and adapter policy decide
   * what to request. Only evidence from the connection decides its answer.
   *
   * `releaseBeforeStop` (close_debug_session, issue #1325): an attach root's
   * target is released with the request and bound detach_from_process uses
   * before the worker is stopped. Without it (the server's exit, the idle
   * policy) the worker's own close-time detach releases it, under its 1 s cap.
   * `releaseSent` (issue #1325): the confirmed release a detach this close
   * joined already sent, and what it observed (AttachController hands on no
   * unconfirmed one). Nothing is sent; the outcome is read from it as from a
   * release of this close's own, whether or not the detach's cleanup
   * succeeded, and the worker the detach left, if any, is stopped.
   * close_debug_session comes through AttachController.closeSession, which
   * makes it the session's one ending in flight; this method itself does not
   * serialize overlapping closes.
   */
  async closeSessionReporting(
    sessionId: string,
    options: { terminateDebuggee?: boolean; releaseBeforeStop?: boolean; releaseSent?: TargetRelease } = {}
  ): Promise<CloseSessionOutcome> {
    const session = this.sessionStore.get(sessionId);
    if (!session) {
      this.logger.warn(`[SESSION_CLOSE_FAIL] Session not found: ${sessionId}`);
      return { closed: false, closedSessionIds: [] };
    }
    // A close of any session of an attached tree preserves its external
    // targets, descendants included: their connections are closed without
    // ending them. How the tree was started is its run record's, which a
    // child shares with its root (issue #1343): a child of an attached tree
    // is a process this server did not start either.
    const record = session.ending;
    const preserveTargets = !options.terminateDebuggee && borrowsProgram(session);
    const childEnd = session.parentSessionId
      ? preserveTargets ? 'release' : this.childCloseSemantics(session)
      : undefined;
    record?.requestStop(childEnd ?? (preserveTargets ? 'release' : 'terminate'));
    const closedSessionIds: string[] = [];
    const releasedSessionIds: string[] = [];
    const childAnswers = new Map<string, EndingFields & { stopFailed?: string }>();
    const finishClose = this.beginSubtreeClose(sessionId);
    try {
      for (const descendant of this.descendantsDeepestFirst(sessionId)) {
        const releaseChild = this.shouldReleaseDescendant(descendant, preserveTargets);
        const result = await this.closeSingleSessionReporting(descendant.id, { releaseChild });
        if (result.closed) {
          closedSessionIds.push(descendant.id);
          const answer = endingFor(descendant.ending, { tool: 'close', borrowed: preserveTargets, stopFailed: result.stopFailed });
          childAnswers.set(descendant.id, { ...answer, stopFailed: result.stopFailed });
          if (answer.released) releasedSessionIds.push(descendant.id);
        }
      }
      const childrenClosed = closedSessionIds.length;
      // An explicit terminating detach ends every child before the root's
      // disconnect can tear down their shared adapter/worker connection.
      if (options.terminateDebuggee && !session.proxyManager && !session.parentSessionId) {
        session.ending?.recordAct({ kind: 'terminate-disconnect', outcome: 'not-sent', written: false,
          message: 'no proxy for this run' });
      }
      if (options.terminateDebuggee && session.proxyManager && !session.parentSessionId) {
        try {
          await session.proxyManager.sendDapRequest('disconnect', { terminateDebuggee: true });
        } catch (disconnectError) {
          this.logger.warn('[SessionManager] Terminating disconnect failed, closing the session anyway:', disconnectError);
        }
      }
      // A borrowed program (issue #1148): what this close did to it is what
      // the worker saw the adapter do with the detaching disconnect. A root
      // with no live program has nothing for this close to release; a child
      // answers from its own semantics.
      const borrowedRoot =
        !session.parentSessionId && preserveTargets && session.proxyManager?.isRunning() ? session.proxyManager : undefined;
      // close_debug_session releases an attached target the way
      // detach_from_process does, with the same request and bound, before
      // the worker is stopped (issue #1325): the worker's own close-time
      // detach gives the adapter 1 s and then closes the connection, and an
      // adapter that belongs to the target and answers only once the target
      // is free ends itself when its client leaves first. From the moment
      // the attach has put the session in RUNNING or PAUSED: that can be
      // before attach_to_process returns (it may still be verifying threads
      // or re-sending breakpoints, and can answer before this close does,
      // successfully or not), and the release goes out all the same, because
      // what the port depends on is the live connection, not the call. Before
      // that (INITIALIZING: the handshake is not done) the worker's own detach
      // runs. A close that joined a detach whose release was confirmed sends
      // none: that detach's release is this close's.
      const release = options.releaseSent ?? (options.releaseBeforeStop && borrowedRoot &&
        (session.state === SessionState.UNKNOWN || session.state === SessionState.RUNNING || session.state === SessionState.PAUSED)
        ? await releaseAttachedTarget(borrowedRoot, this.logger)
        : undefined);
      const result = await this.closeSingleSessionReporting(sessionId, { releaseChild: childEnd === 'release' });
      const { closed } = result;
      const failedKill = record?.acts.find(a => a.kind === 'kill' && a.outcome !== 'accepted');
      const stopFailed = result.stopFailed ?? (failedKill ? 'the server could not stop the server helper process' : undefined);
      const fate: BorrowedProgramFate = session.parentSessionId
        ? { released: false, processEnded: false }
        : this.fateOfClose(release, borrowedRoot);
      const own: EndingFields | undefined = record && (record.first || record.acts.length)
        ? endingFor(record, {
            tool: options.terminateDebuggee ? 'detach' : 'close', terminate: options.terminateDebuggee,
            tree: childrenClosed > 0, borrowed: preserveTargets, fallback: fate, stopFailed,
            diagnosis: session.lastProxyError ?? session.programEndExplanation?.note
          }) : undefined;
      const endingAnswer = withChildWarnings(own, childAnswers);
      if (endingAnswer) {
        fate.released = !!endingAnswer.released;
        fate.processEnded = !!endingAnswer.processEnded;
        if (fate.released || fate.processEnded) delete fate.unconfirmed;
      }
      if (closed) {
        closedSessionIds.push(sessionId);
        if (fate.released) {
          releasedSessionIds.push(sessionId);
        }
      }
      return {
        closed,
        ...(endingAnswer ? { endingAnswer } : {}),
        closedSessionIds,
        ...(childAnswers.size > 0 && { childAnswers }),
        ...(releasedSessionIds.length > 0 ? { releasedSessionIds } : {}),
        ...(childrenClosed > 0 ? { childrenClosed } : {}),
        ...(closed && fate.processEnded ? { processEnded: true as const } : {}),
        ...(closed && fate.released ? { released: true as const } : {}),
        ...(closed && fate.unconfirmed !== undefined ? { releaseUnconfirmed: fate.unconfirmed } : {}),
        ...(closed && stopFailed !== undefined ? { stopFailed } : {}),
        // A child shares its root's run: only the root reports its attach's footprint.
        ...(!session.parentSessionId && session.run.attachFootprint
          ? { attachFootprint: session.run.attachFootprint } : {})
      };
    } finally {
      finishClose();
    }
  }

  /** Retain the stopped rows and count only acknowledged releases. */
  protected async releaseDescendants(session: ManagedSession, answers?: Map<string, EndingFields>): Promise<number> {
    let released = 0;
    for (const descendant of this.descendantsDeepestFirst(session.id)) {
      if (descendant.pendingProxyStop) await descendant.pendingProxyStop;
      if (isTerminalSessionState(descendant.state) && !descendant.proxyManager && !descendant.deferredWorkerStop) {
        continue;
      }
      clearPauseIntent(descendant);
      const proxy = descendant.proxyManager ?? descendant.deferredWorkerStop;
      descendant.deferredWorkerStop = undefined;
      if (proxy) {
        try {
          await this.stopView(descendant, proxy, true);
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : String(error);
          this.logger.warn(`[SessionManager] Releasing child session ${descendant.id} failed (best effort): ${message}`);
        } finally {
          descendant.proxyManager = undefined;
        }
      }
      const answer = endingFor(descendant.ending, { tool: 'detach', borrowed: true });
      answers?.set(descendant.id, answer);
      if (answer.released) released++;
      if (isTerminalSessionState(descendant.state)) continue;
      this._updateSessionState(descendant, SessionState.STOPPED, { site: 'releaseDescendants', event: 'release' });
      this.sessionStore.update(descendant.id, { sessionLifecycle: SessionLifecycleState.TERMINATED });
      this.stateShadow.lifecycle(descendant, SessionLifecycleState.TERMINATED, 'releaseDescendants');
    }
    return released;
  }

  /** What closing a child does to its process: the adapter's measured semantics, pinned on the policy. */
  private childCloseSemantics(session: ManagedSession): 'terminate' | 'release' {
    try {
      return this.sessionStore.selectPolicy(session.language).childAdoption?.closeChild ?? 'terminate';
    } catch {
      return 'terminate';
    }
  }

  /** A borrowed tree keeps its external targets. A release-only adapter keeps them on either kind of tree. */
  private shouldReleaseDescendant(descendant: ManagedSession, preserveTargets: boolean): boolean {
    return preserveTargets || (descendant.proxyManager !== undefined && this.childCloseSemantics(descendant) === 'release');
  }

  /**
   * Where a child session's program output is read (issue #1082): the id of
   * its tree's root when the adapter delivers the whole tree's stdout and
   * stderr on the launch session's connection and none on the child's
   * (js-debug, the policy's `childOutput: 'launch-session'` pin); undefined
   * when the session's own buffer is the place to read (a root, a debugpy
   * child, or a child under an attach root, whose console output is
   * per-target). The child's own buffer holds what the debugger itself
   * produces for that process, the lines of the logpoints it hit among
   * them (issue #1212); it is empty when there was none.
   */
  public outputOnFor(sessionId: string): string | undefined {
    const session = this.sessionStore.get(sessionId);
    if (!session?.parentSessionId) {
      return undefined;
    }
    try {
      if (this.sessionStore.selectPolicy(session.language).childAdoption?.childOutput !== 'launch-session') {
        return undefined;
      }
    } catch {
      return undefined;
    }
    const run = runFactsOf(session, (id) => this.sessionStore.get(id));
    const reachedRoot = this.sessionStore.get(run.rootSessionId)?.parentSessionId === undefined;
    // A launch owns the stdout/stderr pipes; an attach does not. js-debug's
    // default console capture on attach emits on each target's connection,
    // so pointing at the root would hide the child's actual output. When the
    // walk could not reach the root (an orphaned subtree), an intermediate
    // child holds no tree output either.
    return !reachedRoot || run.attached ? undefined : run.rootSessionId;
  }

  /**
   * Close one session: its own proxy (a root's worker, a child's connection
   * — ended, or asked to detach when `releaseChild` is set), its row, its
   * waiters.
   */
  protected async closeSingleSession(sessionId: string, options: { releaseChild?: boolean } = {}): Promise<boolean> {
    return (await this.closeSingleSessionReporting(sessionId, options)).closed;
  }

  /**
   * closeSingleSession, with whether stopping the session's proxy failed and
   * why (issue #1325): the row is removed either way, and a close answer
   * that says the connection to the adapter was closed may say so only when
   * the stop succeeded.
   */
  private async closeSingleSessionReporting(
    sessionId: string,
    options: { releaseChild?: boolean } = {}
  ): Promise<{ closed: boolean; stopFailed?: string }> {
    const session = this.sessionStore.get(sessionId);
    if (!session) {
      this.logger.warn(`[SESSION_CLOSE_FAIL] Session not found: ${sessionId}`);
      return { closed: false };
    }
    this.logger.info(`Closing debug session: ${sessionId}. Active proxy: ${session.proxyManager ? 'yes' : 'no'}`);
    clearPauseIntent(session);
    let stopFailed: string | undefined;

    if (session.proxyManager) {
      session.lastProxyPid = session.proxyManager.getProxyPid?.() ?? session.lastProxyPid;
      const proxy = session.proxyManager;
      try {
        await this.stopView(session, proxy, options.releaseChild);
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        stopFailed = message;
        this.logger.error(`[SessionManager] Error stopping proxy for session ${sessionId}:`, message);
      } finally {
        session.proxyManager = undefined;
      }
    }

    // An error reap can leave a still-open borrowed child for explicit
    // close. Join the reap before checking for that deferred view.
    if (session.pendingProxyStop) {
      await session.pendingProxyStop;
      session.pendingProxyStop = undefined;
    }

    if (session.deferredWorkerStop) {
      const deferred = session.deferredWorkerStop;
      session.deferredWorkerStop = undefined;
      try {
        await this.stopView(session, deferred, options.releaseChild ?? (!!session.parentSessionId && borrowsProgram(session)));
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        stopFailed ??= message;
        this.logger.error(`[SessionManager] Error stopping the deferred worker of session ${sessionId}:`, message);
      }
    }

    // The run's logpoint checkers end before the close answers (issue #1334).
    await this.logMessageCheckers.closeSession(sessionId);

    if (session.state === SessionState.ERROR) {
      this.stateShadow.note(session, { site: 'closeSingleSession', event: 'close' });
    } else {
      this._updateSessionState(session, SessionState.STOPPED, { site: 'closeSingleSession', event: 'close' });
      this.sessionStore.update(sessionId, { sessionLifecycle: SessionLifecycleState.TERMINATED });
      this.stateShadow.lifecycle(session, SessionLifecycleState.TERMINATED, 'closeSingleSession');
    }

    this.logger.info(`Removing session ${sessionId} in state ${session.state}.`);
    this.sessionStore.remove(sessionId);
    this.lastActivityAt.delete(sessionId);
    this.idleHolds.delete(sessionId);
    this.emit('session-removed', sessionId);
    // Anything still waiting on this session learns it is gone (issue #849),
    // and a wait on an ancestor's tree sees one descendant fewer (issue #1081).
    this.notifySessionStateListeners(sessionId);
    this.sessionStateListeners.delete(sessionId);
    const treeRootId = session.parentSessionId ? this.rootOf(session).id : undefined;
    this.notifySubtreeListeners(session);
    this.subtreeListeners.delete(sessionId);
    if (treeRootId !== undefined) {
      // The last live descendant of a root that has ended ends the tree's run
      // with this removal (the notification above): its checker stops before
      // this close answers, as a root's close waits for its own (issue #1334).
      await this.logMessageCheckers.settled(treeRootId);
    }
    if (session.parentSessionId) {
      // A child's view reports the shared worker's pid, which legitimately
      // lives on (issue #1081); the leak probe is the root's. Its end may
      // settle the root's deferred reap, though.
      this.reapDeferredWorkerIfIdle(session);
    } else {
      this.verifyProxyReaped(sessionId, session.lastProxyPid);
    }
    return stopFailed === undefined ? { closed: true } : { closed: true, stopFailed };
  }

  /**
   * Post-close verification (issue #502): a short while after a session is
   * closed, confirm its proxy worker OS process is actually gone and log an
   * error naming the pid if not. The historical leak was invisible — every
   * layer had dropped its handle — so a recurrence must at least log itself.
   * The timer is unref'd and best-effort; overridable seam for tests.
   */
  protected pidLivenessCheck: (pid: number) => boolean = isPidAlive;

  private verifyProxyReaped(sessionId: string, pid: number | undefined): void {
    if (!pid) {
      return;
    }
    const timer = setTimeout(() => {
      try {
        if (this.pidLivenessCheck(pid)) {
          this.logger.error(
            `[SessionManager] Proxy worker pid=${pid} for session ${sessionId} is still alive after session close — leaked worker (issue #502)`
          );
        }
      } catch {
        // Liveness probe is diagnostics only; never let it throw.
      }
    }, 1500);
    timer.unref?.();
  }

  /**
   * Close descendants and drain the previous worker while preserving the root
   * session and its breakpoints (#238, #502). Launch and attach both call this
   * before writing the new run. A worker exit can clear every proxy handle
   * while its children's terminal rows are still available for inspection (#1231).
   */
  protected async stopProxyPreservingSession(session: ManagedSession): Promise<number> {
    const finishClose = this.beginSubtreeClose(session.id);
    try {
      return await this.stopProxyAndDescendants(session);
    } finally {
      finishClose();
    }
  }

  /** Returns how many descendants it closed (the relaunch answer's `childrenClosed`). */
  private async stopProxyAndDescendants(session: ManagedSession): Promise<number> {
    clearPauseIntent(session);
    // Children belong to a run (issue #1081): a relaunch, or the teardown of
    // a launch that failed, closes the previous run's children first.
    const preserveTargets = !session.parentSessionId && borrowsProgram(session);
    session.ending?.requestStop(preserveTargets ? 'release' : 'terminate');
    let childrenClosed = 0;
    for (const descendant of this.descendantsDeepestFirst(session.id)) {
      const releaseChild = this.shouldReleaseDescendant(descendant, preserveTargets);
      if (await this.closeSingleSession(descendant.id, { releaseChild })) {
        childrenClosed += 1;
      }
    }
    const proxyManager = session.proxyManager;
    if (proxyManager) {
      session.lastProxyPid = proxyManager.getProxyPid?.() ?? session.lastProxyPid;
      try {
        await this.stopView(session, proxyManager);
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.error(`[SessionManager] Error stopping proxy for session ${session.id}:`, message);
      } finally {
        session.proxyManager = undefined;
        // The mirror listener lived in the stopped worker (issue #217).
        session.exposure = undefined;
      }
    }
    // Await a teardown started by a terminal event handler (issue #502) so a
    // relaunch cannot race the previous worker's exit.
    if (session.pendingProxyStop) {
      await session.pendingProxyStop;
      session.pendingProxyStop = undefined;
    }
    return childrenClosed;
  }

  async closeAllSessions(): Promise<void> {
    this.logger.info(`Closing all debug sessions (${this.sessionStore.size()} active)`);
    const sessions = this.sessionStore.getAllManaged();
    for (const session of sessions) {
      // A root's cascade may have removed its children already (issue #1081).
      if (!this.sessionStore.get(session.id)) {
        continue;
      }
      await this.closeSession(session.id);
    }
    // Any logpoint checker still stopping (a run that ended just now) is awaited too (issue #1334).
    await this.logMessageCheckers.closeAll();
    this.logger.info('All debug sessions closed');
  }

  // ----- the session tree (issue #1081) -----

  /** The launch or attach root of a session's tree. */
  protected rootOf(session: ManagedSession): ManagedSession {
    return rootOfTree(session, (sessionId) => this.sessionStore.get(sessionId));
  }

  /** Block new adoptions until this teardown and any overlapping teardown finish. */
  protected beginSubtreeClose(sessionId: string): () => void {
    this.closingSubtrees.set(sessionId, (this.closingSubtrees.get(sessionId) ?? 0) + 1);
    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      const remaining = (this.closingSubtrees.get(sessionId) ?? 1) - 1;
      if (remaining > 0) {
        this.closingSubtrees.set(sessionId, remaining);
      } else {
        this.closingSubtrees.delete(sessionId);
      }
    };
  }

  private isSubtreeClosing(session: ManagedSession): boolean {
    let current: ManagedSession | undefined = session;
    const seen = new Set<string>();
    while (current && !seen.has(current.id)) {
      if (this.closingSubtrees.has(current.id)) return true;
      seen.add(current.id);
      current = current.parentSessionId ? this.sessionStore.get(current.parentSessionId) : undefined;
    }
    return false;
  }

  /** A session's direct children, in adoption (store insertion) order. */
  protected childrenOf(sessionId: string): ManagedSession[] {
    // Defensive: test doubles of the store may be partial.
    const all = typeof this.sessionStore.getAllManaged === 'function' ? this.sessionStore.getAllManaged() : [];
    return all.filter((s) => s.parentSessionId === sessionId);
  }

  /**
   * Every descendant of a session, depth first in adoption order (pre-order: a
   * child, its own descendants, then the next child) — the order the
   * tree-aware wait selects in and the `children` answers list in.
   */
  protected descendantsDepthFirst(sessionId: string): ManagedSession[] {
    const result: ManagedSession[] = [];
    for (const child of this.childrenOf(sessionId)) {
      result.push(child);
      result.push(...this.descendantsDepthFirst(child.id));
    }
    return result;
  }

  /**
   * The `children` list a tree answer on this session carries, built the
   * way the launch, restart and wait answers build theirs; undefined for a
   * session with no descendants. For an answer that is read off a session
   * instead of returned by an operation: `get_output` (issue #1212), where
   * it tells a caller reading one session which others hold lines of their
   * own (a child's logpoint lines are on the child).
   */
  public treeChildrenOf(sessionId: string): TreeAnswerFields['children'] {
    return describeTreeAnswer({}, this.descendantsDepthFirst(sessionId)).children;
  }

  /** Every descendant of a session, deepest first (post-order), adoption order within a level. */
  protected descendantsDeepestFirst(sessionId: string): ManagedSession[] {
    const result: ManagedSession[] = [];
    for (const child of this.childrenOf(sessionId)) {
      result.push(...this.descendantsDeepestFirst(child.id));
      result.push(child);
    }
    return result;
  }

  /**
   * The reap a terminal handler asks for (issues #122, #502), scoped to the
   * session tree (issue #1081): a child's proxy view stops only its own
   * connection; a root that ended while child sessions are live keeps its
   * worker for them and the stop is deferred until the last child ends or
   * is closed. A child that ends also settles its root's deferred reap.
   */
  private stopOrDeferWorker(session: ManagedSession, proxyManager: IProxyManager, after: string): void {
    if (!session.parentSessionId) {
      const liveChildren = this.descendantsDeepestFirst(session.id).filter((s) => !isTerminalSessionState(s.state));
      if (liveChildren.length > 0) {
        this.logger.info(
          `[SessionManager] Session ${session.id} ended after '${after}' with ${liveChildren.length} live child session(s); its worker is reaped when the last ends`
        );
        session.deferredWorkerStop = proxyManager;
        return;
      }
    }
    session.pendingProxyStop = this.stopView(session, proxyManager, false, true).catch((err) => {
      this.logger.warn(
        `[SessionManager] Error stopping proxy after '${after}' for session ${session.id}: ${err instanceof Error ? err.message : String(err)}`
      );
    });
    if (session.parentSessionId) {
      this.reapDeferredWorkerIfIdle(session);
    }
  }

  /** Run a root's deferred worker stop once none of its descendants is live. */
  protected reapDeferredWorkerIfIdle(session: ManagedSession): void {
    const root = this.rootOf(session);
    const deferred = root.deferredWorkerStop;
    if (!deferred) {
      return;
    }
    if (this.descendantsDeepestFirst(root.id).some((s) => !isTerminalSessionState(s.state))) {
      return;
    }
    root.deferredWorkerStop = undefined;
    this.logger.info(`[SessionManager] Last child session of ${root.id} ended; reaping its worker`);
    root.pendingProxyStop = this.stopView(root, deferred, false, true).catch((err) => {
      this.logger.warn(
        `[SessionManager] Error stopping the deferred worker of session ${root.id}: ${err instanceof Error ? err.message : String(err)}`
      );
    });
  }

  /** How many of a tree's children are still live: the cap counts the whole tree. */
  private liveDescendantCount(rootId: string): number {
    return this.descendantsDeepestFirst(rootId).filter((s) => !isTerminalSessionState(s.state)).length;
  }

  /**
   * The logpoint checker for `session`'s current run (issue #1334): its
   * root's, with the child's report for an adopted child, and whether that
   * run still lasts. Undefined only for a root that has no run because it has
   * not started or its run is over: its next launch checks its logpoints and
   * says so in its answer. Every other session gets a handle — one with no
   * checker behind it when there is none to ask, which answers why, so the
   * policy's verdict is "not checked" with the reason and never nothing.
   */
  protected logpointCheckerOf(session: ManagedSession): { checker: LogMessageChecker; isCurrent: () => boolean } | undefined {
    const root = this.rootOf(session);
    const isChild = session.parentSessionId !== undefined;
    const checkers = this.logMessageCheckers;
    const generation = checkers.currentGeneration(root.id);
    if (generation === undefined) {
      if (!isChild && (session.state === SessionState.CREATED || isTerminalSessionState(session.state))) {
        return undefined;
      }
      return {
        checker: unavailableChecker(checkers.endedBecause(root.id) ?? 'no run of this session is under way to check it on'),
        isCurrent: () => checkers.currentGeneration(root.id) === undefined
      };
    }
    const isCurrent = (): boolean => checkers.currentGeneration(root.id) === generation;
    if (isChild && session.childReport === undefined) {
      return { checker: unavailableChecker("the child's report was not kept, so the interpreter it runs on is not known"), isCurrent };
    }
    const checker = checkers.checkerFor(root.id, isChild ? session.childReport : undefined);
    return { checker: checker ?? unavailableChecker('the run ended while it was being checked'), isCurrent };
  }

  /**
   * The active run's engine version and transformed launch/attach configuration
   * once the session is RUNNING or PAUSED (issue #1358), read from the run's
   * `LogMessageCheckers` binding for early `set_breakpoint` convenience feedback.
   * Undefined before a run is established (`CREATED`, `INITIALIZING`, `STOPPED`).
   */
  public activeRunGate(sessionId: string): LogpointGateContext | undefined {
    const session = this.sessionStore.get(sessionId);
    if (!session || (session.state !== SessionState.UNKNOWN && session.state !== SessionState.RUNNING && session.state !== SessionState.PAUSED)) {
      return undefined;
    }
    const root = this.rootOf(session);
    if (this.logMessageCheckers.currentGeneration(root.id) === undefined) {
      return undefined;
    }
    const checker = this.logMessageCheckers.checkerFor(root.id);
    if (!checker) {
      return undefined;
    }
    return {
      backendVersion: checker.backendVersion,
      runConfig: checker.runConfig ?? checker.launchConfig
    };
  }

  /**
   * A child the worker reported on `parent`'s connection. Under the per-tree
   * cap it becomes a session of its own: the parent's language and
   * breakpoints, a proxy view over the same worker, wired like a root. The
   * child is `running` from the moment the adoption is sent — its first stop
   * can land before the adoption's answer and must not be clobbered. Beyond
   * the cap, or when the adoption fails, the server requests release and no row remains.
   */
  protected async adoptReportedChild(
    parent: ManagedSession,
    parentProxy: IProxyManager,
    reported: ChildReportedEvent
  ): Promise<void> {
    let releaseCap: number | undefined;
    const release = (reason: string, cause: ChildReleaseCause | undefined): Promise<void> => {
      const inFlightSet = (parent.run.inFlightChildReleases ??= new Set());
      const op = parentProxy
        .sendDapRequest<DebugProtocol.Response & { body?: { released?: boolean; closed?: boolean } }>(
          CHILD_RELEASE_COMMAND,
          { reportId: reported.reportId, reason },
          { timeoutMs: 5000 }
        )
        .then((resp) => {
          if (!cause || resp?.body?.closed === true || this.isSubtreeClosing(parent)) {
            return;
          }
          const confirmed = resp?.body?.released === true;
          this.recordChildReleaseOnLineage(parent, cause, releaseCap, confirmed);
        })
        .catch((err) => {
          this.logger.warn(
            `[SessionManager] Releasing reported child ${reported.name} of session ${parent.id} failed: ${err instanceof Error ? err.message : String(err)}`
          );
          if (cause && !this.isSubtreeClosing(parent)) {
            this.recordChildReleaseOnLineage(parent, cause, releaseCap, false);
          }
        });
      inFlightSet.add(op);
      return op.finally(() => {
        inFlightSet.delete(op);
      });
    };

    if (this.sessionStore.get(parent.id) !== parent || parent.proxyManager !== parentProxy || this.isSubtreeClosing(parent)) {
      await release('the parent session is closing or its connection has ended', undefined);
      return;
    }

    const cap = maxChildSessions(this.environment);
    const root = this.rootOf(parent);
    const live = this.liveDescendantCount(root.id);
    if (live >= cap) {
      const reason = cap === 0
        ? `child-session adoption is off (${MAX_CHILD_SESSIONS_ENV}=0)`
        : `the tree of session ${root.id} is at its child-session cap (${cap})`;
      this.logger.info(`[SessionManager] Releasing reported child ${reported.name} of session ${parent.id}: ${reason}`);
      if (cap > 0) {
        releaseCap = cap;
      }
      await release(reason, cap === 0 ? 'adoption-off' : 'cap');
      return;
    }
    if (!parentProxy.createChildView) {
      await release('this session cannot host child sessions', 'unsupported');
      return;
    }

    let child: ManagedSession | undefined;
    let view: ReturnType<typeof parentProxy.createChildView> | undefined;
    try {
      const info = this.sessionStore.createSession({
        language: parent.language,
        name: reported.name,
        executablePath: parent.executablePath,
        parentSessionId: parent.id,
        // A child lives in its root's scope (issue #1025, step 2).
        ...(parent.ownerKey !== undefined ? { ownerKey: parent.ownerKey } : {})
      });
      // The tree is alive: an adoption refreshes its root's idle clock.
      this.touchActivity(parent.id);
      child = this.sessionStore.getOrThrow(info.id);
      child.logDir = parent.logDir;
      // One run, one record: the child reads how its tree was started from
      // the object its root writes (the exception arming, the launch, the
      // attach), where two of those facts used to be copied at this point
      // and the rest were left empty.
      child.run = parent.run;
      child.childReport = { targetId: reported.targetId, configuration: reported.configuration };
      // The parent's current breakpoint set, re-sent to the child before it
      // runs (the hold before configurationDone is where they bind); from then
      // on each session's set is its own. The parent's logpoint check does
      // not travel with it: the child's own, below, decides (issue #1334).
      for (const bp of parent.breakpoints.values()) {
        const copy = { ...bp };
        resetBinding(copy);
        clearLogMessageCheck(copy);
        child.breakpoints.set(copy.id, copy);
      }
      for (const bp of parent.functionBreakpoints?.values() ?? []) {
        const copy = { ...bp };
        resetBinding(copy);
        child.functionBreakpoints.set(copy.id, copy);
      }

      view = parentProxy.createChildView(child.id);
      child.proxyManager = view;
      this.setupProxyEventHandlers(child, view, { stopOnEntry: false });
      this._updateSessionState(child, SessionState.RUNNING, { site: 'adoptReportedChild', event: 'adopt' });
      this.logger.info(
        `[SessionManager] Adopting child ${reported.name} (${reported.targetId}) of session ${parent.id} as session ${child.id}`
      );

      // The child's logpoints, checked for its own process before it runs
      // (issue #1334): a check that cannot establish the child's interpreter
      // leaves each message as written, and no failure of it fails the adoption.
      const adopted = child;
      const childLogpoints = [...adopted.breakpoints.values()].filter((bp) => bp.logMessage !== undefined);
      let childPolicy: AdapterPolicy | undefined;
      try {
        childPolicy = this.sessionStore.selectPolicy(adopted.language);
      } catch {
        childPolicy = undefined;
      }
      // A child always gets a handle (logpointCheckerOf): with no checker to ask, it answers why.
      const checking = childLogpoints.length > 0 && childPolicy?.logpoints?.validate ? this.logpointCheckerOf(adopted) : undefined;
      if (checking && childPolicy) {
        await checkLogpoints(
          childPolicy,
          childLogpoints,
          checking.checker,
          checking.isCurrent,
          (bp) => adopted.breakpoints.get(bp.id) === bp
        ).catch(() => undefined);
      }

      await view.adopt(
        {
          reportId: reported.reportId,
          breakpoints: Array.from(adopted.breakpoints.values()).map((bp) => toInitialBreakpoint(bp, childPolicy)),
          functionBreakpoints: Array.from(child.functionBreakpoints.values()).map((bp) => ({
            name: bp.functionName,
            condition: bp.condition
          }))
        },
        { timeoutMs: 30000 }
      );
      if (this.sessionStore.get(child.id) !== child) return;
      this.logger.info(`[SessionManager] Child session ${child.id} adopted (parent ${parent.id})`);
      this.emit('child-session-adopted', child.id, parent.id);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `[SessionManager] Adopting child ${reported.name} of session ${parent.id} failed: ${message}`
      );
      const closing = this.isSubtreeClosing(parent) || (child ? this.isSubtreeClosing(child) : false);
      const releasePromise = view?.closeRequested ? undefined : release(`adoption failed: ${message}`, closing ? undefined : 'adoption-failed');
      if (child && this.sessionStore.get(child.id) === child && !this.isSubtreeClosing(child)) {
        // Use the normal subtree teardown: a grandchild may already have
        // been reported, and removing the last child must reap a root whose
        // worker stop was deferred while this adoption was pending.
        await this.closeSession(child.id);
      }
      await releasePromise;
    }
  }

  /**
   * Persist the public failure pointers synchronously, then write the bounded
   * structured log record in the background. EventEmitter does not await
   * listeners, so the session projection must be complete before the handler
   * returns. A generation guard prevents a slow log read from reviving an old
   * launch's diagnostics after restart_debugging installs a new proxy.
   */
  private recordProxyFailure(session: ManagedSession, error: unknown): void {
    const generation = session.proxyGeneration;
    // The worker's log is the tree's, named after the root (issue #1222).
    const logOwner = this.rootOf(session);
    session.failureDiagnostics = collectProxyFailureDiagnostics(session, error, logOwner);

    void logProxyFailure(
      { logger: this.logger, fileSystem: this.fileSystem },
      session,
      error,
      'proxyExit',
      logOwner
    ).then((diagnostics) => {
      if (session.proxyGeneration === generation && session.state === SessionState.ERROR) {
        session.failureDiagnostics = diagnostics;
      }
    }).catch((diagnosticsError: unknown) => {
      // logProxyFailure is total by contract; retain the synchronously
      // collected pointers even if a future implementation regresses that.
      this.logger.warn(
        `[SessionManager] Failed to finish proxy-exit diagnostics for session ${session.id}: ${diagnosticsError instanceof Error ? diagnosticsError.message : String(diagnosticsError)}`
      );
    });
  }

  /**
   * Whether the adapter policy wants the source line under this stop's top
   * frame before the stop is named (issue #1097). Asked with the mode facts
   * the normalization will see and the breakpoint counts — never the id
   * sets, which the gate must not need. No policy, or a policy that throws,
   * answers no.
   */
  private stopNeedsSourceLine(
    session: ManagedSession,
    rawReason: string,
    body: DebugProtocol.StoppedEvent['body'] | undefined,
    facts: { isFirstStop: boolean; isAttachSession: boolean; stopOnEntry: boolean }
  ): boolean {
    try {
      const policy = this.sessionStore.selectPolicy(session.language);
      if (!policy.stopNeedsSourceLine) {
        return false;
      }
      const pauseIntent = getCurrentPauseIntent(session);
      return policy.stopNeedsSourceLine(rawReason, body, {
        pausePending: pauseIntent !== undefined,
        ...(pauseIntent ? { pauseSource: pauseIntent.source } : {}),
        sessionMode: facts.isAttachSession ? 'attach' : 'launch',
        firstStop: facts.isFirstStop,
        stopOnEntry: facts.stopOnEntry,
        lineBreakpointCount: session.breakpoints.size,
        functionBreakpointCount: session.functionBreakpoints.size
      });
    } catch (err) {
      this.logger.debug(
        `[SessionManager ${session.id}] Could not ask the policy whether the stop needs its source line: ${err instanceof Error ? err.message : String(err)}`
      );
      return false;
    }
  }

  /**
   * The source line under a stop's top frame (issue #1097): one bounded
   * `stackTrace` for the top frame on the stopped thread, then the file at
   * the frame's path, read through the injected file system (the handler
   * layer's LineReader is not reachable from here). Never rejects — a missing
   * thread, a frame without a path or a readable line, a failed request or
   * read all answer undefined, and the policy then keeps the answer it gave
   * before the line existed.
   */
  private async readTopFrameLine(
    sessionId: string,
    proxyManager: IProxyManager,
    threadId: number | undefined
  ): Promise<StopTopFrameLine | undefined> {
    if (typeof threadId !== 'number') {
      return undefined;
    }
    const readLine = async (): Promise<StopTopFrameLine | undefined> => {
      const response = await proxyManager.sendDapRequest<DebugProtocol.StackTraceResponse>(
        'stackTrace',
        { threadId, startFrame: 0, levels: 1 },
        { timeoutMs: TOP_FRAME_LINE_TIMEOUT_MS }
      );
      const frame = response?.body?.stackFrames?.[0];
      // DAP requires a `source` request for a nonzero reference even when a
      // path is present. The local file can contain different source (for
      // example an eval or source-map snapshot); it cannot disprove a stop.
      if ((frame?.source?.sourceReference ?? 0) > 0) {
        return undefined;
      }
      const filePath = frame?.source?.path;
      const line = frame?.line;
      if (typeof filePath !== 'string' || filePath.length === 0 || typeof line !== 'number' || line < 1) {
        this.logger.debug(`[SessionManager ${sessionId}] Top frame has no readable source position; the stop keeps the adapter's reason`);
        return undefined;
      }
      const text = (await this.fileSystem.readFile(filePath, 'utf8')).split(/\r?\n/)[line - 1];
      if (typeof text !== 'string') {
        this.logger.debug(`[SessionManager ${sessionId}] ${filePath} has no line ${line}; the stop keeps the adapter's reason`);
        return undefined;
      }
      return { path: filePath, line, text };
    };
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        readLine(),
        new Promise<undefined>((resolve) => {
          timeout = setTimeout(() => {
            this.logger.debug(`[SessionManager ${sessionId}] Top-frame source lookup timed out; the stop keeps the adapter's reason`);
            resolve(undefined);
          }, TOP_FRAME_LINE_TIMEOUT_MS);
        })
      ]);
    } catch (err) {
      this.logger.debug(
        `[SessionManager ${sessionId}] Could not read the top frame's source line: ${err instanceof Error ? err.message : String(err)}`
      );
      return undefined;
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
    }
  }

  protected setupProxyEventHandlers(
    session: ManagedSession,
    proxyManager: IProxyManager,
    effectiveLaunchArgs: Partial<CustomLaunchRequestArguments>
  ): void {
    const sessionId = session.id;
    const generation = beginProxyGeneration(session);
    // Children share the run object, but each connection has its own ending.
    const ending = new EndingEvidence();
    session.ending = ending;
    proxyManager.endingRecord = ending;
    const context = { borrowed: borrowsProgram(session) };
    proxyManager.receiveEnding = ({ first, start, exit }, interrupted) => {
      if (!ending.first) ending.observe(first, { ...context, start, interrupted });
      if (exit && !ending.firstExit) ending.observe(exit);
    };
    const endingFacts = () => ({ first: ending.first, start: ending.context.start, interrupted: ending.context.interrupted });
    const endingState = (result = classifyEnding(ending)) => {
      if (result.phase === 'ended') {
        if (result.exitCode !== undefined) session.exitCode = result.exitCode;
        return SessionState.STOPPED;
      }
      if (result.phase === 'failed') return SessionState.ERROR;
      const message = `[SessionManager ${sessionId}] Terminal event classified as nonterminal phase ${result.phase}`;
      if (shadowMode() === 'strict') throw new Error(message);
      this.logger.error(message);
      return SessionState.ERROR;
    };
    const handlers = new Map<string, (...args: any[]) => void>(); // eslint-disable-line @typescript-eslint/no-explicit-any -- Event handlers require flexible argument signatures to support various event types

    // Reset first-stop tracking for this launch — a session may be re-launched.
    session.firstStopHandled = false;
    session.lastStop = undefined;
    // A new run's first stop shows full locals, never a diff against the old
    // run (issue #983). The transient entry-stop erase below is NOT a launch
    // boundary: the cache deliberately survives ordinary resumes.
    session.snapshotDiffBase = undefined;
    session.inFlightStep = undefined;
    session.lastStepProvenance = undefined;
    session.exitCode = undefined;
    session.adapterCapabilities = undefined;
    session.liveUpdateState = undefined;
    session.programEndExplanation = undefined;
    session.releasedChildReports = undefined;
    session.unconfirmedChildReleases = undefined;
    session.releasedChildCauses = undefined;
    session.releasedChildCap = undefined;
    session.descendantStops = undefined;
    session.failureDiagnostics = undefined;
    // Adapter degradation notes are per-launch (issue #441).
    session.adapterNotices = [];
    // Mandatory (issue #217): the relaunch's new proxyManager reports
    // isRunning()=true, which would resurrect a stale mirror record.
    session.exposure = undefined;
    // Each launch/attach starts with a fresh output buffer (issue #218).
    // Closure-captured (issue #358): this launch's handlers write to THIS
    // buffer instance, so an in-flight event from a previous run (still in a
    // microtask/IPC queue when restart_debugging swapped buffers) can never
    // land in the new launch's buffer and take an early seq.
    const outputBuffer = session.outputBuffer = new OutputRingBuffer();
    // One note once: on the session for the launch-result warning, and as an
    // attributed entry in this launch's buffer (issues #441, #746).
    const recordAdapterNotice = (rawNote: string): void => {
      // A worker-forwarded note carries the adapter's own words, which may
      // echo launch arguments: the same write-time redaction as every other
      // buffer entry (issue #237).
      const { text: note, redacted } = this.redactForBuffer(rawNote);
      if (session.adapterNotices?.includes(note)) {
        return;
      }
      (session.adapterNotices ??= []).push(note);
      const noteEntry = outputBuffer.push(
        'console',
        `[mcp-debugger] Warning: ${note}\n`,
        undefined,
        { ...(redacted ? { redacted: true } : {}), categoryOmitted: true }
      );
      if (noteEntry) {
        this.emit('output-captured', sessionId, noteEntry);
      }
    };
    // A new adapter instance has verified nothing yet: clear per-launch
    // breakpoint state so a relaunch reports honest verification (#238).
    for (const bp of session.breakpoints.values()) {
      resetBinding(bp);
    }
    for (const bp of session.functionBreakpoints?.values() ?? []) {
      resetBinding(bp);
    }

    // Adapters whose first stopped event after launch may not carry
    // reason='entry' opt into a relaxed first-stop auto-continue rule:
    // js-debug reports a stopOnEntry:true entry stop as 'pause' or
    // 'breakpoint', and a launch with function breakpoints armed (issue
    // #295) forces that entry stop even when the caller asked for
    // stopOnEntry:false. Identified by the policy flag
    // `pauseAfterChildAttach`, which today is true only for js-debug. Other
    // adapters keep the strict reason==='entry' check, and a stop that
    // answers the user's own pause_execution is exempt everywhere (see
    // answersUserPause below).
    let firstStopMayBeNonEntry = false;
    try {
      // Read off the tree's root on purpose. The forced pause this flag
      // stands for is issued on the launch's own connection; an adopted
      // child's connection issues none, and its own value is false. A
      // child keeps the root's reading here all the same: under it a
      // child's first stop that no breakpoint, exception or user pause
      // explains is resumed unseen, and whether such a stop should be
      // shown instead is a question of its own (js-debug has leaked its
      // own entry break into a child's first stop under load, issue
      // #1097), not part of reading the child's breakpoints correctly.
      firstStopMayBeNonEntry = this.clientBehaviorOf(this.rootOf(session)).pauseAfterChildAttach === true;
    } catch (err) {
      this.logger.debug(`[SessionManager ${sessionId}] Could not determine adapter policy for first-stop heuristic: ${err instanceof Error ? err.message : String(err)}`);
    }

    // Mode facts, shared by the stop-reason normalization and the auto-continue
    // decision after it, and read again when a held stop settles (issue #1097)
    // so a stop that landed meanwhile is accounted for. Attach sessions have no
    // launch entry stop to skip: any stop observed after attach is either the
    // deliberate post-attach pause issued by attachToProcess (pauseAfterAttach
    // policies) or a real debug event, and auto-continuing those resumed the
    // target right after we paused it (issue #124), so auto-continue is
    // launch-only.
    const readStopModeFacts = (): { isFirstStop: boolean; isAttachSession: boolean; stopOnEntry: boolean } => {
      const isFirstStop = !session.firstStopHandled;
      const launchArgsRecord = effectiveLaunchArgs as Record<string, unknown>;
      const isAttachSession =
        launchArgsRecord.request === 'attach' ||
        launchArgsRecord.__attachMode === true;
      // Whether the session asked for an initial stop. The two modes default
      // differently: a launch stops on entry only when asked (`=== true`), an
      // attach stops unless told not to (`!== false`) — the reading the attach
      // controller and the adapters (CodeLLDB's `stopOnEntry ?? true`) apply.
      // A default attach reaches here as `stopOnEntry: undefined`: the launch
      // default (false) is spread first and the caller's undefined key over it
      // (issue #817).
      const stopOnEntry = isAttachSession
        ? effectiveLaunchArgs.stopOnEntry !== false
        : effectiveLaunchArgs.stopOnEntry === true;
      return { isFirstStop, isAttachSession, stopOnEntry };
    };

    // Compare holds by identity so even a new stop on the same thread
    // supersedes an outstanding source lookup.
    type SourceLineHold = { threadId: number | undefined };
    let heldStop: SourceLineHold | undefined;

    // The stop, named and recorded. Runs in the stopped handler's own call
    // stack — or, for a stop whose reason depends on the source line under its
    // top frame (issue #1097), once that line has been read.
    const settleStop = (
      threadId: number | undefined,
      rawReason: string,
      body: DebugProtocol.StoppedEvent['body'] | undefined,
      topFrameLine: StopTopFrameLine | undefined,
      hold?: SourceLineHold
    ): void => {
      if (hold && (hold !== heldStop || session.proxyGeneration !== generation || isTerminalSessionState(session.state))) {
        // The session resumed, stopped again, ended or was relaunched while
        // the line was read. Never revive or resume an obsolete stop.
        this.logger.info(
          `[SessionManager ${sessionId}] Held stop dropped: the session moved on while its source line was read (state=${session.state})`
        );
        return;
      }
      heldStop = undefined;
      // A stop that names breakpoint ids proves those breakpoints are bound,
      // whatever the adapter reported (or never reported) about them (issue
      // #673: js-debug launch verifies a source-mapped request under its
      // generated path and sends no event at all for a node_modules one).
      // Applied first so the id sets below see the freshest truth.
      if (Array.isArray(body?.hitBreakpointIds) && body.hitBreakpointIds.length > 0) {
        for (const hit of applyHitBreakpointIds(session, body.hitBreakpointIds)) {
          this.logger.info('debug:breakpoint', {
            event: 'verified',
            via: 'hit',
            sessionId,
            sessionName: session.name,
            breakpointId: hit.breakpoint.id,
            adapterId: hit.adapterId,
            ...(hit.kind === 'line'
              ? { file: (hit.breakpoint as Breakpoint).file, line: (hit.breakpoint as Breakpoint).line }
              : { functionName: (hit.breakpoint as FunctionBreakpoint).functionName }),
            verified: true,
            timestamp: Date.now(),
          });
        }
      }
      // Give the adapter policy a chance to normalize misleading raw reasons
      // (e.g. CodeLLDB reports a SIGSTOP-delivered pause as 'exception')
      // before the reason drives auto-continue, lastStop, and exceptionInfo.
      let reason = rawReason;
      let pauseIntent: ReturnType<typeof getCurrentPauseIntent>;
      const { isFirstStop, isAttachSession, stopOnEntry } = readStopModeFacts();
      try {
        const policy = this.sessionStore.selectPolicy(session.language);
        // Collect the adapter-assigned ids of all user breakpoints so the
        // policy can distinguish internal adapter breakpoints (e.g.
        // CodeLLDB's rust_panic filter, issue #260) from user ones, and
        // label function-breakpoint hits (issue #302). Each kind's set is
        // only usable when its bookkeeping is complete — a breakpoint with
        // an unknown id makes the disjointness inference unsafe.
        const lineIds = new Set<number>();
        let lineComplete = true;
        for (const bp of session.breakpoints.values()) {
          if (typeof bp.adapterId === 'number') {
            lineIds.add(bp.adapterId);
          } else {
            lineComplete = false;
            break;
          }
        }
        const fnIds = new Set<number>();
        let fnComplete = true;
        for (const bp of session.functionBreakpoints.values()) {
          if (typeof bp.adapterId === 'number') {
            fnIds.add(bp.adapterId);
          } else {
            fnComplete = false;
            break;
          }
        }
        const userBreakpointIds: ReadonlySet<number> | undefined =
          lineComplete && fnComplete ? new Set([...lineIds, ...fnIds]) : undefined;
        pauseIntent = getCurrentPauseIntent(session);
        // Mode facts for policies whose adapter reports a launch's entry stop
        // under a generic reason (rdbg's `pause`, issue #798) or an attach's
        // own initial stop as an exception (CodeLLDB's Windows break-in, issue
        // #817): a launch or an attach, the first stop or a later one, and
        // whether the session asked for an initial stop at all.
        const normalized = policy.normalizeStopReason?.(rawReason, body, {
          pausePending: pauseIntent !== undefined,
          ...(pauseIntent ? { pauseSource: pauseIntent.source } : {}),
          sessionMode: isAttachSession ? 'attach' : 'launch',
          firstStop: isFirstStop,
          stopOnEntry,
          userBreakpointIds,
          functionBreakpointIds: fnComplete ? fnIds : undefined,
          lineBreakpointCount: session.breakpoints.size,
          functionBreakpointCount: session.functionBreakpoints.size,
          ...(topFrameLine ? { topFrameLine } : {})
        });
        if (normalized && normalized !== rawReason) {
          this.logger.info(
            `[SessionManager ${sessionId}] Stop reason normalized: '${rawReason}' -> '${normalized}'`
          );
          reason = normalized;
        }
      } catch (err) {
        this.logger.debug(
          `[SessionManager ${sessionId}] Stop-reason normalization failed; keeping raw reason '${rawReason}': ${err instanceof Error ? err.message : String(err)}`
        );
      }
      if (BREAKPOINT_STOP_REASONS.has(reason)) {
        session.run.breakpointStopOccurred = true;
      }
      clearPauseIntent(session);
      this.logger.debug(`[SessionManager] handleStopped: session=${sessionId} currentState=${session.state} reason=${reason} threadId=${threadId}`);
      this.logger.info(`[ProxyManager ${sessionId}] Stopped event: thread=${threadId}, reason=${reason}`);

      // Log debug state change with structured logging
      // Note: We don't have location info at this point, but that could be added later if needed
      this.logger.info('debug:state', {
        event: 'paused',
        sessionId: sessionId,
        sessionName: session.name,
        reason: reason,
        threadId: threadId,
        timestamp: Date.now()
      });

      // Reasons that always reflect explicit user-visible debug events.
      // Even on the very first stop, these must NOT be auto-continued —
      // the user set the breakpoint or hit the exception deliberately.
      const userBreakReasons = USER_BREAK_REASONS;
      // Attach sessions have no launch entry stop to skip: any stop observed
      // after attach is either the deliberate post-attach pause issued by
      // attachToProcess (pauseAfterAttach policies) or a real debug event.
      // Auto-continuing those resumed the target right after we paused it
      // (issue #124), so auto-continue is launch-only.
      // A stop that answers a pause the user asked for is never the launch's
      // entry stop, whatever its reason or position (issue #704): with no
      // forced entry pause on a stopOnEntry:false js launch, the user's own
      // pause_execution can be the first stop, and the relaxed rule below
      // would resume it within a millisecond.
      const answersUserPause = pauseIntent?.source === 'user';
      const shouldAutoContinue =
        !isAttachSession &&
        !stopOnEntry &&
        !answersUserPause &&
        (reason === 'entry' ||
          (firstStopMayBeNonEntry && isFirstStop && !userBreakReasons.has(reason)));

      // Handle auto-continue for stopOnEntry=false
      if (shouldAutoContinue) {
        this.logger.info(`[ProxyManager ${sessionId}] Auto-continuing (stopOnEntry=false) [reason=${reason}, firstStop=${isFirstStop}]`);
        // Record the transient stop before sending the automatic continue.
        const autoContinuedStop = {
          reason,
          ...(reason !== rawReason ? { rawReason } : {}),
          threadId,
          timestamp: Date.now(),
          ...(body?.description ? { description: body.description } : {}),
          ...(body?.text ? { text: body.text } : {})
        };
        recordStopScope(autoContinuedStop, body?.allThreadsStopped);
        const seq = body && stopOrder(proxyManager).numbers.get(body);
        if (seq !== undefined) stopOrder(proxyManager).numbers.set(autoContinuedStop, seq);
        session.lastStop = autoContinuedStop;
        this._updateSessionState(session, SessionState.PAUSED, { site: 'settleStop.hidden', event: 'stop-hidden' });
        // Erase the transient stop however the continue settles. The identity
        // check is what keeps it safe: a newer user-visible stop that raced
        // the continue replaced the record and must survive, and a continue
        // that failed with the session still PAUSED is genuinely at this stop.
        // Terminal states count as "no longer at it" alongside RUNNING: the
        // debuggee's 'terminated' can beat the continue (resolving it late, or
        // rejecting it outright), and skipping the erase then listed a
        // finished program as stopped with an 'entry' stop (issue #720).
        const clearTransientEntryStop = () => {
          const movedOn =
            session.state === SessionState.RUNNING || isTerminalSessionState(session.state);
          if (movedOn && session.lastStop === autoContinuedStop) {
            session.lastStop = undefined;
          }
        };
        this.handleAutoContinue(sessionId)
          .then(clearTransientEntryStop)
          .catch(err => {
            clearTransientEntryStop();
            this.logger.error(`[ProxyManager ${sessionId}] Error auto-continuing:`, err);
          });
      } else {
        // An adapter may decorate the exception name it reports — pydevd's
        // "AssertionError       (note: full exception trace is shown but
        // execution is paused at: <fn>)" at a user-unhandled stop (issue
        // #985) — in the stopped event's text and in exceptionInfo's
        // exceptionId / typeName alike. The policy says what the class is,
        // and the record is normalized here, at the write, so every reader
        // (wait_for_stop, list_debug_sessions, get_stack_trace, the snapshot)
        // names the exception the same way (issue #1047). Nothing the adapter
        // said is lost: the note's content, which frame is paused, is the
        // answer's location. Exception stops only; a policy that has no hook,
        // or a language with no policy, keeps the adapter's words. The same
        // hook reads the traceback text (issue #1296): pydevd marks the live
        // frame's line in it with " (Current frame)", as it marks the frame.
        let normalizeExceptionText: AdapterPolicy['normalizeExceptionText'];
        if (reason === 'exception') {
          try {
            const policy = this.sessionStore.selectPolicy(session.language);
            normalizeExceptionText = policy.normalizeExceptionText?.bind(policy);
          } catch {
            // no policy for this language: keep the adapter's words
          }
        }
        // A value that is not text (an adapter outside the DAP types) passes
        // through as it came: the hook reads strings, and one that threw here
        // would lose the whole exceptionInfo merge, id and message included.
        const exceptionName = (value: string): string =>
          normalizeExceptionText && typeof value === 'string' ? normalizeExceptionText(value, 'typeName') : value;
        const exceptionTrace = (value: string): string =>
          normalizeExceptionText && typeof value === 'string' ? normalizeExceptionText(value, 'stackTrace') : value;

        // Record why we stopped so it stays queryable after the fact
        // (list_debug_sessions / get_stack_trace, issue #214). Auto-continued
        // entry stops are deliberately not recorded — the user never saw them.
        // description/text carry e.g. the exception class/message (issue #220).
        session.lastStop = {
          reason,
          ...(reason !== rawReason ? { rawReason } : {}),
          threadId,
          timestamp: Date.now(),
          ...(body?.description ? { description: exceptionName(body.description) } : {}),
          ...(body?.text ? { text: exceptionName(body.text) } : {})
        };
        recordStopScope(session.lastStop, body?.allThreadsStopped);
        const order = stopOrder(proxyManager);
        const seq = body && order.numbers.get(body);
        if (seq !== undefined) order.numbers.set(session.lastStop, seq);
        if (order.resumed(seq, threadId) || order.unanswered(seq)) return;
        if (session.inFlightStep) {
          // Another thread may interrupt the step. Its stack cannot prove
          // anything about motion on the thread that received the command.
          if (!session.inFlightStep.unbound && order.ownsLanding(session.inFlightStep.owner, seq) &&
              (threadId === undefined || threadId === session.inFlightStep.threadId)) {
            observeStep({
              stopRef: session.lastStop,
              flavor: session.inFlightStep.flavor,
              origin: session.inFlightStep.origin
            });
          }
          session.inFlightStep = undefined;
        }
        this.countStopOnAncestors(session);
        this._updateSessionState(session, SessionState.PAUSED, { site: 'settleStop.shown', event: 'stop-shown' });

        // Best-effort exceptionInfo enrichment (issue #243): fire-and-forget
        // after the synchronous PAUSED transition (step/continue barriers rely
        // on it). Gated on the live adapter capability; failures are swallowed
        // — the .catch also absorbs the rejection when the proxy exits with
        // the request in flight. Also gated on the ADAPTER's raw reason being
        // 'exception': for a policy-normalized stop (e.g. a Rust panic
        // delivered as CodeLLDB's internal breakpoint, issue #260) the
        // adapter would answer about the breakpoint, not the panic —
        // confirmed live: {exceptionId: 'Breakpoint', description:
        // 'breakpoint 1.1'} — which is misleading, not enriching.
        if (
          reason === 'exception' &&
          rawReason === 'exception' &&
          typeof threadId === 'number' &&
          session.adapterCapabilities?.supportsExceptionInfoRequest
        ) {
          const stopRef = session.lastStop;
          const enrichment = bindStop({
            getSession: id => this._getSessionById(id),
            descendantsOf: id => this.descendantsDepthFirst(id)
          }, sessionId, session);
          enrichment?.sendDapRequest<DebugProtocol.ExceptionInfoResponse>(
              'exceptionInfo',
              { threadId },
              { timeoutMs: 3000 }
            )
            .then((resp) => {
              const info = resp?.body;
              // Stale-guard: only merge while this stop is still current.
              if (!info || !enrichment.finalize()) {
                return;
              }
              const details = info.details;
              // The same lens as the stop record above (issue #1047): the
              // type-name fields and the traceback text (issue #1296) lose
              // the adapter's decoration; message and description are kept
              // as reported.
              stopRef.exceptionInfo = {
                exceptionId: exceptionName(info.exceptionId),
                breakMode: info.breakMode,
                ...(info.description ? { description: info.description } : {}),
                ...(details
                  ? {
                      details: {
                        ...(details.message ? { message: details.message } : {}),
                        ...(details.typeName ? { typeName: exceptionName(details.typeName) } : {}),
                        ...(details.fullTypeName ? { fullTypeName: exceptionName(details.fullTypeName) } : {}),
                        ...(details.stackTrace ? { stackTrace: exceptionTrace(details.stackTrace) } : {})
                      }
                    }
                  : {})
              };
              this.logger.debug(
                `[SessionManager ${sessionId}] exceptionInfo enrichment merged (exceptionId=${info.exceptionId})`
              );
            })
            .catch((err) => {
              this.logger.debug(
                `[SessionManager ${sessionId}] Best-effort exceptionInfo failed: ${err instanceof Error ? err.message : String(err)}`
              );
            });
        }
      }

      session.firstStopHandled = true;
      // A stop only a live debugger produces is stronger evidence than the
      // policy's noDebug pin: this adapter build debugs after all, so the
      // later surfaces must stop explaining themselves in debugger-off
      // terms (issue #749). Judged on what the adapter itself reported, not
      // the policy's relabel: js-debug lands a pause, a step and a
      // `debugger;` statement (relabelled 'breakpoint') under noDebug with
      // its breakpoints still off.
      if (stopProvesDebuggerOn(reason, rawReason, body)) {
        session.run.launchDebuggerOff = undefined;
      }
    };

    // Named function for stopped event
    const handleStopped = (threadId: number | undefined, rawReason: string, body?: DebugProtocol.StoppedEvent['body']) => {
      heldStop = undefined;
      // A view may emit directly without a worker body. Number it before
      // the source-line hold so a newer arrival can supersede this one.
      const order = stopOrder(proxyManager);
      body ??= { reason: rawReason, threadId };
      if (!order.numbers.has(body)) order.recordStop(body, undefined, {
        view: sessionId, error: text => this.logger.error(text)
      });
      // A policy may need the source line under the stop's top frame before
      // it can name the stop (issue #1097: js-debug's leaked module-entry break
      // and a `debugger;` statement arrive with one body). The hold never
      // enters PAUSED — the session stays RUNNING, so a wait keeps waiting —
      // and the settle then runs lastStop → PAUSED → auto-continue in one call
      // stack, exactly as an unheld stop does (the #849 re-read still hides an
      // auto-continued stop). A read that fails answers no line, and the
      // policy keeps the answer it always gave.
      if (this.stopNeedsSourceLine(session, rawReason, body, readStopModeFacts())) {
        this.logger.debug(`[SessionManager ${sessionId}] Holding stop (reason='${rawReason}') until its source line is read`);
        const hold = { threadId };
        heldStop = hold;
        this.readTopFrameLine(sessionId, proxyManager, threadId)
          .catch(() => undefined)
          .then((topFrameLine) => settleStop(threadId, rawReason, body, topFrameLine, hold))
          .catch((err) => this.logger.error(`[SessionManager ${sessionId}] Error settling a held stop:`, err));
        return;
      }
      settleStop(threadId, rawReason, body, undefined);
    };
    proxyManager.on('stopped', handleStopped);
    handlers.set('stopped', handleStopped);

    // Named function for continued event
    const handleContinued = (body?: DebugProtocol.ContinuedEvent['body']) => {
      // Match the worker's replay rule. Omitted scope can resume every thread.
      const scope = resumeScope(body);
      if (scope.covers(heldStop?.threadId)) {
        heldStop = undefined;
      }
      this.logger.debug(`[SessionManager] 'continued' event handler called for session ${sessionId}`);
      this.logger.info(`[ProxyManager ${sessionId}] Continued event`);
      
      // Log debug state change with structured logging
      this.logger.info('debug:state', {
        event: 'running',
        sessionId: sessionId,
        sessionName: session.name,
        timestamp: Date.now()
      });

      if (isTerminalSessionState(session.state)) return;
      const anchor = session.lastStop?.threadId;
      const single = body?.allThreadsContinued === false;
      const uncertain = single && !!session.lastStop && (anchor === undefined || body.threadId === undefined);
      if (uncertain && session.state === SessionState.UNKNOWN) return;
      if (!scope.covers(anchor)) return;
      if (!uncertain) stopOrder(proxyManager).coveringContinues++;
      // Guard against stale continued events arriving after a breakpoint stop.
      // If the session is already paused, keep it paused so inspections still work.
      if (!uncertain && session.state === SessionState.PAUSED) {
        this.logger.debug(
          `[SessionManager] Ignoring continued event for session ${sessionId} because state is already PAUSED`
        );
        // No state is written; the table's stale-continued row is recorded.
        this.stateShadow.note(session, { site: 'handleContinued', event: 'continued' });
        return;
      }

      // An armed pause intent is left alone here (issue #1146): a
      // `continued` is no proof that our pause was consumed. js-debug sends
      // one for every resume, its own source-map pauses during module
      // loading included, and clearing the intent on those let the real
      // pause stop be auto-continued as an entry stop.
      this._updateSessionState(session, uncertain ? SessionState.UNKNOWN : SessionState.RUNNING,
        uncertain ? { site: 'handleContinued', event: 'continued-uncertain' } : { site: 'handleContinued', event: 'continued' });
    };
    proxyManager.on('continued', handleContinued);
    handlers.set('continued', handleContinued);

    // Deferred breakpoint verification/relocation pushed by the adapter after
    // the setBreakpoints response (e.g. debugpy verifying once the module
    // loads). Match by adapter-assigned id first; fall back to (file, line)
    // via samePath, which tolerates the case and separator differences
    // between Windows-style paths (#236, #673).
    const handleBreakpoint = (body: DebugProtocol.BreakpointEvent['body']) => {
      // Strip the child-origin marker before anything else so it never leaks
      // past this handler (issues #500/#495).
      const fromChild = consumeChildOrigin(body);
      if (!body?.breakpoint) {
        return;
      }
      const eventBp = normalizeBreakpointAnswer(body.breakpoint, () => this.sessionStore.selectPolicy(session.language));
      const mirrorsToChild = mirrorsBreakpointsToChild(() => this.clientBehaviorOf(session));
      // Function breakpoints (issue #271 phase 3) match by adapterId ONLY —
      // DAP breakpoint events carry no function name, and letting them join
      // the (file,line) fallback below would let a function breakpoint bound
      // at some location steal a line breakpoint's event (or vice versa).
      if (typeof eventBp.id === 'number' && session.functionBreakpoints) {
        // An id two records hold addresses neither (issue #1220).
        const fnTarget = soleHolderOf(Array.from(session.functionBreakpoints.values()), eventBp.id);
        if (fnTarget) {
          // The same rules as the line branch below (issue #754): a stop that
          // proved the record bound outranks an unbound event (#673),
          // provenance is stamped, an unverified record claims no binding
          // location, and the adapter's words displace a stamped refusal.
          if (keepHitProven(fnTarget, eventBp)) {
            this.logger.debug(
              `[SessionManager ${sessionId}] Keeping hit-proven function breakpoint '${fnTarget.functionName}' verified despite an unverified event (id=${eventBp.id})`
            );
            return;
          }
          fnTarget.verified = eventBp.verified;
          fnTarget.verifiedBy = fnTarget.verified ? 'adapter' : undefined;
          recordTreeVerifiedBreakpoint(session, fnTarget);
          if (fnTarget.verified) {
            if (typeof eventBp.line === 'number') {
              fnTarget.boundLine = eventBp.line;
            }
            if (eventBp.source?.path) {
              fnTarget.boundFile = eventBp.source.path;
            }
          } else {
            fnTarget.boundFile = undefined;
            fnTarget.boundLine = undefined;
          }
          setAdapterMessage(fnTarget, eventBp.message, fnTarget.verified);
          this.logger.info('debug:breakpoint', {
            event: 'changed',
            sessionId,
            sessionName: session.name,
            breakpointId: fnTarget.id,
            functionName: fnTarget.functionName,
            line: fnTarget.boundLine,
            verified: fnTarget.verified,
            timestamp: Date.now(),
          });
          return;
        }
        // Function records share the id (issue #1220): the event is one of
        // theirs and names neither. It ends here, as the rule above says:
        // it must not go on to the location match below and be taken by a
        // line breakpoint that sits where the function is bound.
        for (const candidate of session.functionBreakpoints.values()) {
          if (candidate.adapterId === eventBp.id) {
            return;
          }
        }
      }

      const all = Array.from(session.breakpoints.values());
      // By the adapter's id while exactly one record holds it; an id that
      // two records hold says nothing about which of them this is, and
      // the event goes by its location below (issue #1220).
      let target = typeof eventBp.id === 'number'
        ? soleHolderOf(all, eventBp.id)
        : undefined;
      const matchedByAdapterId = target !== undefined;
      if (!target && eventBp.source?.path !== undefined && typeof eventBp.line === 'number') {
        const eventPath = eventBp.source.path;
        const atLocation = all.filter(bp => samePath(bp.file, eventPath) && bp.line === eventBp.line);
        // Twins at one location (a plain and a conditional breakpoint): a
        // child-origin stub carrying an id claims the first twin that has no
        // id yet, so the replay's stubs map positionally instead of all
        // landing on the first record (issue #673).
        target =
          (fromChild && typeof eventBp.id === 'number'
            ? atLocation.find(bp => bp.adapterId === undefined)
            : undefined) ?? atLocation[0];
      }
      if (!target) {
        const stored = all
          .map(bp => `${bp.file}:${bp.line}(adapterId=${bp.adapterId ?? 'none'})`)
          .join(', ');
        this.logger.debug(
          `[SessionManager ${sessionId}] Breakpoint event matched no stored breakpoint (event: id=${eventBp.id}, verified=${eventBp.verified}, ${eventBp.source?.path}:${eventBp.line}, message=${eventBp.message ?? 'none'}); stored: [${stored}]`
        );
        return;
      }
      // Child-mirroring adapters (js-debug): the parent session emits its own
      // breakpoint events with pessimistic verified:false and parent-space ids
      // that share the child's integer id space (issue #495) — so a parent
      // stub can even match a stored child id. A non-child downgrade of a
      // verified record is the parent contradicting the authoritative child;
      // ignore it whether it matched by id or by (file,line). Child-origin
      // downgrades (real unbinding) still apply.
      if (mirrorsToChild && !fromChild && matchedByAdapterId) {
        // A parent-space id never addresses a record: the ids stored here
        // are the child's, and the two spaces collide (issue #495).
        this.logger.debug(
          `[SessionManager ${sessionId}] Ignoring parent breakpoint event that matched ${target.file}:${target.line} only by a colliding id`
        );
        return;
      }
      if (mirrorsToChild && !fromChild && target.verified === true && eventBp.verified === false) {
        this.logger.debug(
          `[SessionManager ${sessionId}] Ignoring non-authoritative breakpoint downgrade for ${target.file}:${target.line}`
        );
        return;
      }
      if (keepHitProven(target, eventBp, { acceptId: !mirrorsToChild || fromChild })) {
        // A stop already proved this breakpoint bound (issue #673). js-debug
        // answers "unbound" on every replace-all for a location it cannot
        // map to a source; the CDP breakpoint underneath keeps firing. The
        // id was kept current (when it is the child's) and nothing else.
        this.logger.debug(
          `[SessionManager ${sessionId}] Keeping hit-proven breakpoint ${target.file}:${target.line} verified despite an unverified echo (id=${eventBp.id})`
        );
        return;
      }
      target.verified = eventBp.verified;
      target.verifiedBy = target.verified ? 'adapter' : undefined;
      recordTreeVerifiedBreakpoint(session, target);
      // Where it bound: the request stays the request; a different file is
      // reported as boundFile/boundLine, a same-file move lands in `line`.
      applyBoundLocation(target, eventBp.source?.path, eventBp.line);
      if (!target.verified) {
        target.boundFile = undefined;
        target.boundLine = undefined;
      }
      // A provisional "unbound" note or a stamped refusal must not survive
      // verification, and a leaked l10n key must not reach the user (issues
      // #471, #754). When the event carries no message, settle the stored
      // one: js-debug's bind event omits `message`, so a note stamped earlier
      // would otherwise outlive the verification it contradicts.
      setAdapterMessage(target, eventBp.message, target.verified);
      // The id: any non-mirroring adapter's, or the child's — provisional or
      // not. js-debug keeps an entry's id across re-sends, and the #495
      // hazard was the PARENT's colliding id space, which the child-origin
      // marker excludes above. Stamping it from the child's first stub is
      // what lets a later verification under a generated path, or a stop
      // that names the id, reach this record (issue #673).
      if (typeof eventBp.id === 'number' && (!mirrorsToChild || fromChild)) {
        target.adapterId = eventBp.id;
      }
      this.logger.info('debug:breakpoint', {
        event: 'changed',
        sessionId,
        sessionName: session.name,
        breakpointId: target.id,
        file: target.file,
        line: target.line,
        ...(target.boundFile !== undefined ? { boundFile: target.boundFile, boundLine: target.boundLine } : {}),
        verified: target.verified,
        timestamp: Date.now(),
      });
    };
    proxyManager.on('breakpoint', handleBreakpoint);
    handlers.set('breakpoint', handleBreakpoint);

    // Once teardown starts these listeners may enrich only their own run.
    const current = () => session.proxyGeneration === generation;
    const handleTerminated = () => {
      if (!current()) return;
      if (ending.first?.kind !== 'terminated') ending.observe({ kind: 'terminated' }, context);
      if (this.endingViews.has(proxyManager) || ending.stopRequested) return;
      const state = endingState();
      clearPauseIntent(session);
      session.inFlightStep = undefined;
      this.logger.debug(`[SessionManager] handleTerminated: session=${sessionId} currentState=${session.state}`);
      this.logger.info(`[ProxyManager ${sessionId}] Terminated event`);

      // Log debug state change with structured logging
      this.logger.info('debug:state', {
        event: 'stopped',
        sessionId: sessionId,
        sessionName: session.name,
        timestamp: Date.now()
      });

      this.noteUnboundFunctionBreakpoints(session, outputBuffer);
      this.recordProgramEndExplanation(session, outputBuffer);
      if (isTerminalSessionState(session.state)) {
        this.stateShadow.note(session, { site: 'handleTerminated', event: 'terminated' });
      } else {
        this._updateSessionState(session, state, { site: 'handleTerminated', event: 'terminated', facts: endingFacts() });
      }

      this.cleanupProxyEventHandlers(session, proxyManager, true);
      session.lastProxyPid = proxyManager.getProxyPid?.() ?? session.lastProxyPid;
      session.proxyManager = undefined;

      // Reap the proxy process instead of just dropping the reference. The
      // worker normally self-exits after 'terminated', but if its shutdown
      // stalls (e.g. a hung adapter process) nothing else reaps it — on
      // Windows especially, orphans accumulate (issue #122). stop() is
      // idempotent against an already-exiting worker and force-kills after 5s.
      // The promise is retained so closeSession can await it (issue #502).
      this.stopOrDeferWorker(session, proxyManager, 'terminated');
    };
    proxyManager.on('terminated', handleTerminated);
    handlers.set('terminated', handleTerminated);

    // Named function for exited event
    let exitHandled = false;
    const handleExited = (exitCode?: number) => {
      if (!current() || exitHandled) return;
      exitHandled = true;
      if (!ending.firstExit) ending.observe({ kind: 'exited', code: exitCode }, context);
      const result = classifyEnding(ending);
      // A promoted X during a failed start is a record-only diagnostic.
      const noteDiagnostic = () => {
        if (result.diagnosticExit === undefined || result.first?.kind === 'terminated') return;
        const explanation = session.programEndExplanation ??= { note: '' };
        explanation.note = [explanation.note, diagnosticNote(result)].filter(Boolean).join(' ');
      };
      if (this.endingViews.has(proxyManager)) {
        if (result.exitCode !== undefined) session.exitCode = result.exitCode;
        noteDiagnostic();
        return;
      }
      const state = endingState(result);
      clearPauseIntent(session);
      session.inFlightStep = undefined;
      this.logger.debug(`[SessionManager] handleExited: session=${sessionId} currentState=${session.state} exitCode=${exitCode}`);
      this.logger.info(`[ProxyManager ${sessionId}] Exited event (exitCode=${exitCode})`);
      this.noteUnboundFunctionBreakpoints(session, outputBuffer);
      this.recordProgramEndExplanation(session, outputBuffer);
      noteDiagnostic();
      if (isTerminalSessionState(session.state)) {
        this.stateShadow.note(session, { site: 'handleExited', event: 'exited' });
      } else {
        this._updateSessionState(session, state, { site: 'handleExited', event: 'exited', facts: endingFacts() });
      }

      this.cleanupProxyEventHandlers(session, proxyManager, true);
      session.lastProxyPid = proxyManager.getProxyPid?.() ?? session.lastProxyPid;
      session.proxyManager = undefined;

      // Reap the proxy process (see handleTerminated for rationale, issue
      // #122); promise retained for closeSession (issue #502).
      this.stopOrDeferWorker(session, proxyManager, 'exited');
    };
    proxyManager.on('exited', handleExited);
    handlers.set('exited', handleExited);

    // Single runtime writers for `session.run.expectsProgramTarget` and
    // `session.run.programTargetConnected` (issue #1464).
    const recordExpectsProgramTarget = () => {
      session.run.expectsProgramTarget = true;
    };
    proxyManager.on('expects-program-target', recordExpectsProgramTarget);
    handlers.set('expects-program-target', recordExpectsProgramTarget);

    const recordProgramTargetConnected = () => {
      if (tracksProgramTarget(session.run)) {
        session.run.programTargetConnected = true;
      }
    };
    proxyManager.on('program-target-connected', recordProgramTargetConnected);
    handlers.set('program-target-connected', recordProgramTargetConnected);

    // Named function for adapter configured event
    const handleAdapterConfigured = () => {
      this.logger.debug(`[SessionManager] 'adapter-configured' event handler called for session ${sessionId}`);
      this.logger.info(`[ProxyManager ${sessionId}] Adapter configured`);
      recordProgramTargetConnected();
      // Readiness is not a resume signal. Some adapters (notably rdbg) emit a
      // real stopped event synchronously with configurationDone, before this
      // status. Preserve that observed pause; only project RUNNING when no
      // stop has already established the stronger state.
      if (!effectiveLaunchArgs.stopOnEntry && session.state !== SessionState.UNKNOWN && session.state !== SessionState.PAUSED) {
        this._updateSessionState(session, SessionState.RUNNING, {
          site: 'handleAdapterConfigured',
          event: 'adapter-configured',
          facts: { stopOnEntry: Boolean(effectiveLaunchArgs.stopOnEntry) }
        });
      }
    };
    proxyManager.on('adapter-configured', handleAdapterConfigured);
    handlers.set('adapter-configured', handleAdapterConfigured);

    // Named function for adapter capabilities (issue #243): store the live
    // initialize response body and warn when the static policy exception
    // filter table drifted from what the adapter actually advertises.
    const handleAdapterCapabilities = (capabilities: DebugProtocol.Capabilities) => {
      session.adapterCapabilities = capabilities;
      this.logger.debug(
        `[SessionManager ${sessionId}] Adapter capabilities captured (supportsExceptionInfoRequest=${capabilities.supportsExceptionInfoRequest === true})`
      );
      try {
        const table = this.sessionStore
          .selectPolicy(session.language)
          .getInitializationBehavior?.().exceptionFilters;
        // Empty per-mode arrays mean "mode unsupported", not drift — the
        // union naturally drops them (e.g. Ruby's uncaught: []).
        const declared = [...new Set([...(table?.uncaught ?? []), ...(table?.all ?? [])])];
        if (declared.length > 0) {
          const advertisedFilters = capabilities.exceptionBreakpointFilters;
          if (!advertisedFilters || advertisedFilters.length === 0) {
            this.logger.warn(
              `[SessionManager ${sessionId}] Adapter advertises no exceptionBreakpointFilters, but the '${session.language}' policy declares [${declared.join(', ')}]`
            );
          } else {
            const advertised = new Set(advertisedFilters.map((f) => f.filter));
            const missing = declared.filter((id) => !advertised.has(id));
            if (missing.length > 0) {
              this.logger.warn(
                `[SessionManager ${sessionId}] Exception filter drift: '${session.language}' policy declares [${missing.join(', ')}] not advertised by the adapter (advertised: [${[...advertised].join(', ')}])`
              );
            }
          }
        }
      } catch (err) {
        this.logger.debug(
          `[SessionManager ${sessionId}] Exception filter drift check skipped: ${err instanceof Error ? err.message : String(err)}`
        );
      }

      // Logpoint drift check (issue #235): a logpoint was accepted pre-launch
      // (policy support true or unknown), but the live adapter does not
      // advertise supportsLogPoints — it will likely pause instead of log.
      if (capabilities.supportsLogPoints !== true) {
        for (const bp of session.breakpoints.values()) {
          if (bp.logMessage !== undefined) {
            this.logger.warn(
              `[SessionManager ${sessionId}] Logpoint at ${bp.file}:${bp.line} but the adapter does not advertise supportsLogPoints — it may pause instead of logging`
            );
            setCuratedMessage(bp, 'Adapter does not advertise logpoint support — this may pause instead of logging');
          }
        }
      }

      // Function-breakpoint drift check (issue #271 phase 3): accepted
      // pre-launch on unknown policy support, but the live adapter does not
      // advertise supportsFunctionBreakpoints — it will never bind. Skipped
      // for CDP-delivered function breakpoints (issue #295): js-debug's live
      // capabilities honestly say false, but our proxy bridge binds them out
      // of band, so the adapter bit carries no signal here.
      const fnBpViaCdp = (() => {
        try {
          return this.sessionStore.selectPolicy(session.language).functionBreakpointsVia === 'cdp';
        } catch {
          return false;
        }
      })();
      if (!fnBpViaCdp && capabilities.supportsFunctionBreakpoints !== true && session.functionBreakpoints) {
        for (const bp of session.functionBreakpoints.values()) {
          this.logger.warn(
            `[SessionManager ${sessionId}] Function breakpoint on ${bp.functionName} but the adapter does not advertise supportsFunctionBreakpoints — it will not bind`
          );
          setCuratedMessage(bp, 'Adapter does not advertise function-breakpoint support — this breakpoint will not bind');
        }
      }
    };
    proxyManager.on('adapter-capabilities', handleAdapterCapabilities);
    handlers.set('adapter-capabilities', handleAdapterCapabilities);

    // The custom events the policy's live update asked the worker for (issue #876): folded
    // into the session's opaque per-policy state, which `hot_reload` reads.
    const handleDapEvent = (event: string, body: unknown) => {
      let live;
      try {
        live = this.sessionStore.selectPolicy(session.language).liveUpdate;
      } catch {
        return;
      }
      if (!live?.onEvent || !live.events?.includes(event)) {
        return;
      }
      session.liveUpdateState = live.onEvent(session.liveUpdateState, event, body);
      this.logger.debug(`[SessionManager ${sessionId}] live-update event ${event} recorded`);
    };
    proxyManager.on('dap-event', handleDapEvent);
    handlers.set('dap-event', handleDapEvent);

    // Pre-launch function-breakpoint sync results from the worker (issue
    // #302): stamp the adapter-assigned ids into the store immediately so a
    // stop that hits a function breakpoint right at launch (e.g. a
    // breakpoint on main) can be labeled — the post-launch re-sync loses
    // that race. Match by name (payload order mirrors the launch snapshot,
    // but the map may have changed mid-launch); consume each store entry at
    // most once so duplicate names update distinct entries.
    const handleFunctionBreakpointsSynced = (results: FunctionBreakpointSyncResult[]) => {
      const consumed = new Set<string>();
      for (const answer of results) {
        const result = normalizeBreakpointAnswer(answer, () => this.sessionStore.selectPolicy(session.language));
        const target = Array.from(session.functionBreakpoints.values()).find(
          (bp) => bp.functionName === result.name && !consumed.has(bp.id)
        );
        if (!target) {
          continue;
        }
        consumed.add(target.id);
        // The same rules as every other writer (issue #754): a stop that
        // already proved the record bound outranks an unbound echo (#673),
        // provenance is stamped, an unverified record claims no binding
        // location, and the adapter's own words survive into the store — a
        // refused pre-launch set is echoed with its refusal (#750) — while a
        // verifying echo without words drops a stamped refusal.
        if (keepHitProven(target, { verified: result.verified, id: result.id })) {
          continue;
        }
        target.verified = result.verified;
        target.verifiedBy = target.verified ? 'adapter' : undefined;
        recordTreeVerifiedBreakpoint(session, target);
        if (typeof result.id === 'number') {
          target.adapterId = result.id;
        }
        if (target.verified) {
          if (typeof result.line === 'number') {
            target.boundLine = result.line;
          }
          if (result.source) {
            target.boundFile = result.source;
          }
        } else {
          target.boundFile = undefined;
          target.boundLine = undefined;
        }
        if (result.refused === true && result.message !== undefined) {
          // The worker echoes a refused pre-launch set with the adapter's
          // refusal (#750): a note about the request, marked as such (#754).
          stampRefusalMessage(target, result.message);
        } else {
          setAdapterMessage(target, result.message, target.verified, { unchecked: uncheckedNoteField(result.uncheckedNote) });
        }
      }
    };
    proxyManager.on('function-breakpoints-synced', handleFunctionBreakpointsSynced);
    handlers.set('function-breakpoints-synced', handleFunctionBreakpointsSynced);

    // Pre-launch line-breakpoint sync results from the worker (issue #439):
    // stamp verified/adapterId into the store immediately. For a launch that
    // never pauses (a logpoint-only short program), the session is already
    // STOPPED when the post-launch re-sync gate runs, so this status is the
    // only path that ever stamps these breakpoints. Matched by the echoed
    // store id — exact, immune to the worker's path canonicalization.
    const handleBreakpointsSynced = (results: BreakpointSyncResult[]) => {
      // A mirroring connection (js-debug's root) does not send this status
      // today (queueing policies skip handleInitializedEvent); if it did,
      // its answers would be the launcher session's, which never downgrade
      // child-verified state or replace child-space adapter ids. An adopted
      // child's connection does send it: the adoption's own setBreakpoints
      // answers (ChildConnections.sendBreakpoints), the adapter's word for
      // that process, stamped in full below (issue #1211).
      const mirrorsToChild = mirrorsBreakpointsToChild(() => this.clientBehaviorOf(session));
      for (const answer of results) {
        const result = normalizeBreakpointAnswer(answer, () => this.sessionStore.selectPolicy(session.language));
        if (typeof result.id !== 'string') {
          continue; // legacy payload without an echo key
        }
        const target = session.breakpoints.get(result.id);
        if (!target) {
          continue; // removed mid-launch
        }
        if (mirrorsToChild) {
          target.verified = target.verified || result.verified;
          recordTreeVerifiedBreakpoint(session, target);
          settleStoredMessage(target);
          continue;
        }
        target.verified = result.verified;
        target.verifiedBy = target.verified ? 'adapter' : undefined;
        recordTreeVerifiedBreakpoint(session, target);
        if (typeof result.adapterId === 'number') {
          target.adapterId = result.adapterId;
        }
        if (typeof result.boundLine === 'number') {
          target.line = result.boundLine;
        }
        if (!target.verified) {
          target.boundFile = undefined;
          target.boundLine = undefined;
        }
        // The adapter's words when present; otherwise settle the stored note
        // — a clean sync must not wipe the capability-drift warning
        // handleAdapterCapabilities may have set, while a provisional
        // "unbound" note or a stamped refusal cannot outlive the
        // verification that contradicts it (issues #471, #754).
        if (result.refused === true && result.message !== undefined) {
          // The worker echoes a refused pre-launch set with the adapter's
          // refusal (#750): a note about the request, marked as such (#754).
          stampRefusalMessage(target, result.message);
        } else {
          setAdapterMessage(target, result.message, target.verified, { unchecked: uncheckedNoteField(result.uncheckedNote) });
        }
        this.logger.info('debug:breakpoint', {
          event: 'verified',
          sessionId,
          sessionName: session.name,
          breakpointId: target.id,
          file: target.file,
          line: target.line,
          verified: target.verified,
          timestamp: Date.now(),
        });
      }
    };
    proxyManager.on('breakpoints-synced', handleBreakpointsSynced);
    handlers.set('breakpoints-synced', handleBreakpointsSynced);

    // Named function for error event
    const handleError = (error: Error) => {
      if (!current()) return;
      ending.observe({ kind: 'error', message: error.message }, context);
      if (this.endingViews.has(proxyManager) || ending.stopRequested) return;
      const state = endingState();
      clearPauseIntent(session);
      session.inFlightStep = undefined;
      this.logger.debug(`[SessionManager] 'error' event handler called for session ${sessionId}`);
      this.logger.error(`[ProxyManager ${sessionId}] Error:`, error);
      // The worker's error report is synchronous and outruns the terminal
      // status behind it, and the launcher prefers lastProxyError: quote the
      // adapter's last word here too, unless the report already does (issue
      // #897). "DAP client error: read ECONNRESET" says nothing on its own.
      const stderrLine = lastAdapterStderrLine(proxyManager.getAdapterStderrTail?.());
      session.lastProxyError = stderrLine && !quotesAdapterStderrLine(error.message, stderrLine)
        ? `${error.message}; adapter stderr: "${stderrLine}"`
        : error.message;
      if (isTerminalSessionState(session.state)) {
        this.stateShadow.note(session, { site: 'handleError', event: 'error' });
      } else {
        this._updateSessionState(session, state, { site: 'handleError', event: 'error', facts: endingFacts() });
      }
      this.recordProxyFailure(session, error);

      this.cleanupProxyEventHandlers(session, proxyManager, true);
      session.lastProxyPid = proxyManager.getProxyPid?.() ?? session.lastProxyPid;
      session.proxyManager = undefined;

      // Reap the proxy process (see handleTerminated for rationale, issue
      // #122); promise retained for closeSession (issue #502).
      this.stopOrDeferWorker(session, proxyManager, 'error');
    };
    proxyManager.on('error', handleError);
    handlers.set('error', handleError);

    // Named function for exit event
    const handleExit = (code: number | null, signal?: string, expected?: boolean) => {
      if (!current()) return;
      if (this.endingViews.has(proxyManager) || ending.stopRequested) {
        if (proxyManager.rawExit) ending.observe(proxyManager.rawExit, context);
        return;
      }
      clearPauseIntent(session);
      session.inFlightStep = undefined;
      this.logger.debug(`[SessionManager] handleExit: session=${sessionId} currentState=${session.state} code=${code} signal=${signal} expected=${expected}`);
      this.logger.info(`[ProxyManager ${sessionId}] Exit: code=${code}, signal=${signal}, expected=${expected}`);
      // The adapter's own last word, when the worker sent one (issue #897).
      const stderrLine = lastAdapterStderrLine(proxyManager.getAdapterStderrTail?.());
      session.lastProxyExit = { code, signal, expected, ...(stderrLine ? { stderrLine } : {}) };
      const raw = proxyManager.rawExit ?? { kind: 'worker-exit', code, signal, expected };
      ending.observe(raw, { ...context, start: proxyManager.startStatus, interrupted: proxyManager.rawExit?.interrupted });
      const stateBeforeExit = session.state;
      // Publish the cause before state listeners (including wait_for_stop) wake.
      const state = endingState();
      const exitFacts = { ...endingFacts(), exit: { code, ...(signal !== undefined ? { signal } : {}), ...(expected !== undefined ? { expected } : {}) } };
      if (isTerminalSessionState(stateBeforeExit)) {
        this.stateShadow.note(session, {
          site: 'handleExit.ended',
          event: raw.kind === 'adapter-exit' ? 'adapter-exit' : raw.kind === 'connection-closed' ? 'connection-closed' : 'worker-exit',
          facts: exitFacts
        });
      } else {
        if (state === SessionState.ERROR) {
          session.programEndExplanation = proxyManager.loss ?? { note: unexpectedExitReason(code, signal, expected === undefined) };
        } else {
          const note = adapterExitNote(ending);
          if (note) session.programEndExplanation = { note };
        }
        this._updateSessionState(session, state, {
          site: 'handleExit',
          event: raw.kind === 'adapter-exit' ? 'adapter-exit' : raw.kind === 'connection-closed' ? 'connection-closed' : 'worker-exit',
          facts: exitFacts
        });
      }

      if (stateBeforeExit !== SessionState.ERROR && session.state === SessionState.ERROR) {
        const exitDescription = `code=${code ?? 'null'}${signal ? `, signal=${signal}` : ''}`;
        const exitError = Object.assign(
          new Error(
            `Debug proxy exited unexpectedly (${exitDescription})${stderrLine ? `; adapter stderr: "${stderrLine}"` : ''}`
          ),
          { code, signal, expected }
        );
        this.recordProxyFailure(session, exitError);
      }

      this.cleanupProxyEventHandlers(session, proxyManager, true);
      session.lastProxyPid = proxyManager.getProxyPid?.() ?? session.lastProxyPid;
      session.proxyManager = undefined;

      // A defined 'expected' marks the status-driven emission (the worker
      // REPORTED termination over IPC — the OS process may still be alive,
      // e.g. stranded mid-shutdown). Reap it like the other terminal
      // handlers; stop() is idempotent and cheap once the worker is truly
      // gone. The undefined case is the real child-process exit, where the
      // process is already dead and handleProxyExit cleaned up (issue #502).
      if (expected !== undefined) {
        this.stopOrDeferWorker(session, proxyManager, 'exit');
      } else {
        this.cleanupProxyEventHandlers(session, proxyManager);
      }
    };
    proxyManager.on('exit', handleExit);
    handlers.set('exit', handleExit);

    // Named function for debuggee output events (issue #218). Captures every
    // DAP 'output' event into the session's ring buffer so output stays
    // queryable (get_output tool / output resource) while running and after
    // the program exits, until the session is closed.
    const handleOutput = (body: DebugProtocol.OutputEvent['body'] | undefined) => {
      if (!body || typeof body.output !== 'string' || body.output.length === 0) {
        return;
      }
      // DAP: category defaults to 'console' when omitted. 'telemetry' is
      // adapter-internal noise (js-debug emits it constantly) — never debuggee
      // output, so it is dropped at write time.
      const category = body.category ?? 'console';
      if (category === 'telemetry') {
        return;
      }
      // Policy hooks below consult the language policy; a lookup failure
      // must never cost the user real output.
      let policy: AdapterPolicy | undefined;
      try {
        policy = this.sessionStore.selectPolicy(session.language);
      } catch {
        policy = undefined;
      }
      // Policy-declared adapter noise (issue #361 — e.g. LLDB DWARF-parser
      // spew): dropped from the buffer but kept in debug logs.
      try {
        if (policy?.shouldSuppressOutputEvent?.(category, body.output)) {
          this.logger.debug(
            `[SessionManager] Suppressed adapter-noise output event for session ${sessionId} (${category}): ${body.output.slice(0, 200)}`
          );
          return;
        }
      } catch {
        // keep the output
      }
      // Redact-at-write (issue #237): one hook covers both buffer readers —
      // the get_output tool and the debug:// output resource. The original
      // text is deliberately not retained.
      const { text, redacted } = this.redactForBuffer(body.output);
      // Neither a binding payload nor an engine's DAP data proves issuance.
      const producer: unknown = policy?.logpoints?.toWire && category === 'console' && body.data?.mcpBreakpointId;
      const breakpointId = isBreakpointId(producer) &&
        (session.breakpoints.get(producer)?.logMessage !== undefined || outputBuffer.wasLogpoint(producer))
        ? producer : undefined;
      // Push to the closure-captured buffer, NOT session.outputBuffer — see
      // the buffer construction above (issue #358).
      const entry: SessionOutputEntry | undefined = outputBuffer.push(
        category,
        text,
        undefined,
        {
          ...(redacted ? { redacted: true } : {}),
          breakpointId,
          ...(body.category === undefined ? { categoryOmitted: true } : {})
        }
      );
      // A stale callback can finish writing its captured buffer only.
      if (!current()) return;
      if (entry) {
        this.emit('output-captured', sessionId, entry);
      }
      // Policy-annotated degradation (issue #441 — e.g. CodeLLDB failing to
      // load Rust formatters): keep the raw line, then follow it with an
      // attributed explanation and record it for the launch-result warning.
      try {
        const note = policy?.annotateOutputEvent?.(category, body.output);
        if (note) {
          recordAdapterNotice(note);
        }
      } catch {
        // annotation must never break output capture
      }
    };
    proxyManager.on('output', handleOutput);
    handlers.set('output', handleOutput);

    // An adapter answer the worker forwards on its own (issue #746 — a
    // configuration request refused under an honoured noDebug): recorded
    // exactly like a policy annotation, and contained like one — a
    // subscriber throwing on the entry must not escape into the IPC
    // listener that dispatched the status.
    const handleAdapterNotice = (note: string) => {
      try {
        recordAdapterNotice(note);
      } catch (err) {
        this.logger.warn(
          `[SessionManager ${sessionId}] Recording an adapter notice failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    };
    proxyManager.on('adapter-notice', handleAdapterNotice);
    handlers.set('adapter-notice', handleAdapterNotice);

    // The session tree (issue #1081): a child the debuggee started, reported
    // on this session's connection, becomes a session of its own.
    const handleChildReported = (reported: ChildReportedEvent) => {
      void this.adoptReportedChild(session, proxyManager, reported);
    };
    proxyManager.on('child-reported', handleChildReported);
    handlers.set('child-reported', handleChildReported);

    // Preparation precedes this generation's reset. Seed its notices only
    // after the notice array and output buffer have been initialized, using
    // the same containment for subscribers that throw as worker notices.
    // The launch's own session only: a child shares the run record, and the
    // notes of its root's launch are about that launch, said once, there.
    if (!session.parentSessionId) {
      for (const note of session.run.launchConfigNotices ?? []) handleAdapterNotice(note);
    }

    // Store handlers in WeakMap
    this.sessionEventHandlers.set(proxyManager, handlers);
    this.logger.debug(`[SessionManager] Attached ${handlers.size} event handlers for session ${sessionId}`);
  }

  /**
   * Terminal-time note for function breakpoints that never bound (issue
   * #308): stamp bp.message (only when empty — an adapter message wins) and
   * append one warning entry to the session output buffer, so both
   * list_breakpoints and get_output explain the silent no-stop after the
   * program has exited. Idempotent via the empty-message check — the
   * terminated and exited handlers can both fire. Applies to bind-late
   * adapters too: never-bound at exit is a real signal even where
   * unverified-at-launch is by design.
   */
  /**
   * The policy's reading of the program's end (issue #877), recorded once at the end event for
   * every answer that reports it: the launch that ended within its hold, wait_for_stop, the
   * session listing. Best effort: a policy that throws adds nothing.
   */
  private recordProgramEndExplanation(session: ManagedSession, outputBuffer: OutputRingBuffer): void {
    try {
      const explain = this.sessionStore.selectPolicy(session.language).explainProgramEnd;
      if (!explain) {
        return;
      }
      const explanation = explain({ outputTail: outputBuffer.renderTail(PROGRAM_END_OUTPUT_TAIL_CHARS), exitCode: session.exitCode });
      if (explanation && (explanation.note !== undefined || explanation.data !== undefined)) {
        session.programEndExplanation = explanation;
      }
    } catch (error) {
      this.logger.debug(`[SessionManager ${session.id}] program-end explanation skipped: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  protected noteUnboundFunctionBreakpoints(session: ManagedSession, outputBuffer?: OutputRingBuffer): void {
    const neverBound: string[] = [];
    for (const bp of session.functionBreakpoints?.values() ?? []) {
      if (bp.verified || bp.message) {
        continue;
      }
      let hint: string | undefined;
      try {
        hint = this.sessionStore.selectPolicy(session.language).functionBreakpointNameHint?.(bp.functionName);
      } catch {
        hint = undefined;
      }
      setCuratedMessage(bp, `Never bound during this run — the debugger never resolved '${bp.functionName}', so the program never stopped there. Check the symbol name${hint ? ` (${hint})` : ''}`);
      neverBound.push(bp.functionName);
    }
    if (neverBound.length > 0) {
      const names = neverBound.map((n) => `'${n}'`).join(', ');
      // Write to the launch's own buffer when provided (issue #358) — a
      // restart may already have installed a fresh session.outputBuffer.
      const entry = (outputBuffer ?? session.outputBuffer)?.push(
        'console',
        `[mcp-debugger] Warning: function breakpoint(s) never bound during this run: ${names}. The program never stopped there — check the symbol name(s).\n`,
        undefined,
        { categoryOmitted: true }
      );
      if (entry) {
        this.emit('output-captured', session.id, entry);
      }
    }
  }

  /** Freeze phase and motion before a requested stop. Natural endings
   * already did so, possibly much earlier for a root with live children. */
  protected async stopView(session: ManagedSession, proxy: IProxyManager, releaseChild = false, natural = false): Promise<void> {
    // Explicit false keeps a natural reap distinct from a direct stop().
    if (proxy.endingRecord) {
      if (!natural) proxy.endingRecord.requestStop(releaseChild || borrowsProgram(session) ? 'release' : 'terminate');
      proxy.endingRecord.stopRequested ||= !natural;
    }
    const cleanup = (retain: boolean) => {
      try {
        this.cleanupProxyEventHandlers(session, proxy, retain);
      } catch (error) {
        this.logger.error(`[SessionManager] Error during listener cleanup for session ${session.id}:`, error);
      }
    };
    if (!this.endingViews.has(proxy)) {
      clearPauseIntent(session);
      cleanup(true);
    }
    try {
      if (!isChildProxyView(proxy)) {
        await proxy.stop();
        return;
      }
      const reap = natural && borrowsProgram(session);
      const result = await (reap ? proxy.stop({ reap: true, terminateDebuggee: false })
        : releaseChild ? proxy.stop({ terminateDebuggee: false }) : proxy.stop());
      if (reap && !result?.closed && proxy.isRunning()) session.deferredWorkerStop = proxy;
      if (!natural && !result?.disconnect && !session.ending?.first && !session.ending?.acts.length) {
        session.ending?.recordAct({ kind: releaseChild ? 'detach' : 'terminate-disconnect', connection: 'child',
          outcome: 'unknown', ...(result?.closed === false && { written: false }) });
      }
    } catch (error) {
      if (session.parentSessionId && !natural) {
        (session.ending ??= new EndingEvidence()).recordAct({ kind: releaseChild ? 'detach' : 'terminate-disconnect',
          connection: 'child', outcome: 'unknown', message: error instanceof Error ? error.message : String(error) });
      }
      throw error;
    } finally {
      cleanup(false);
    }
  }

  protected cleanupProxyEventHandlers(session: ManagedSession, proxyManager: IProxyManager, retain = false): void {
    if (retain) this.endingViews.add(proxyManager);
    else this.endingViews.delete(proxyManager);
    const handlers = this.sessionEventHandlers.get(proxyManager);
    if (!handlers) {
      this.logger.debug(`[SessionManager] No handlers found for session ${session.id}`);
      return;
    }
    
    let removedCount = 0;
    let failedCount = 0;
    
    handlers.forEach((handler, eventName) => {
      if (retain && ['exited', 'terminated', 'error', 'exit', 'output'].includes(eventName)) return;
      handlers.delete(eventName);
      try {
        this.logger.debug(`[SessionManager] Removing ${eventName} listener for session ${session.id}`);
        proxyManager.removeListener(eventName, handler);
        removedCount++;
      } catch (error) {
        this.logger.error(`[SessionManager] Failed to remove ${eventName} listener for session ${session.id}:`, error);
        failedCount++;
        // Continue cleanup despite errors
      }
    });
    
    this.logger.info(`[SessionManager] Cleanup complete for session ${session.id}: ${removedCount} removed, ${failedCount} failed`);
    if (!retain) {
      this.sessionEventHandlers.delete(proxyManager);
      proxyManager.receiveEnding = undefined;
    }
  }

  /**
   * @internal - This is for testing only, do not use in production
   */
  public _testOnly_cleanupProxyEventHandlers(session: ManagedSession, proxyManager: IProxyManager): void {
    return this.cleanupProxyEventHandlers(session, proxyManager);
  }

  /**
   * Handle auto-continue when stopOnEntry is false.
   * Must be overridden in subclasses that have access to the continue method.
   */
  protected abstract handleAutoContinue(sessionId: string): Promise<void>;
}

