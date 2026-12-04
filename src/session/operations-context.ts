import type { StopPin } from './stop-record.js';
import type { Deadline } from '@debugmcp/shared';
import type { ResolveFrameAnchorOptions } from './inspection/frame-anchor-resolver.js';
/**
 * The seam between `SessionManagerOperations` and the collaborators the debug
 * operations are split across.
 *
 * Every member is **late bound** over the facade: methods are arrows that call
 * `this.<method>(...)` when invoked, data members are getters that re-read the
 * facade field. That is deliberate and load-bearing, not a style choice — tests
 * reassign `selectPolicy` / `stopProxyPreservingSession` / `closeSession` on a
 * live SessionManager instance and write the tunables (`attachVerifyTimeoutMs`
 * and friends) as plain fields. A context built from bound references captured
 * at construction time would silently ignore all of it.
 *
 * The per-slice `Pick<>` aliases below are the actual constructor parameter
 * types: a collaborator declares the narrowest slice it uses, so what each one
 * touches is readable from its signature and widening it is a visible edit.
 */
import type {
  AdapterPolicy,
  DapClientBehavior,
  DebugLanguage,
  IAdapterRegistry,
  IFileSystem,
  ILogger,
  LogMessageChecker,
  SessionState,
  StackFrame
} from '@debugmcp/shared';
import type { ManagedSession } from './session-store.js';
import type { LogMessageCheckers } from './log-message-checkers.js';
import type { StackTraceResult } from './inspection/frame-anchor-resolver.js';
import type { LocalVariablesResult } from './session-manager-data.js';
import type { CloseSessionOutcome, CustomLaunchRequestArguments } from './session-manager-core.js';
import type { TargetRelease } from './attach/target-release.js';
import type { VariableAccessMode } from '../utils/variable-access.js';
import type { IProxyManager } from '../proxy/proxy-manager.js';
import type { IProxyManagerFactory } from '../factories/proxy-manager-factory.js';
import type { ValidationResultCache } from '../utils/language-availability.js';
import type { StateShadowPort } from './machine/shadow.js';
import type { StateWrite, TestSetupWrite } from './machine/transition-table.js';

/**
 * The timing windows debug operations wait on. Held on the facade as protected
 * fields (tests shrink them by assignment), read through here so a collaborator
 * always sees the current value rather than a construction-time snapshot.
 */
export interface OperationsTunables {
  readonly attachVerifyTimeoutMs: number;
  readonly attachVerifyIntervalMs: number;
  readonly attachPauseStopTimeoutMs: number;
  readonly stepGraceMs: number;
  readonly pauseGraceMs: number;
  readonly launchReadyCeilingMs: number;
  readonly launchHoldMs: number;
  readonly waitForStopDefaultMs: number;
  /**
   * Bound on the stop snapshot's locals read (issue #982) — a window on the
   * answer, not a deadline on the debuggee: on expiry the answer ships
   * without `locals` and the snapshot note says what expired.
   */
  readonly snapshotLocalsTimeoutMs: number;
}

/**
 * Everything the operation collaborators are allowed to reach for. Anything not
 * listed here stays private to the facade.
 */
export interface OperationsContext {
  readonly logger: ILogger;
  readonly fileSystem: IFileSystem;
  readonly adapterRegistry: IAdapterRegistry;
  readonly proxyManagerFactory: IProxyManagerFactory;
  readonly launchValidationCache: ValidationResultCache;
  readonly logDirBase: string;
  readonly defaultDapLaunchArgs: Partial<CustomLaunchRequestArguments>;
  readonly tunables: OperationsTunables;

  /** `_getSessionById` — throws SessionNotFoundError for an unknown id. */
  getSession(sessionId: string): ManagedSession;
  /** `sessionStore.update` — patch stored session fields. */
  updateSession(sessionId: string, updates: Partial<ManagedSession>): void;
  /**
   * `_updateSessionState` — legacy state plus the derived dual-state overlay.
   * `write` names the call's site and the event of its transition, which the
   * transition table's shadow check records (src/session/machine).
   */
  updateState(session: ManagedSession, newState: SessionState, write: StateWrite | TestSetupWrite): void;
  /**
   * The transition table's shadow (src/session/machine/shadow.ts), for the
   * places that write no state but have a row in the table, the resume
   * tokens a refusal's guard is judged from, and the lifecycle assertions.
   * It observes only.
   */
  readonly stateShadow: StateShadowPort;
  /**
   * Be told whenever the session's state changes — every `_updateSessionState`
   * transition, and the session's removal. The listener gets no arguments and
   * runs inside the transition: read the state when the call stack has unwound
   * (see `waitForSessionState`), not from within it. Returns the unsubscribe.
   */
  onStateChange(sessionId: string, listener: () => void): () => void;
  /**
   * The session tree (issue #1081): be told whenever the session or any of
   * its descendants changes state, is adopted (its first transition) or is
   * removed. Same contract as `onStateChange`: no arguments, runs inside the
   * transition, read when the stack has unwound (see `waitForSubtreeSettle`).
   */
  onSubtreeChange(sessionId: string, listener: () => void): () => void;
  /**
   * Every descendant of a session, depth first in adoption order (a child,
   * then its own descendants, then the next child): the order the tree-aware
   * wait selects in and the `children` answers list in.
   */
  descendantsOf(sessionId: string): ManagedSession[];

  /**
   * The data layer's policy lookup: total, and overridable by tests.
   * NOT interchangeable with `selectStorePolicy`.
   */
  selectPolicy(language: string | DebugLanguage): AdapterPolicy;
  /**
   * The session store's policy lookup (`sessionStore.selectPolicy`). Both
   * lookups resolve through `getPolicyForLanguage`, which falls back to the
   * default policy rather than throwing — the distinction is the SEAM, not the
   * result: tests override `selectPolicy` on the facade instance and may hand
   * the store a double without `selectPolicy` at all, so every moved call keeps
   * the source it always had (the launch-time function-breakpoint warning reads
   * the store's, behind a try/catch).
   */
  selectStorePolicy(language: DebugLanguage): AdapterPolicy;
  /**
   * The DAP client behaviour of the connection `session` talks through
   * (issue #1211): its policy's for a root, the child-safe derivative's for
   * an adopted child (`connectionBehaviorOf`). Resolved through the data
   * layer's lookup, like `selectPolicy`.
   */
  clientBehaviorOf(session: Pick<ManagedSession, 'language' | 'parentSessionId'>): Partial<DapClientBehavior>;

  findFreePort(): Promise<number>;
  setupProxyEventHandlers(
    session: ManagedSession,
    proxyManager: IProxyManager,
    effectiveLaunchArgs: Partial<CustomLaunchRequestArguments>
  ): void;
  /**
   * The inverse of `setupProxyEventHandlers`. Detach removes the listeners
   * before it stops the worker — closeSession's ordering — so the proxy's own
   * exit cannot be read by the session's handlers as the debuggee finishing
   * (issue #711).
   */
  cleanupProxyEventHandlers(session: ManagedSession, proxyManager: IProxyManager): void;
  /** Resolves with how many descendants the teardown closed (issue #1081). */
  stopProxyPreservingSession(session: ManagedSession): Promise<number>;
  closeSession(sessionId: string): Promise<boolean>;
  /** `closeSession` with its outcome (issue #1081): the rows removed, and what the close did to the processes. */
  closeSessionReporting(
    sessionId: string,
    options?: { terminateDebuggee?: boolean; releaseBeforeStop?: boolean; releaseSent?: TargetRelease }
  ): Promise<CloseSessionOutcome>;
  /** Block new child adoptions during a complete teardown; returns the release function. */
  beginSubtreeClose(sessionId: string): () => void;
  /** Wait for any in-flight CHILD_RELEASE_COMMAND round-trips on this session's run (issue #1221). */
  settleInFlightChildReleases(
    sessionId: string,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<void>;
  /** The detach cascade (issue #1081): release every descendant, deepest first; resolves with how many. */
  releaseDescendants(session: ManagedSession): Promise<number>;
  getStackTrace(
    sessionId: string,
    threadId?: number,
    includeInternals?: boolean
  ): Promise<StackFrame[]>;
  /** The data layer's `getStackTraceDetailed`: frames plus the filtering metadata. */
  getStackTraceDetailed(
    sessionId: string,
    threadId?: number,
    includeInternals?: boolean,
    opts?: ResolveFrameAnchorOptions
  ): Promise<StackTraceResult>;
  /**
   * The locals pipeline behind an already-resolved stack (issue #982): the
   * stop snapshot reads locals from the landing's own resolver result.
   */
  extractLocalsFromResolved(
    sessionId: string,
    stackResult: StackTraceResult,
    opts?: { includeSpecial?: boolean; names?: string[]; maxFrames?: number; deadline?: Deadline; pin?: StopPin }
  ): Promise<LocalVariablesResult>;
  redactionEnabled(): boolean;
  /** Stop-snapshot switch (issue #982): DEBUG_MCP_NO_SNAPSHOT opts out. */
  snapshotEnabled(): boolean;
  /** Least-privilege mode (issue #237): 'explicit' withholds snapshot locals. */
  variableAccessMode(): VariableAccessMode;
  /** The processes that check logpoint messages on a run's own runtime (issues #1334, #1349). */
  readonly logMessageCheckers: LogMessageCheckers;
  /**
   * The checker a logpoint of `session` is checked through now — its root's
   * run, with the child's report when `session` is an adopted child — and a
   * test that the run is still the one the check was asked in. Undefined
   * before any run, between runs and once the run ended: the next launch
   * checks the message.
   */
  logpointChecker(session: ManagedSession): { checker: LogMessageChecker; isCurrent: () => boolean } | undefined;
}

/**
 * The proxy launch: adapter creation, the configuration transform, executable
 * resolution and the ProxyManager start — launch and attach both go through it.
 */
export type ProxyLaunchContext = Pick<
  OperationsContext,
  | 'logger'
  | 'fileSystem'
  | 'adapterRegistry'
  | 'proxyManagerFactory'
  | 'logDirBase'
  | 'defaultDapLaunchArgs'
  | 'updateSession'
  | 'selectPolicy'
  | 'findFreePort'
  | 'setupProxyEventHandlers'
  | 'redactionEnabled'
  | 'logMessageCheckers'
>;

/**
 * Launch-mode sessions: the toolchain gate, state and store updates (and the
 * state subscription the readiness waits read), the proxy-failure record
 * (hence the filesystem), the session-preserving teardown of a previous
 * proxy, and the detailed stack behind the landing a launch that stopped
 * reports (issue #951). A dry run (issue #812) reads only the gate and the
 * policy: it is answered from the launch preparation and changes nothing.
 */
export type LaunchContext = Pick<
  OperationsContext,
  | 'logger'
  | 'fileSystem'
  | 'adapterRegistry'
  | 'launchValidationCache'
  | 'tunables'
  | 'getSession'
  | 'updateSession'
  | 'updateState'
  | 'stateShadow'
  | 'onStateChange'
  | 'onSubtreeChange'
  | 'selectPolicy'
  | 'getStackTraceDetailed'
  | 'stopProxyPreservingSession'
  | 'descendantsOf'
  | 'settleInFlightChildReleases'
  | 'extractLocalsFromResolved'
  | 'redactionEnabled'
  | 'snapshotEnabled'
  | 'variableAccessMode'
>;

/**
 * Attach-mode sessions: the attach gate (registry metadata), state and store
 * updates, the verification tunables, the proxy-failure record (hence the
 * filesystem), and all three teardowns — session-preserving on failure,
 * closeSession on detach-with-terminate, and listener cleanup before the
 * worker stop on a plain detach.
 */
export type AttachContext = Pick<
  OperationsContext,
  | 'logger'
  | 'fileSystem'
  | 'adapterRegistry'
  | 'getSession'
  | 'updateSession'
  | 'updateState'
  | 'stateShadow'
  | 'selectPolicy'
  | 'getStackTraceDetailed'
  | 'stopProxyPreservingSession'
  | 'cleanupProxyEventHandlers'
  | 'closeSession'
  | 'closeSessionReporting'
  | 'releaseDescendants'
  | 'beginSubtreeClose'
  | 'tunables'
  | 'extractLocalsFromResolved'
  | 'redactionEnabled'
  | 'snapshotEnabled'
  | 'variableAccessMode'
>;

/** Breakpoint tooling: the store, the wire, both policy sources, and the run's logpoint checker. */
export type BreakpointContext = Pick<
  OperationsContext,
  'logger' | 'getSession' | 'selectPolicy' | 'selectStorePolicy' | 'clientBehaviorOf' | 'onStateChange' | 'logpointChecker'
>;

/**
 * Stepping / continue / pause / threads / waiting for a stop. The policy and
 * the detailed stack serve the pending-stop explanation (issue #678): the raw
 * origin frame of a step, and the adapter's account of why it may never land.
 * The state subscription serves wait_for_stop (issue #849); the subtree
 * subscription and the descendant read serve its tree-aware form (issue #1081).
 */
export type ExecutionContext = Pick<
  OperationsContext,
  | 'logger'
  | 'getSession'
  | 'updateState'
  | 'stateShadow'
  | 'onStateChange'
  | 'onSubtreeChange'
  | 'descendantsOf'
  | 'settleInFlightChildReleases'
  | 'getStackTraceDetailed'
  | 'selectPolicy'
  | 'tunables'
  | 'defaultDapLaunchArgs'
  | 'extractLocalsFromResolved'
  | 'redactionEnabled'
  | 'snapshotEnabled'
  | 'variableAccessMode'
>;

/** Expression evaluation, including the redaction hook. */
export type EvaluateContext = Pick<
  OperationsContext,
  'logger' | 'getSession' | 'selectPolicy' | 'redactionEnabled'
>;

/** The read-only DAP mirror endpoint, whose record lives on the session. */
export type MirrorContext = Pick<
  OperationsContext,
  'logger' | 'getSession' | 'updateSession'
>;
