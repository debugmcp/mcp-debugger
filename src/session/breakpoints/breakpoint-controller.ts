/**
 * Breakpoint tooling: the store-of-record for a session's breakpoints, and the
 * DAP re-sends that push it at a live debuggee.
 *
 * The invariant the whole slice is built around: the session store is the
 * source of truth and every mutation lands there first. DAP setBreakpoints is
 * replace-all per file (and setFunctionBreakpoints replace-all per session), so
 * a change is expressed by re-sending the surviving set; and a failed re-send
 * is reported as a `warning`, never thrown, because the stored set is still
 * correct and gets re-applied on the next launch.
 *
 * Set, remove and clear all work in every lifecycle state short of
 * close_debug_session: before the first launch and after the program has
 * exited the mutation is stored and waits for the next launch;
 * only a RUNNING or PAUSED session with a live proxy triggers a re-send
 * (issues #793, #806).
 */
import { DuplicateBreakpointOnLineError, getErrorMessage } from '../../errors/debug-errors.js';
import { dapSourcePath, toDapSource } from '../../utils/dap-source.js';
import { v4 as uuidv4 } from 'uuid';
import {
  askedLineOf,
  Breakpoint,
  breakpointFileKeyOf,
  FunctionBreakpoint,
  groupBreakpointsByFile,
  partitionUniqueLineBatch,
  sameBreakpointFile,
  SessionState,
  toFunctionBreakpoint,
  toWireSourceBreakpoint,
  type AdapterPolicy,
  type DebugLanguage,
  type UnboundBreakpointContext,
  uncheckedNoteField,
  uncheckedNoteOf,
  ENGINE_GUARD_UNCHECKED_ENTRIES_FIELD
} from '@debugmcp/shared';
import { DebugProtocol } from '@vscode/debugprotocol';
import { consumeChildMirrorUnanswered, consumeChildSourced } from '../../utils/child-origin-events.js';
import { DapResponseError } from '../../proxy/dap-response-error.js';
import { ErrorMessages } from '../../utils/error-messages.js';
import type { ManagedSession } from '../session-store.js';
import type { BreakpointContext } from '../operations-context.js';
import { runFactsOf } from '../run-facts.js';
import { getCurrentPauseIntent } from '../execution/pause-intent.js';
import { buildFunctionBreakpointLaunchWarning, fileLabel } from './launch-warnings.js';
import { applyLogMessageVerdict, RUN_CHANGED_VERDICT, verdictFor } from './logpoint-checks.js';
import {
  adapterWordsOf,
  applyBoundLocation,
  keepHitProven,
  normalizeBreakpointAnswer,
  keepPendingAnswer,
  mirrorsBreakpointsToChild,
  recordTreeVerifiedBreakpoint,
  setAdapterMessage,
  setCuratedMessage,
  stampRefusalMessage
} from './hit-verification.js';

/**
 * Labels for a set of files in one sentence: the basename, unless two files
 * share it — then those keep their full path so the reader can tell them
 * apart.
 */
function fileLabels(files: string[]): string[] {
  const labels = files.map(fileLabel);
  return files.map((file, i) => (labels.indexOf(labels[i]) === labels.lastIndexOf(labels[i]) ? labels[i] : file));
}

/** How a DAP re-send failed (issue #754). */
export interface BreakpointSyncFailure {
  /** The error text: the adapter's own answer, or the transport's. */
  message: string;
  /**
   * The adapter itself declined the request (a DapResponseError): its words
   * were stamped onto the unverified records the re-send covered. A transport
   * failure, a timeout or a shutdown is not the adapter's answer and leaves
   * every record as it was.
   */
  refused: boolean;
}

/** Outcome of a DAP re-send: whether it reached the adapter, and why not. */
export interface BreakpointSyncOutcome {
  synced: boolean;
  /** Records the engine located but could not resolve to a process address. */
  located?: Set<string>;
  warning?: string;
  failure?: BreakpointSyncFailure;
  /**
   * The request was not sent: a pause is armed on the session and the
   * policy's breakpoint work can run code in the target (issue #1146). It
   * goes out when the session next stops.
   */
  held?: true;
  /**
   * The adapter answered, but the session that owns the runtime did not, so
   * the records carry no verdict from the target yet (issue #1146).
   */
  unanswered?: true;
}

/** What a flush of held requests sent, by file and for the function set (issue #1146). */
interface HeldFlush {
  files: Map<string, BreakpointSyncOutcome>;
  functions?: BreakpointSyncOutcome;
}

/** What `resyncAll` hands back for the launch/attach result (issue #754). */
export interface ResyncOutcome {
  /** One sentence per distinct failure, in send order. */
  warnings: string[];
  /**
   * The function-breakpoint re-send failed — refused or never answered: the
   * unbound-at-launch symptom warning is withheld, the cause being reported
   * (the #710 rule: a known cause displaces the symptom).
   */
  functionBreakpointsFailed: boolean;
  /**
   * Some file's re-send was not answered by the session that owns the
   * runtime (issue #1146): the adapter may still be working in the target.
   */
  unanswered?: true;
}

/**
 * The name a function-breakpoint request actually addresses, plus everything
 * the adapter policy had to say about the name the caller supplied.
 *
 * `effectiveName` is what the store is keyed on and what the response
 * discloses; `normalized` is set only when a policy-certain rewrite changed
 * the name (issue #467), and `hint` only when there was no rewrite and the
 * policy still has an advisory about the name (issues #303/#308).
 */
export interface FunctionBreakpointNameResolution {
  requestedName: string;
  effectiveName: string;
  normalized?: { name: string; note: string };
  hint?: string;
}

/**
 * Outcome of a by-name function-breakpoint removal, in the same vocabulary as
 * the name resolution it is built from: `functionName` is the effective name,
 * `requestedName` is what the caller asked for, and `normalized` is set only
 * when a policy-certain rewrite changed the name — which is the condition the
 * response discloses `requestedName` on (issue #550).
 *
 * `warning` is the one advisory channel: the live-sync failure on the success
 * path, and on the not-found path the policy advisory that explains why
 * nothing matched (issues #303/#308).
 */
export interface FunctionBreakpointRemoval {
  removed: FunctionBreakpoint[];
  functionName: string;
  requestedName: string;
  normalized?: { name: string; note: string };
  warning?: string;
}

export class BreakpointController {
  private deleteLineBreakpoint(session: ManagedSession, bp: Breakpoint): void {
    if (bp.logMessage !== undefined) session.outputBuffer?.rememberRemovedLogpoint(bp.id);
    session.breakpoints.delete(bp.id);
  }

  /**
   * Check whether adding `candidate` would violate `oneSourceBreakpointPerLine`
   * using the shared batch-uniqueness function (`partitionUniqueLineBatch`).
   * Throws `DuplicateBreakpointOnLineError` naming the existing occupant.
   */
  private assertLineAvailable(
    session: ManagedSession,
    policy: AdapterPolicy | undefined,
    candidate: { file: string; line: number; sourceLine: number }
  ): void {
    if (policy?.oneSourceBreakpointPerLine !== true) {
      return;
    }
    const sameFile = Array.from(session.breakpoints.values()).filter(
      (existingBp) => existingBp.file === candidate.file
    );
    const { heldBack } = partitionUniqueLineBatch<Pick<Breakpoint, 'file' | 'line' | 'sourceLine' | 'requestedLine'> & { id?: string }>(
      [...sameFile, candidate],
      policy
    );
    const conflict = heldBack.find((c) => c.entry === candidate);
    if (conflict !== undefined && conflict.existing.id !== undefined) {
      const existingId = conflict.existing.id;
      throw new DuplicateBreakpointOnLineError(
        session.id,
        existingId,
        candidate.file,
        candidate.sourceLine,
        ErrorMessages.duplicateBreakpointOnLine(
          candidate.file,
          candidate.sourceLine,
          existingId,
          conflict.existing.line
        )
      );
    }
  }

  /**
   * What is waiting for an armed pause to land, per session (issue #1146):
   * the files whose sets changed, whether the function set did, and the
   * state subscription that releases them.
   */
  private readonly held = new Map<string, { files: Map<string, string>; functions: boolean; unsubscribe: () => void }>();
  /**
   * The tail of each session's queue of held work (issue #1146). A session
   * has one only while requests are held or on their way out: the send of
   * what was held takes a turn here, and so does every breakpoint request
   * that arrives meanwhile, so nothing overtakes the held requests or runs
   * inside their send. With nothing held there is no queue: a request goes
   * to the adapter at once, beside any other already in flight, as it always
   * did.
   */
  private readonly turns = new Map<string, Promise<void>>();

  constructor(private readonly ctx: BreakpointContext) {}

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
    const session = this.ctx.getSession(sessionId);

    // Engines whose source-breakpoint table keeps one slot per file and line
    // (issue #1593): fast-fail before async logpoint validation, then re-check
    // synchronously immediately before insertion so concurrent calls cannot
    // race past the guard.
    const policy = this.wirePolicy(session);
    const candidate = { file: bp.file, line: bp.line, sourceLine: bp.line };
    this.assertLineAvailable(session, policy, candidate);

    const bpId = uuidv4();

    this.ctx.logger.info(
      `[SessionManager setBreakpoint] Using validated file path "${bp.file}" for session ${sessionId}`
    );

    const newBreakpoint: Breakpoint = {
      id: bpId,
      file: bp.file,
      line: bp.line,
      sourceLine: bp.line,
      condition: bp.condition,
      suspendPolicy: bp.suspendPolicy,
      logMessage: bp.logMessage,
      verified: false
    };
    if (bp.requestedLine !== undefined) {
      newBreakpoint.requestedLine = bp.requestedLine;
    }
    if (bp.anchor !== undefined) {
      newBreakpoint.anchor = bp.anchor;
    }

    // A logpoint set while a run is under way is checked by that run's
    // checker before it is stored and sent (issue #1334); one set before the
    // session's first run, or after its run is over, is checked by the next
    // launch. A verdict from a run that ended while it was asked is not kept:
    // the record says it was not checked, and why, rather than nothing.
    if (bp.logMessage !== undefined) {
      const checking = this.ctx.logpointChecker(session);
      if (checking) {
        const verdict = await verdictFor(policy, bp.logMessage, bp.condition, checking.checker);
        applyLogMessageVerdict(
          newBreakpoint,
          checking.isCurrent() || verdict === undefined || verdict.status === 'refused' ? verdict : RUN_CHANGED_VERDICT
        );
      }
    }

    // Atomic check-and-insert: no await between this final check and `.set(...)`.
    this.assertLineAvailable(session, policy, candidate);
    session.breakpoints.set(bpId, newBreakpoint);
    this.ctx.logger.info(
      `[SessionManager] Breakpoint ${bpId} queued for ${bp.file}:${bp.line} in session ${sessionId}.`
    );

    const sync = await this.syncBreakpointsForFile(session, bp.file);
    const warning =
      sync.warning ??
      (!newBreakpoint.verified && adapterWordsOf(newBreakpoint) !== undefined
        ? this.unboundBreakpointHint(session, 'unverified', adapterWordsOf(newBreakpoint)!, sync.located?.has(bpId)) || undefined
        : undefined);
    // A refused re-send has marked the new record (messageOrigin 'refusal');
    // the handler reads that to say the adapter's words once.
    return { breakpoint: newBreakpoint, warning };
  }

  /**
   * Re-send the session's full breakpoint set for one file to the adapter
   * (DAP setBreakpoints is replace-all per file) and merge the response back
   * into the stored breakpoints (positional match). No-op unless the proxy is
   * live and the session is RUNNING or PAUSED. Never throws: a DAP failure is
   * logged and reported via `warning` — the store remains the source of truth
   * and the set is re-applied on the next launch.
   */
  syncBreakpointsForFile(
    session: ManagedSession,
    file: string,
    options?: { forceFreshEcho?: boolean }
  ): Promise<BreakpointSyncOutcome> {
    if (!this.queued(session.id)) {
      return this.sendOrHoldFile(session, file, options);
    }
    return this.inTurn(session.id, async () => {
      const flushed = await this.flushHeld(session.id);
      // What the flush sent is this file's current set, this request's
      // change included: its answer is this request's answer, whatever was
      // armed since, and a second send would tell the adapter nothing new.
      return flushed.files.get(this.heldFileKey(session, file)) ?? this.sendOrHoldFile(session, file, options);
    });
  }

  /**
   * Hold the file's set under an armed pause, send it otherwise. Nothing is
   * awaited between reading the armed pause and the send: the request is on
   * its way to the adapter before any other code can arm one.
   */
  private sendOrHoldFile(
    session: ManagedSession,
    file: string,
    options?: { forceFreshEcho?: boolean }
  ): Promise<BreakpointSyncOutcome> {
    if (!this.live(session)) {
      return Promise.resolve({ synced: false });
    }
    if (this.pauseArmed(session)) {
      return Promise.resolve(this.hold(session, { file }));
    }
    return this.sendFile(session, file, options);
  }

  /** Send one file's set now. The caller has read the armed pause in this same stack. */
  private async sendFile(
    session: ManagedSession,
    file: string,
    options?: { forceFreshEcho?: boolean }
  ): Promise<BreakpointSyncOutcome> {
    const sessionId = session.id;
    if (!this.live(session) || !session.proxyManager) {
      return { synced: false };
    }

    // Collect ALL breakpoints for this source file (DAP setBreakpoints is
    // replace-all), by the form the file is sent under (issue #1147) and, when
    // the adapter policy declares engine-level file identity (js-debug on
    // Windows, issue #1619), by that key as well: a file named under two
    // spellings is one set to the adapter, sent under one consistent spelling.
    const policy = this.wirePolicy(session);
    const source = toDapSource(file);
    const targetKey = breakpointFileKeyOf(source.path, policy);
    const allBpsForFile = Array.from(session.breakpoints.values())
      .filter(bp =>
        bp.file === file ||
        dapSourcePath(bp.file) === source.path ||
        (policy?.breakpointFileKey !== undefined &&
          breakpointFileKeyOf(dapSourcePath(bp.file), policy) === targetKey)
      );
    // Representative spelling: first surviving record's wire form. Parent
    // sends, the in-session child mirror and adopted forks may pick different
    // spellings of a folded group; that is safe because every member of a
    // folded group is a case or slash variant of one drive-rooted Windows path
    // (issue #1619).
    const sendSource =
      policy?.breakpointFileKey !== undefined && allBpsForFile.length > 0
        ? toDapSource(allBpsForFile[0].file)
        : source;
    // For child-mirroring adapters (js-debug), setBreakpoints responses
    // come from the parent session, which owns no runtime: its verified
    // flags are pessimistic and its ids belong to a different id space
    // than the child events that carry the real verification. Treat the
    // child as authoritative — never let a parent response downgrade
    // verified state or clobber child adapter ids.
    const childAuthoritative = this.mirrorsToChild(session);
    // The adapter's wire form (js-debug compiles logpoints into conditions,
    // issue #850; one-per-line engines send the durable asked-for line, #1593).
    const { toSend, heldBack } = partitionUniqueLineBatch(allBpsForFile, policy);

    const heldBackWarnings: string[] = [];
    for (const conflict of heldBack) {
      const heldMessage = ErrorMessages.heldBackDuplicateBreakpointOnLine(
        conflict.entry.file,
        conflict.line,
        conflict.existing.id
      );
      conflict.entry.verified = false;
      conflict.entry.verifiedBy = undefined;
      conflict.entry.adapterId = undefined;
      conflict.entry.boundFile = undefined;
      conflict.entry.boundLine = undefined;
      setCuratedMessage(conflict.entry, heldMessage);
      heldBackWarnings.push(heldMessage);
    }

    try {
      this.ctx.logger.info(
        `[SessionManager] Active proxy for session ${sessionId}, sending ${toSend.length} breakpoint(s) for ${file}.`
      );
      const response =
        await session.proxyManager.sendDapRequest<DebugProtocol.SetBreakpointsResponse>(
          'setBreakpoints',
          {
            // The same `source` the launch route sends (issue #1147), under one
            // spelling when the policy folds spellings (issue #1619).
            source: sendSource,
            breakpoints: toSend.map((bp) => toWireSourceBreakpoint(bp, policy)),
            // Reserved key, stripped by the proxy before the adapter sees
            // it: asks a child-mirroring proxy for an authoritative echo
            // even when the set is unchanged (issue #500).
            ...(options?.forceFreshEcho === true ? { __mcpForceFreshEcho: true } : {}),
          }
        );
      const outcome: BreakpointSyncOutcome = { synced: true };
      // Read before the body: for a mirroring policy an unanswered mirror
      // means this is the parent session's body alone (issue #1146).
      const targetUnanswered = consumeChildMirrorUnanswered(response);
      if (
        response &&
        response.body &&
        response.body.breakpoints
      ) {
        const responseBps = response.body.breakpoints;
        // A response the proxy marked child-sourced (issue #500) carries the
        // child session's own answer — the authoritative one — so it stamps
        // fully instead of upgrade-only.
        const childSourced = consumeChildSourced(response);
        // Update sent breakpoints from response (positional match)
        for (let i = 0; i < Math.min(responseBps.length, toSend.length); i++) {
          const bpInfo = normalizeBreakpointAnswer(responseBps[i], () => this.ctx.selectStorePolicy(session.language));
          const record = toSend[i];
          if (bpInfo.locationFound) (outcome.located ??= new Set()).add(record.id);
          // The parent's answer for a mirroring policy is not authoritative;
          // a child-sourced one, or any non-mirroring adapter's, is.
          const authoritative = !childAuthoritative || childSourced;
          const keepChildState = !authoritative && record.verified === true;
          // A stop already proved this breakpoint bound (issue #673): an
          // "unbound" answer for a location the adapter cannot map is not
          // evidence it stopped firing. Keep the id current and nothing else.
          const hitProven = authoritative && keepHitProven(record, bpInfo);
          // A `reason: 'pending'` answer is no verdict either (issue #790):
          // the Dart adapters answer every re-send that way with fresh ids
          // and verify by event afterwards. A verified record keeps its state
          // and takes the new id.
          const absorbed = hitProven || (authoritative && keepPendingAnswer(record, bpInfo));
          if (!authoritative) {
            record.verified = record.verified || bpInfo.verified;
          } else if (!absorbed) {
            record.verified = bpInfo.verified;
            record.verifiedBy = record.verified ? 'adapter' : undefined;
            // The child's ids — provisional included — are the real ids for
            // these records (see handleBreakpoint); so are a non-mirroring
            // adapter's.
            if (typeof bpInfo.id === 'number') {
              record.adapterId = bpInfo.id;
            } else if (!record.verified) {
              record.adapterId = undefined;
            }
            // Where it bound: a different file is reported as
            // boundFile/boundLine, a same-file move lands in `line`.
            applyBoundLocation(record, bpInfo.source?.path, bpInfo.line);
            if (!record.verified) {
              // An unverified record claims no binding location.
              record.boundFile = undefined;
              record.boundLine = undefined;
            }
          }
          if (!keepChildState && !absorbed) {
            // The adapter's own verdict, normalized (issue #471): raw l10n
            // keys like js-debug's "breakpoint.provisionalBreakpoint" must
            // never sit in the store, a provisional note must not survive
            // verification, and it displaces a stamped refusal (#754).
            setAdapterMessage(record, bpInfo.message, record.verified, { unchecked: uncheckedNoteOf(bpInfo) });
          }
          // Enhance "no symbols" message for .NET with PDB format guidance
          // eslint-disable-next-line structure/language-branch -- netcoredbg's "no symbols" gets the Portable PDB hint; dotnet's describeUnboundBreakpoint could carry it
          if (bpInfo.message && session.language === 'dotnet' &&
              bpInfo.message.toLowerCase().includes('no symbols')) {
            record.message += ' (Hint: netcoredbg requires Portable PDB format. Compile with /debug:portable or convert with Pdb2Pdb.)';
          }
          this.ctx.logger.info(
            `[SessionManager] Breakpoint ${record.id} response received. Verified: ${record.verified}${
              bpInfo.message ? `, Message: ${bpInfo.message}` : ''
            }`
          );

          // Log breakpoint verification with structured logging
          if (record.verified) {
            recordTreeVerifiedBreakpoint(session, record);
            this.ctx.logger.info('debug:breakpoint', {
              event: 'verified',
              sessionId: sessionId,
              sessionName: session.name,
              breakpointId: record.id,
              file: record.file,
              line: record.line,
              verified: true,
              timestamp: Date.now(),
            });
          }
        }
      }
      if (heldBackWarnings.length > 0) {
        outcome.warning = heldBackWarnings.join('; ');
      }
      if (targetUnanswered) {
        const unansweredWarning = ErrorMessages.breakpointTargetUnanswered(fileLabel(file));
        return {
          synced: true,
          unanswered: true,
          warning: outcome.warning ? `${unansweredWarning}; ${outcome.warning}` : unansweredWarning
        };
      }
      return outcome;
    } catch (error) {
      this.ctx.logger.error(
        `[SessionManager] Error sending setBreakpoints to proxy for session ${sessionId}:`,
        error
      );
      return this.failedSync(session, error, toSend, childAuthoritative);
    }
  }

  /**
   * Whether breakpoint requests must wait for an armed pause (issue #1146):
   * the session is running, a pause of this proxy generation has been
   * requested and no stop has been observed, and the policy's breakpoint work
   * can run code in the target. Never throws.
   */
  private pauseArmed(session: ManagedSession): boolean {
    if ((session.state !== SessionState.RUNNING && session.state !== SessionState.UNKNOWN) || getCurrentPauseIntent(session) === undefined) {
      return false;
    }
    try {
      return this.ctx.selectPolicy(session.language).holdsBreakpointsWhilePauseArmed === true;
    } catch {
      return false;
    }
  }

  /**
   * Record a request that must wait for an armed pause, and subscribe once to
   * the session's state so it goes out when the pause lands (issue #1146).
   * The store already holds the change; only the wire waits.
   */
  private hold(session: ManagedSession, what: { file?: string; functions?: true }): BreakpointSyncOutcome {
    let entry = this.held.get(session.id);
    if (!entry) {
      const sessionId = session.id;
      // The listener runs inside the transition; read the state once the
      // call stack has unwound (an auto-continued stop enters and leaves
      // PAUSED within one stack).
      const unsubscribe = this.ctx.onStateChange(sessionId, () => {
        queueMicrotask(() => {
          void this.queueFlush(sessionId);
        });
      });
      entry = { files: new Map(), functions: false, unsubscribe };
      this.held.set(sessionId, entry);
    }
    if (what.file !== undefined) {
      const key = this.heldFileKey(session, what.file);
      if (!entry.files.has(key)) {
        entry.files.set(key, what.file);
      }
    }
    if (what.functions) {
      entry.functions = true;
    }
    this.ctx.logger.info(
      `[SessionManager] Breakpoint request held for session ${session.id}: a pause is armed and no stop has been observed (issue #1146).`
    );
    return { synced: false, held: true, warning: ErrorMessages.breakpointHeldForPendingPause };
  }

  /** Whether there is a live debuggee to send to. */
  private live(session: ManagedSession): boolean {
    return (
      session.proxyManager !== undefined &&
      session.proxyManager !== null &&
      session.proxyManager.isRunning() &&
      (session.state === SessionState.UNKNOWN || session.state === SessionState.RUNNING || session.state === SessionState.PAUSED)
    );
  }

  /** Whether the session has held work: requests held, or a turn queued or running. */
  private queued(sessionId: string): boolean {
    return this.held.has(sessionId) || this.turns.has(sessionId);
  }

  /**
   * Run a task in the session's turn: after everything queued before it, and
   * before anything queued after. A task that finds the queue empty starts
   * at once, in the caller's own stack. The queue is gone the moment its last
   * turn ends, before that turn's caller is answered: whatever the caller
   * does next finds a session with no held work.
   */
  private inTurn<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.turns.get(sessionId);
    const run = previous ? previous.then(task) : task();
    const tail = run.then(
      () => undefined,
      () => undefined
    );
    const leave = (): void => {
      if (this.turns.get(sessionId) === tail) {
        this.turns.delete(sessionId);
      }
    };
    // Registered before the caller can await `run`, so it runs first, and
    // on `run` itself, so the caller's answer is not a turn later for it.
    void run.then(leave, leave);
    this.turns.set(sessionId, tail);
    return run;
  }

  /** Queue a send of what is held for the session. */
  private queueFlush(sessionId: string): Promise<void> {
    return this.inTurn(sessionId, async () => {
      await this.flushHeld(sessionId);
    });
  }

  /**
   * What a caller's resume must wait for (issue #1146): the breakpoint
   * requests held for an armed pause go out when the session stops, and a
   * `continue` or a step that follows the stop at once would otherwise run
   * the program past breakpoints that are not set yet. That covers held
   * requests going out ahead of a later request, in that request's turn, and
   * every request queued behind them. Undefined when the session has no held
   * work, which is every case but that one: an ordinary request is already on
   * its way to the adapter when a later resume is sent, as it always was.
   */
  heldInFlight(sessionId: string): Promise<void> | undefined {
    return this.queued(sessionId) ? this.queueFlush(sessionId) : undefined;
  }

  /**
   * Send what is held, when nothing is armed any more; with nothing held it
   * answers at once with nothing sent. The caller holds the
   * session's turn. A pause armed again part-way puts the rest back; a
   * session that ended or was removed drops its entry. Never throws. The
   * answers are handed back so a request for a file just sent need not send
   * it twice.
   */
  private async flushHeld(sessionId: string): Promise<HeldFlush> {
    const flushed: HeldFlush = { files: new Map() };
    const entry = this.held.get(sessionId);
    if (!entry) {
      return flushed;
    }
    let session: ManagedSession;
    try {
      session = this.ctx.getSession(sessionId);
    } catch {
      this.held.delete(sessionId);
      entry.unsubscribe();
      return flushed;
    }
    if (this.pauseArmed(session)) {
      return flushed;
    }
    this.held.delete(sessionId);
    entry.unsubscribe();
    if (!this.live(session)) {
      return flushed;
    }
    this.ctx.logger.info(
      `[SessionManager] Sending the breakpoint requests held for session ${sessionId}: ${entry.files.size} file(s)${entry.functions ? ' and the function breakpoints' : ''}.`
    );
    const entries = [...entry.files.entries()];
    for (let index = 0; index < entries.length; index++) {
      const [key, heldFile] = entries[index];
      if (this.pauseArmed(session)) {
        for (const [, rest] of entries.slice(index)) {
          this.hold(session, { file: rest });
        }
        if (entry.functions) {
          this.hold(session, { functions: true });
        }
        return flushed;
      }
      flushed.files.set(key, await this.sendFile(session, heldFile, { forceFreshEcho: true }));
    }
    if (entry.functions) {
      if (this.pauseArmed(session)) {
        this.hold(session, { functions: true });
        return flushed;
      }
      flushed.functions = await this.sendFunctions(session);
    }
    return flushed;
  }

  /**
   * Whether the session's own connection mirrors breakpoints to an
   * in-session child (js-debug's root; an adopted child's does not, issue
   * #1211). Never throws — the sync methods it feeds promise the same — so a
   * policy without client behaviour, or one that throws, reads as "no".
   */
  private mirrorsToChild(session: ManagedSession): boolean {
    return mirrorsBreakpointsToChild(() => this.ctx.clientBehaviorOf(session));
  }

  /**
   * The policy whose wire form a re-send uses (issue #850). Never throws —
   * a session whose policy cannot be selected sends the shared mapping.
   */
  private wirePolicy(session: ManagedSession): AdapterPolicy | undefined {
    try {
      return this.ctx.selectPolicy(session.language);
    } catch {
      return undefined;
    }
  }

  /**
   * Key for deduplicating held per-file sends under an armed pause (issues
   * #1146, #1619): uses the policy's engine-level file key when declared,
   * otherwise keeps the exact file string.
   */
  private heldFileKey(session: ManagedSession, file: string): string {
    const policy = this.wirePolicy(session);
    return policy?.breakpointFileKey ? policy.breakpointFileKey(dapSourcePath(file)) : file;
  }

  /**
   * The outcome of a re-send the proxy rejected. Only the adapter's own
   * answer (a DapResponseError — the adapter declined the request) is
   * stamped onto the unverified records the re-send covered (issue #754),
   * the way the worker's breakpoints_synced echo stamps a refused pre-launch
   * set (#750), so list_breakpoints and the exit summary carry the
   * debugger's words rather than a bare verified:false. A transport failure,
   * a timeout or a shutdown is not the adapter's answer: the previous set
   * may well still be armed, so those leave the records alone and are only
   * reported.
   */
  private failedSync(
    session: ManagedSession,
    error: unknown,
    records: Array<Breakpoint | FunctionBreakpoint>,
    childAuthoritative: boolean
  ): BreakpointSyncOutcome {
    const message = getErrorMessage(error);
    const refused = error instanceof DapResponseError;
    if (refused) {
      // The funnel's notes for entries it sent unchecked, aligned with the request (issue #1487).
      const entries = (error.response.body as Record<string, unknown> | undefined)?.[ENGINE_GUARD_UNCHECKED_ENTRIES_FIELD];
      const notes = Array.isArray(entries) ? entries.map(uncheckedNoteField) : [];
      this.stampRefusal(records, message, childAuthoritative, notes);
    }
    return {
      synced: false,
      warning: this.buildLiveSyncWarning(session, message),
      failure: { message, refused }
    };
  }

  /**
   * Stamp the adapter's refusal onto the UNVERIFIED records the re-send
   * covered. A refusal answers the request, not any one breakpoint: a record
   * the adapter verified before — or a stop proved bound (#673), or a
   * child-mirroring policy's child verified (#500) — stands, since the
   * adapter never said it was gone and its previous set may still be armed,
   * and a verified record needs no explanation beside it. An unverified
   * record claims no binding location (as the breakpoint-event handler
   * clears it) — unless a child-mirroring policy's child owns those facts
   * (#500), where the parent's refusal is no more authoritative than its
   * answers — and the stamp never displaces a curated note.
   */
  private stampRefusal(
    records: Array<Breakpoint | FunctionBreakpoint>,
    message: string,
    childAuthoritative: boolean,
    notes: ReadonlyArray<string | undefined> = []
  ): void {
    for (const [index, record] of records.entries()) {
      if (record.verified === true) {
        continue;
      }
      if (!childAuthoritative) {
        record.verifiedBy = undefined;
        record.boundFile = undefined;
        record.boundLine = undefined;
      }
      stampRefusalMessage(record, message, notes[index]);
    }
  }

  /**
   * Policy guidance for an unbound breakpoint (`unverified`) or a failed
   * breakpoint sync (`syncFailed`). Never throws.
   */
  private unboundBreakpointHint(
    session: ManagedSession,
    outcome: UnboundBreakpointContext['outcome'],
    message: string,
    locationFound?: boolean,
    functionBreakpoint?: boolean
  ): string {
    try {
      const policy = this.ctx.selectPolicy(session.language);
      if (!policy.describeUnboundBreakpoint) {
        return '';
      }
      const attachMode = runFactsOf(session, (sessionId) => this.ctx.getSession(sessionId)).attached;
      return policy.describeUnboundBreakpoint({ outcome, message, attachMode, locationFound, functionBreakpoint }) ?? '';
    } catch {
      return '';
    }
  }

  /**
   * Compose the live-sync failure warning, hint appended — same style as the
   * netcoredbg no-symbols guidance above.
   */
  private buildLiveSyncWarning(session: ManagedSession, message: string): string {
    const hint = this.unboundBreakpointHint(session, 'syncFailed', message);
    return `Breakpoint state updated, but live sync failed: ${message}${hint ? ` (${hint})` : ''}`;
  }

  /**
   * Resolve the function-breakpoint name a request addresses, through the
   * session's adapter policy (issue #559 — the set and remove paths share one
   * answer, so a name that was rewritten on the way in is removable on the way
   * out). Throws only for an unknown session id, like every other entry point
   * here; policy failures are swallowed, so a name advisory can never break a
   * breakpoint request. The hint is skipped when a rewrite already happened —
   * the rewrite note says everything the caller needs, and the hook therefore
   * only ever sees the requested name.
   */
  resolveFunctionBreakpointName(
    sessionId: string,
    requestedName: string
  ): FunctionBreakpointNameResolution {
    const { language } = this.ctx.getSession(sessionId);
    // Policy-certain rewrite (issue #467), then the per-adapter advisory
    // (issues #303/#308) for the names that got none.
    const normalized = this.policyHook(language, (policy) =>
      policy.normalizeFunctionBreakpointName?.(requestedName)
    );
    const hint = normalized
      ? undefined
      : this.policyHook(language, (policy) =>
          policy.functionBreakpointNameHint?.(requestedName)
        );
    return {
      requestedName,
      effectiveName: normalized?.name ?? requestedName,
      normalized,
      hint
    };
  }

  /**
   * Read one thing off a language's adapter policy, degrading to undefined
   * when the store's lookup throws (unknown language) OR the hook itself
   * does. Neither a name advisory nor a launch warning is worth failing a
   * request over, so both failures collapse to the same "no policy" answer
   * the callers already handle.
   */
  private policyHook<T>(
    language: DebugLanguage,
    read: (policy: AdapterPolicy) => T | undefined
  ): T | undefined {
    try {
      return read(this.ctx.selectStorePolicy(language));
    } catch {
      return undefined;
    }
  }

  /**
   * Set a function (symbol-addressed) breakpoint (issue #271 phase 3).
   * Session-global — no file. Queued like line breakpoints when no debuggee
   * is live; synced immediately otherwise. The name is stored exactly as
   * given: the caller resolves it through resolveFunctionBreakpointName first.
   */
  async setFunctionBreakpoint(
    sessionId: string,
    bp: {
      functionName: string;
      condition?: string;
    }
  ): Promise<{ breakpoint: FunctionBreakpoint; warning?: string }> {
    const session = this.ctx.getSession(sessionId);

    const newBreakpoint: FunctionBreakpoint = {
      id: uuidv4(),
      functionName: bp.functionName,
      condition: bp.condition,
      verified: false
    };

    if (!session.functionBreakpoints) session.functionBreakpoints = new Map();
    session.functionBreakpoints.set(newBreakpoint.id, newBreakpoint);
    this.ctx.logger.info(
      `[SessionManager] Function breakpoint ${newBreakpoint.id} queued for ${bp.functionName} in session ${sessionId}.`
    );

    const sync = await this.syncFunctionBreakpoints(session);
    // A refused re-send has marked the new record (messageOrigin 'refusal');
    // the handler reads that to say the adapter's words once.
    const words = adapterWordsOf(newBreakpoint);
    const warning = sync.warning ?? (!newBreakpoint.verified && words
      ? this.unboundBreakpointHint(session, 'unverified', words, sync.located?.has(newBreakpoint.id), true) || undefined
      : undefined);
    return { breakpoint: newBreakpoint, warning };
  }

  /**
   * Re-send every stored breakpoint at the live debuggee: the line
   * breakpoints file by file (replace-all per file), then the function
   * breakpoints (replace-all per session). This is the belt-and-braces
   * re-sync launch and attach both run once the debuggee-owning session is
   * provably live (issues #236/#439, #500): the worker's initial send reports
   * back through the breakpoints_synced status, and a live re-send heals a
   * status lost to an IPC hiccup. Replace-all with the identical set is
   * idempotent; the per-file sync never throws and no-ops unless live.
   * `forceFreshEcho` is forwarded to every per-file send (attach needs it —
   * see the call site).
   */
  async resyncAll(
    session: ManagedSession,
    options?: { forceFreshEcho?: boolean }
  ): Promise<ResyncOutcome> {
    // The per-send failures, phrased for the launch/attach result (issue
    // #754): a refused re-send is stamped on the records by the send itself,
    // and its answer used to be discarded here. The files an adapter refused
    // with the same words share one sentence — one that refuses every file
    // says the same thing each time — and distinct answers keep their own.
    const lineFailures = new Map<string, { failure: BreakpointSyncFailure; files: string[] }>();
    const key = (failure: BreakpointSyncFailure): string => `${failure.refused ? 'refused' : 'failed'}:${failure.message}`;
    let hint = '';
    const unansweredFiles: string[] = [];
    let held = false;
    if (session.breakpoints.size > 0) {
      const policy = this.wirePolicy(session);
      // Key by the wire form (`dapSourcePath`) that `sendFile` sends when the
      // policy folds spellings (issue #1619); without `breakpointFileKey`,
      // visit the exact unique `bp.file` sequence as before.
      const files = policy?.breakpointFileKey
        ? groupBreakpointsByFile(session.breakpoints.values(), policy, dapSourcePath).map((group) => group.file)
        : [...new Set(Array.from(session.breakpoints.values()).map((bp) => bp.file))];
      for (const file of files) {
        const outcome = await this.syncBreakpointsForFile(session, file, options);
        held ||= outcome.held === true;
        if (outcome.unanswered) {
          unansweredFiles.push(file);
        }
        if (outcome.failure === undefined) {
          continue;
        }
        const entry = lineFailures.get(key(outcome.failure)) ?? { failure: outcome.failure, files: [] };
        entry.files.push(file);
        lineFailures.set(key(outcome.failure), entry);
        hint ||= this.unboundBreakpointHint(session, 'syncFailed', outcome.failure.message);
      }
    }
    const warnings = [...lineFailures.values()].map(({ failure, files }) =>
      this.describeResendFailure(`the breakpoints for ${fileLabels(files).join(', ')}`, failure)
    );
    if (unansweredFiles.length > 0) {
      warnings.push(ErrorMessages.breakpointTargetUnanswered(fileLabels(unansweredFiles).join(', ')));
    }
    let functionBreakpointsFailed = false;
    if ((session.functionBreakpoints?.size ?? 0) > 0) {
      const outcome = await this.syncFunctionBreakpoints(session);
      held ||= outcome.held === true;
      if (outcome.failure !== undefined) {
        functionBreakpointsFailed = true;
        hint ||= this.unboundBreakpointHint(session, 'syncFailed', outcome.failure.message);
        // The curated notes the records carry (capability drift, say) used to
        // reach the launch result through the symptom warning this failure
        // now withholds; they ride along with the cause instead.
        const curated = [
          ...new Set(
            Array.from(session.functionBreakpoints.values())
              .filter((bp) => bp.messageOrigin === 'curated' && bp.message !== undefined)
              .map((bp) => bp.message as string)
          )
        ];
        warnings.push(
          this.describeResendFailure('the function breakpoints', outcome.failure) +
            (curated.length > 0 ? ` (${curated.join('; ')})` : '')
        );
      }
    }
    // The topology hint once, however many files the target refused (rdbg
    // names the path, so every file is a distinct answer).
    if (hint) {
      warnings.push(hint);
    }
    // A re-send made under an armed pause sent nothing (issue #1146): one
    // sentence for the launch or attach answer, however many files waited.
    if (held) {
      warnings.push(ErrorMessages.breakpointHeldForPendingPause);
    }
    return {
      warnings,
      functionBreakpointsFailed,
      ...(unansweredFiles.length > 0 ? { unanswered: true as const } : {})
    };
  }

  /** One sentence for a failed re-send: the adapter's refusal, or the transport's failure. */
  private describeResendFailure(what: string, failure: BreakpointSyncFailure): string {
    return failure.refused
      ? `The debugger refused the re-send of ${what}: ${failure.message}`
      : `The re-send of ${what} failed: ${failure.message}`;
  }

  /**
   * Re-send the session's FULL function-breakpoint set to the adapter (DAP
   * setFunctionBreakpoints is replace-all for the whole session, not per
   * file). Same live-session guard and never-throws contract as
   * syncBreakpointsForFile.
   */
  syncFunctionBreakpoints(session: ManagedSession): Promise<BreakpointSyncOutcome> {
    if (!this.queued(session.id)) {
      return this.sendOrHoldFunctions(session);
    }
    return this.inTurn(session.id, async () => {
      const flushed = await this.flushHeld(session.id);
      return flushed.functions ?? this.sendOrHoldFunctions(session);
    });
  }

  /** Hold the function set under an armed pause, send it otherwise; nothing awaited in between. */
  private sendOrHoldFunctions(session: ManagedSession): Promise<BreakpointSyncOutcome> {
    if (!this.live(session)) {
      return Promise.resolve({ synced: false });
    }
    if (this.pauseArmed(session)) {
      return Promise.resolve(this.hold(session, { functions: true }));
    }
    return this.sendFunctions(session);
  }

  /** Send the function-breakpoint set now. The caller has read the armed pause in this same stack. */
  private async sendFunctions(session: ManagedSession): Promise<BreakpointSyncOutcome> {
    const sessionId = session.id;
    if (!this.live(session) || !session.proxyManager) {
      return { synced: false };
    }

    const allFnBps = Array.from(session.functionBreakpoints.values());

    try {
      this.ctx.logger.info(
        `[SessionManager] Active proxy for session ${sessionId}, sending ${allFnBps.length} function breakpoint(s).`
      );
      const outcome: BreakpointSyncOutcome = { synced: true };
      const response =
        await session.proxyManager.sendDapRequest<DebugProtocol.SetFunctionBreakpointsResponse>(
          'setFunctionBreakpoints',
          { breakpoints: allFnBps.map(toFunctionBreakpoint) }
        );
      const responseBps = response?.body?.breakpoints;
      if (responseBps) {
        // Positional match, same DAP guarantee as setBreakpoints
        for (let i = 0; i < Math.min(responseBps.length, allFnBps.length); i++) {
          const bpInfo = normalizeBreakpointAnswer(responseBps[i], () => this.ctx.selectStorePolicy(session.language));
          const record = allFnBps[i];
          if (bpInfo.locationFound) (outcome.located ??= new Set()).add(record.id);
          // A stop already proved this breakpoint bound (issue #673): an
          // "unbound" answer keeps the id current and nothing else — the
          // same rule the line path applies. So does a `reason: 'pending'`
          // answer for a verified record (issue #790).
          if (keepHitProven(record, bpInfo) || keepPendingAnswer(record, bpInfo)) {
            continue;
          }
          record.verified = bpInfo.verified;
          record.verifiedBy = record.verified ? 'adapter' : undefined;
          record.adapterId =
            typeof bpInfo.id === 'number' ? bpInfo.id : record.verified ? record.adapterId : undefined;
          setAdapterMessage(record, bpInfo.message, record.verified, { unchecked: uncheckedNoteOf(bpInfo) });
          if (record.verified) {
            if (typeof bpInfo.line === 'number') {
              record.boundLine = bpInfo.line;
            }
            if (bpInfo.source?.path) {
              record.boundFile = bpInfo.source.path;
            }
          } else {
            // An unverified record claims no binding location.
            record.boundFile = undefined;
            record.boundLine = undefined;
          }
          if (allFnBps[i].verified) {
            recordTreeVerifiedBreakpoint(session, allFnBps[i]);
            this.ctx.logger.info('debug:breakpoint', {
              event: 'verified',
              sessionId,
              sessionName: session.name,
              breakpointId: allFnBps[i].id,
              functionName: allFnBps[i].functionName,
              line: allFnBps[i].boundLine,
              verified: true,
              timestamp: Date.now(),
            });
          }
        }
      }
      return outcome;
    } catch (error) {
      this.ctx.logger.error(
        `[SessionManager] Error sending setFunctionBreakpoints to proxy for session ${sessionId}:`,
        error
      );
      // Function breakpoints are never child-mirrored (js-debug's are
      // CDP-delivered, issue #295): the answer is always authoritative.
      return this.failedSync(session, error, allFnBps, false);
    }
  }

  /**
   * The launch-time unbound-function-breakpoint warning, with the policy
   * resolved from the session store. The lookup goes through the same guard
   * the name hooks use, so an unknown language degrades to "no policy" —
   * which is exactly what the pure builder expects.
   */
  functionBreakpointLaunchWarning(session: ManagedSession): string | undefined {
    return buildFunctionBreakpointLaunchWarning(
      session,
      this.policyHook(session.language, (policy) => policy)
    );
  }

  /**
   * Remove one breakpoint by its id (the id returned by setBreakpoint).
   * The removal always takes effect in the session's breakpoint store; if the
   * debuggee is live the file's remaining set is re-sent immediately.
   * Deliberately works after the debuggee exits — the surviving set is
   * re-applied on the next launch. Checks line and function breakpoints
   * alike (shared UUID namespace).
   */
  async removeBreakpoint(
    sessionId: string,
    breakpointId: string
  ): Promise<{ removed?: Breakpoint | FunctionBreakpoint; warning?: string }> {
    const session = this.ctx.getSession(sessionId);

    const functionBreakpoint = session.functionBreakpoints?.get(breakpointId);
    if (functionBreakpoint) {
      this.deleteFunctionBreakpointRecord(session, sessionId, functionBreakpoint);
      const { warning } = await this.syncFunctionBreakpoints(session);
      return { removed: functionBreakpoint, warning };
    }

    const breakpoint = session.breakpoints.get(breakpointId);
    if (!breakpoint) {
      return { removed: undefined };
    }

    this.deleteLineBreakpoint(session, breakpoint);
    this.ctx.logger.info('debug:breakpoint', {
      event: 'removed',
      sessionId,
      sessionName: session.name,
      breakpointId,
      file: breakpoint.file,
      line: breakpoint.line,
      timestamp: Date.now(),
    });

    const { warning } = await this.syncBreakpointsForFile(session, breakpoint.file);
    return { removed: breakpoint, warning };
  }

  /**
   * Remove every function breakpoint a name addresses, in ONE DAP re-send
   * (issue #559). The literal name is matched alongside the policy-resolved
   * one, so a record stored un-rewritten (policy lookup failure, or set
   * through another path) stays removable.
   *
   * Removing the matches one at a time would re-send the session's whole
   * function-breakpoint set per match (setFunctionBreakpoints is replace-all
   * for the session), joining N copies of any live-sync warning and leaving
   * the debuggee armed with the not-yet-deleted duplicates in between. Every
   * match is therefore deleted from the store first and the surviving set
   * re-sent once.
   */
  async removeFunctionBreakpointsByName(
    sessionId: string,
    requestedName: string
  ): Promise<FunctionBreakpointRemoval> {
    const session = this.ctx.getSession(sessionId);
    const { effectiveName, normalized, hint } = this.resolveFunctionBreakpointName(
      sessionId,
      requestedName
    );
    // The resolution's own vocabulary, forwarded rather than re-encoded: the
    // caller discloses `requestedName` only when `normalized` says a rewrite
    // happened, the same rule set_breakpoint applies (issue #550).
    const disclosure = { functionName: effectiveName, requestedName, normalized };

    const removed = Array.from(session.functionBreakpoints.values())
      .filter(bp => bp.functionName === effectiveName || bp.functionName === requestedName)
      // The order list_breakpoints reports function breakpoints in; the
      // store's insertion order is not part of the contract.
      .sort((a, b) => a.functionName.localeCompare(b.functionName));
    if (removed.length === 0) {
      // The policy advisory IS the warning here — it is what explains why
      // nothing matched (issues #303/#308).
      return { removed, ...disclosure, warning: hint || undefined };
    }

    for (const bp of removed) {
      this.deleteFunctionBreakpointRecord(session, sessionId, bp);
    }

    const { warning } = await this.syncFunctionBreakpoints(session);
    return { removed, ...disclosure, warning };
  }

  /**
   * Delete one function-breakpoint record from the store and log the removal.
   * The by-id and the by-name path are the only producers of function-breakpoint
   * 'removed' records and must produce the identical record. The DAP re-send
   * stays with the caller: setFunctionBreakpoints is replace-all for the whole
   * session, so a batch removal deletes every match first and sends once.
   */
  private deleteFunctionBreakpointRecord(
    session: ManagedSession,
    sessionId: string,
    bp: FunctionBreakpoint
  ): void {
    session.functionBreakpoints.delete(bp.id);
    this.ctx.logger.info('debug:breakpoint', {
      event: 'removed',
      sessionId,
      sessionName: session.name,
      breakpointId: bp.id,
      functionName: bp.functionName,
      timestamp: Date.now(),
    });
  }

  /**
   * Remove ALL breakpoints at a file:line location (duplicates at one line —
   * e.g. with different conditions — are removed together; DAP replace-all
   * semantics cannot distinguish them anyway). Same lifecycle behavior as
   * removeBreakpoint.
   */
  async removeBreakpointsByLocation(
    sessionId: string,
    file: string,
    line: number
  ): Promise<{ removed: Breakpoint[]; warning?: string }> {
    const session = this.ctx.getSession(sessionId);

    // Match breakpoints currently listed at `line` first. On one-per-line
    // engines (issue #1593), if none are listed there, fall back to
    // breakpoints originally asked for at `line` (never mixing notions in one
    // call). Other engines keep listed-line matching only.
    const policy = this.wirePolicy(session);
    const sameFileBps = Array.from(session.breakpoints.values())
      .filter(bp => sameBreakpointFile(bp.file, file, policy));
    const byListedLine = sameFileBps.filter(bp => bp.line === line);
    const allowAskedFallback = policy?.oneSourceBreakpointPerLine === true;
    const removed = byListedLine.length > 0
      ? byListedLine
      : allowAskedFallback
        ? sameFileBps.filter(bp => askedLineOf(bp) === line)
        : [];
    if (removed.length === 0) {
      return { removed: [] };
    }

    for (const bp of removed) {
      this.deleteLineBreakpoint(session, bp);
      this.ctx.logger.info('debug:breakpoint', {
        event: 'removed',
        sessionId,
        sessionName: session.name,
        breakpointId: bp.id,
        file: bp.file,
        line: bp.line,
        timestamp: Date.now(),
      });
    }

    const { warning } = await this.syncBreakpointsForFile(session, removed[0].file);
    return { removed, warning };
  }

  /**
   * Remove all of the session's breakpoints, or all breakpoints in one file.
   * Clearing zero breakpoints is success, not an error. Works in every
   * lifecycle state; live sessions get one empty/remaining setBreakpoints
   * re-send per affected file.
   */
  async clearBreakpoints(
    sessionId: string,
    file?: string
  ): Promise<{ cleared: number; files: string[]; warning?: string }> {
    const session = this.ctx.getSession(sessionId);

    const policy = this.wirePolicy(session);
    const toClear = Array.from(session.breakpoints.values())
      .filter(bp => file === undefined || sameBreakpointFile(bp.file, file, policy));
    const files = [...new Set(toClear.map(bp => bp.file))];

    // Function breakpoints are not file-scoped: only an unscoped clear
    // touches them (issue #271 phase 3).
    const fnToClear = file === undefined
      ? Array.from(session.functionBreakpoints?.values() ?? [])
      : [];

    for (const bp of toClear) {
      this.deleteLineBreakpoint(session, bp);
    }
    for (const bp of fnToClear) {
      session.functionBreakpoints.delete(bp.id);
    }
    if (toClear.length > 0 || fnToClear.length > 0) {
      this.ctx.logger.info('debug:breakpoint', {
        event: 'cleared',
        sessionId,
        sessionName: session.name,
        cleared: toClear.length + fnToClear.length,
        files,
        functionBreakpoints: fnToClear.length,
        timestamp: Date.now(),
      });
    }

    const syncFiles = policy?.breakpointFileKey
      ? groupBreakpointsByFile(toClear, policy, dapSourcePath).map((group) => group.file)
      : files;
    const warnings: string[] = [];
    for (const clearedFile of syncFiles) {
      const { warning } = await this.syncBreakpointsForFile(session, clearedFile);
      if (warning) warnings.push(warning);
    }
    if (fnToClear.length > 0) {
      const { warning } = await this.syncFunctionBreakpoints(session);
      if (warning) warnings.push(warning);
    }

    return {
      cleared: toClear.length + fnToClear.length,
      files,
      // One sentence per distinct warning: a clear held for an armed pause
      // (issue #1146) says so once, not once per file.
      ...(warnings.length > 0 ? { warning: [...new Set(warnings)].join('; ') } : {})
    };
  }
}
