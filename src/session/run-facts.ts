/**
 * The facts of a run: how the program of a session tree was started
 * (issue #1214).
 *
 * A launch or an attach is called on one session, the root: launch or
 * attach, where an attach's target lives, what the adapter's transform handed
 * the engine, what the caller asked for. A child the adapter reports is
 * adopted as a session of its own (docs/architecture/session-tree.md) and is
 * never launched. Those are not facts about one process. They are facts
 * about the run, the same for every session of the tree, and they live in
 * one record the tree shares (`Run`, `session.run`). When they were fields of
 * the session, written on the root and empty on a child, a reader that asked
 * the session it was handed got "nothing was launched" for a child: a worker
 * of a test runner got a stale-build note that way, a child of a remote
 * attach was read as local, and a child's proxy-log resource named a file
 * nobody writes.
 *
 * This is the server layer's view of that record, with the two things that
 * belong to the root's row and not to the record: the root's id and the run
 * directory the tree's one worker logs into.
 */
import { SessionState, type AttachLocality, type DebugLanguage } from '@debugmcp/shared';
import { proxyLogPathFor } from '../proxy/session-log-layout.js';
import type { ManagedSession, Run } from './session-store.js';

export const NO_PROGRAM_TARGET_CONNECTED_MESSAGE =
  'No program target ever connected to the debug adapter, so no breakpoint, entry stop or logpoint could take effect in this run.';

export const NO_PROGRAM_TARGET_CONNECTED_YET_MESSAGE =
  'No program target has connected to the debug adapter yet, so breakpoints, the entry stop and logpoints cannot take effect until one does.';

export const NO_PROGRAM_TARGET_ENDED_SET_BREAKPOINT_WARNING =
  `The session's last run has ended. ${NO_PROGRAM_TARGET_CONNECTED_MESSAGE} Breakpoint stored for the next launch.`;

/** Clear per-run program-target tracking at each launch/attach start (issues #1464, #1585). */
export function resetProgramTargetTracking(
  run: Pick<Run, 'expectsProgramTarget' | 'programTargetConnected' | 'launchReadinessCeilingReached'>
): void {
  run.expectsProgramTarget = undefined;
  run.programTargetConnected = undefined;
  run.launchReadinessCeilingReached = undefined;
}

/** Single exclusion predicate for program-target tracking: excludes attaches (incl. attach-shaped launches) and noDebug. */
export function tracksProgramTarget(
  run: Pick<Run, 'attachMode' | 'programOwnership' | 'launchDebuggerOff' | 'expectsProgramTarget'>
): boolean {
  const borrowed = run.programOwnership !== undefined
    ? run.programOwnership === 'borrowed'
    : run.attachMode === true;
  return run.expectsProgramTarget === true && !borrowed && run.launchDebuggerOff !== true;
}

/**
 * Whether the run's target is not verified local (issues #899, #1654): a call
 * that may change the target holds the session's claim (an attach, or an
 * attach-shaped start or restart, still resolving where its target lives), or
 * an attach whose locality is neither a PID nor loopback, or a start that
 * recorded a locality that is not (a direct start_debugging attach whose
 * target a command list chose). A file on this host is then not read as the
 * target's source. Any launch, and a direct attach that recorded nothing, is
 * local.
 */
export function targetNotVerifiedLocal(
  attached: boolean,
  locality: AttachLocality | undefined,
  targetChangeInFlight = false
): boolean {
  if (targetChangeInFlight) return true;
  const recorded = attached || locality !== undefined;
  return recorded && locality !== 'pid' && locality !== 'loopback';
}

/** What the view reads off a session's row. */
export type RunFactsSource = Pick<ManagedSession, 'id' | 'parentSessionId' | 'logDir' | 'run'>;

export interface RunFacts {
  /** The tree's root: the session the launch or attach was called on. */
  rootSessionId: string;
  /** True when the root attached to a program it did not start. */
  attached: boolean;
  /** The run's recorded reason child debugging was off, not inferred from language. */
  childDebuggingOptedOut?: Run['childDebuggingOptedOut'];
  breakpointStopOccurred?: boolean;
  /**
   * Whether a separate program target connected to the debug adapter during
   * this run (issue #1464). Present only for launches whose adapter adopts a
   * separate program target (as reported by the proxy worker when the adapter
   * connects) and omitted for attaches, `noDebug` launches, and all other
   * adapters: `true` once connected, `false` while none has connected.
   */
  programTargetConnected?: boolean;
  /**
   * True once this run's launch readiness wait hit its ceiling without leaving
   * `INITIALIZING` (issue #1585).
   */
  launchReadinessCeilingReached?: boolean;
  /**
   * Where an attach's target lives; undefined for a launch, and for a direct
   * start_debugging attach unless a command list chose its target ('unknown',
   * issue #1654).
   */
  targetLocality: Run['attachLocality'];
  /**
   * Set while a call that may change the target holds the session's claim
   * (issue #1654). Only the server's reader (`runFactsFor`) can ask the guard;
   * `runFactsOf` never sets it.
   */
  targetChangeInFlight?: true;
  /**
   * What the launch ran, after the adapter's transform. Undefined before a
   * launch, and for an attach: it debugs some other process, whatever the
   * session launched before.
   */
  launch: Run['transformedLaunch'];
  /**
   * The caller's launch request, the one a restart replays; undefined before a
   * launch, and for an attach.
   */
  request: Run['lastLaunch'];
  /**
   * The worker's log of this run: one per tree, named after the root.
   * Undefined before a run directory exists, and when the tree's root can
   * no longer be reached from this session.
   */
  proxyLogPath: string | undefined;
}

type TreeNode = Pick<ManagedSession, 'id' | 'parentSessionId'>;

/**
 * The launch or attach root of a session's tree: the top of its
 * `parentSessionId` chain, or the highest ancestor that still has a row. A
 * lookup that throws for an id reads as "no row".
 */
export function rootOfTree<T extends TreeNode>(session: T, get: (sessionId: string) => T | undefined): T {
  let current = session;
  const seen = new Set<string>([current.id]);
  while (current.parentSessionId) {
    let parent: T | undefined;
    try {
      parent = get(current.parentSessionId);
    } catch {
      parent = undefined;
    }
    if (!parent || seen.has(parent.id)) {
      break;
    }
    seen.add(parent.id);
    current = parent;
  }
  return current;
}

/**
 * Detect whether child-process adoption was turned off on an adapter that
 * otherwise supports it (issue #1150): either explicitly by the caller
 * (`subProcess: false` on Python launch, `autoAttachChildProcesses: false` on
 * JavaScript launch/attach) or by the JavaScript adapter's own default-off on
 * an attach (`'adapter-default'`). Python attach is excluded because
 * debugpy's subprocess tracing on attach is governed by how the target process
 * invoked `debugpy.listen`, not reliably by the attach request alone.
 */
export function detectChildDebuggingOptOut(
  language: `${DebugLanguage}`,
  isAttach: boolean,
  transformedConfig: Readonly<Record<string, unknown>> | undefined,
  callerConfig?: Readonly<Record<string, unknown>>
): Run['childDebuggingOptedOut'] {
  // eslint-disable-next-line structure/language-branch -- debugpy's opt-out key is subProcess; an opt-out key on the policy's childAdoption contract would remove it
  if (language === 'python' && !isAttach) {
    if (callerConfig?.subProcess === false || transformedConfig?.subProcess === false) {
      return 'subProcess: false';
    }
  }
  // eslint-disable-next-line structure/language-branch -- js-debug's opt-out key is autoAttachChildProcesses, off by default on attach; the same childAdoption opt-out key would remove it
  if (language === 'javascript') {
    if (callerConfig?.autoAttachChildProcesses === false) {
      return 'autoAttachChildProcesses: false';
    }
    if (transformedConfig?.autoAttachChildProcesses === false) {
      return isAttach ? 'adapter-default' : 'autoAttachChildProcesses: false';
    }
  }
  return undefined;
}

/** The facts of the run `session` belongs to, read off its tree's root. */
export function runFactsOf(session: RunFactsSource, get: (sessionId: string) => RunFactsSource | undefined): RunFacts {
  const root = rootOfTree(session, get);
  // The walk can end below the root: a parent's row is gone, or the chain
  // loops. What it ended on is then some child, and a log named after a
  // child is a file no worker writes (issue #1222): no path is better
  // than that one.
  const reachedRoot = root.parentSessionId === undefined;
  // The record is the tree's: the session's own reference is the root's
  // (adoption shares it), so the facts need no walk. Only the root's id
  // and its run directory still come from the root's row.
  const run = session.run ?? {};
  const attached = run.attachMode === true;
  const programTargetConnected = tracksProgramTarget(run) ? run.programTargetConnected === true : undefined;
  return {
    rootSessionId: root.id,
    attached,
    ...(run.childDebuggingOptedOut ? { childDebuggingOptedOut: run.childDebuggingOptedOut } : {}),
    ...(run.breakpointStopOccurred ? { breakpointStopOccurred: true } : {}),
    ...(programTargetConnected !== undefined ? { programTargetConnected } : {}),
    ...(run.launchReadinessCeilingReached ? { launchReadinessCeilingReached: true } : {}),
    targetLocality: run.attachLocality,
    launch: attached ? undefined : run.transformedLaunch,
    request: attached ? undefined : run.lastLaunch,
    proxyLogPath: reachedRoot && root.logDir ? proxyLogPathFor(root.logDir, root.id) : undefined
  };
}

/**
 * True when a session ended (`STOPPED`) after a launch that expected a
 * separate program target to connect and none ever did (issue #1464).
 * Excludes `ERROR`, `CREATED`, live states, attaches, `noDebug` launches,
 * and adapters that do not adopt a separate program target.
 */
export function endedWithoutProgramTarget(
  state: SessionState | undefined,
  run: Pick<RunFacts, 'programTargetConnected'> | undefined
): boolean {
  return state === SessionState.STOPPED && run?.programTargetConnected === false;
}

/**
 * True when a launch that expected a separate program target has passed its
 * readiness ceiling while still live (`INITIALIZING` or `RUNNING`) and no
 * program target has connected yet (issue #1585). Reads the live
 * `programTargetConnected` fact (never latched), so it turns false immediately
 * once a target connects. Excludes terminal states, `CREATED`, `PAUSED`,
 * attaches, `noDebug` launches, and adapters that do not adopt a separate
 * program target.
 */
export function awaitingProgramTargetAfterCeiling(
  state: SessionState | undefined,
  run: Pick<RunFacts, 'programTargetConnected' | 'launchReadinessCeilingReached'> | undefined
): boolean {
  return (
    (state === SessionState.INITIALIZING || state === SessionState.RUNNING) &&
    run?.launchReadinessCeilingReached === true &&
    run.programTargetConnected === false
  );
}
