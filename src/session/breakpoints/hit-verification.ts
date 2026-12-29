/**
 * Breakpoint binding bookkeeping shared by every writer of a breakpoint's
 * verified state and bound location (issue #673): the DAP `breakpoint` event
 * handler, the setBreakpoints response merge, the per-launch reset, and the
 * "hit implies bound" upgrade driven by `stopped.hitBreakpointIds`.
 *
 * One rule for locations, applied everywhere: `file`/`line` keep describing
 * the request; when the adapter binds the breakpoint in a *different* file —
 * a source-mapped `src/x.ts` request js-debug verifies under its generated
 * `dist/x.js` — the bound location is reported beside it as
 * `boundFile`/`boundLine` and `line` is left alone. A same-file answer moves
 * `line` in place (the adapter snapped to the next statement) and clears the
 * pair.
 *
 * One rule for provenance: a stop that names a breakpoint's id proves it is
 * bound whatever the adapter said, or never said, about it. Such a record
 * carries `verifiedBy: 'hit'`, and an adapter answer of "unbound" for it is
 * not evidence it stopped firing — js-debug answers exactly that on every
 * replace-all for a `node_modules` location it cannot map to a UI location,
 * while the CDP breakpoint underneath keeps firing.
 */
import type { AdapterPolicy, Breakpoint, DapClientBehavior, FunctionBreakpoint } from '@debugmcp/shared';
import { normalizeBreakpointMessage } from '../../utils/breakpoint-message.js';
import { dapSourcePath } from '../../utils/dap-source.js';
import { ErrorMessages } from '../../utils/error-messages.js';
import type { ManagedSession } from '../session-store.js';

/** Apply the same connection-specific verdict to live answers, startup echoes and events. */
export function normalizeBreakpointAnswer<T extends { verified: boolean; message?: string }>(
  answer: T,
  read: () => AdapterPolicy | undefined
): T & { locationFound?: boolean } {
  try {
    return read()?.normalizeBreakpointAnswer?.(answer) ?? answer;
  } catch {
    // A missing policy must not prevent the adapter's answer reaching the caller.
    return answer;
  }
}

const windowsPathish = /^[a-z]:[\\/]/i;

/**
 * Whether two breakpoint paths name the same file. Windows-style paths
 * compare case-insensitively with separators folded: adapters canonicalize
 * differently (js-debug lowercases the drive letter and emits backslashes)
 * and a caller may well have asked with forward slashes (#236, #673).
 *
 * Each side is first given the form a breakpoint's file is sent to the
 * adapter under (issue #1147): a path typed with a `..` segment or a doubled
 * separator goes out resolved, the adapter answers with what it was sent, and
 * the answer is about the file that was asked for. Without this the record
 * reported a `boundFile` that was only another spelling of its own file.
 */
export function samePath(a: string, b: string): boolean {
  if (a === b) {
    return true;
  }
  const sentA = dapSourcePath(a);
  const sentB = dapSourcePath(b);
  if (sentA === sentB) {
    return true;
  }
  if (!windowsPathish.test(sentA) || !windowsPathish.test(sentB)) {
    return false;
  }
  const fold = (p: string) => p.toLowerCase().replace(/\\/g, '/');
  return fold(sentA) === fold(sentB);
}

/**
 * Record where the adapter bound a line breakpoint. `sourcePath` and `line`
 * are whatever the adapter's response entry or event carried (either may be
 * absent — js-debug's unbind event carries neither).
 */
export function applyBoundLocation(
  record: Breakpoint,
  sourcePath: string | undefined,
  line: number | undefined
): void {
  if (sourcePath !== undefined && !samePath(record.file, sourcePath)) {
    record.boundFile = sourcePath;
    if (typeof line === 'number') {
      record.boundLine = line;
    }
    return;
  }
  if (typeof line === 'number') {
    record.line = line;
  }
  if (sourcePath !== undefined) {
    // Bound in the requested file: the pair would only restate `line`.
    record.boundFile = undefined;
    record.boundLine = undefined;
  }
}

/** A new adapter instance has verified nothing yet: forget every binding fact. */
export function resetBinding(record: Breakpoint | FunctionBreakpoint): void {
  record.verified = false;
  record.verifiedBy = undefined;
  record.message = undefined;
  record.messageOrigin = undefined;
  record.uncheckedNote = undefined;
  record.adapterId = undefined;
  delete (record as Breakpoint).sharedAdapterIdNote;
  record.boundFile = undefined;
  record.boundLine = undefined;
}

/**
 * Record on the tree's shared `Run` that a breakpoint bound in at least one
 * session of this run (issue #1150), so a root's end summary and unbound-exit
 * warning reflect bindings in adopted child sessions even after they close.
 */
export function recordTreeVerifiedBreakpoint(
  session: Partial<Pick<ManagedSession, 'run'>> | undefined,
  record: Pick<Breakpoint | FunctionBreakpoint, 'id' | 'verified'>
): void {
  if (record.verified && session?.run) {
    (session.run.treeVerifiedBreakpointIds ??= new Set()).add(record.id);
  }
}

/**
 * The hit-proven rule (issue #673): a stop already proved this record bound,
 * so an adapter answer of "unbound" for it is not evidence it stopped firing
 * — js-debug answers that on every replace-all for a location it cannot map
 * to a source while the breakpoint underneath keeps firing. The id is kept
 * current when the answer's id space is the record's (`acceptId`, default
 * true) and nothing else changes. Returns true when the answer was absorbed
 * this way; the caller then skips its usual stamping.
 */
export function keepHitProven(
  record: Breakpoint | FunctionBreakpoint,
  answer: { verified?: boolean; id?: number },
  options: { acceptId?: boolean } = {}
): boolean {
  if (answer.verified !== false || record.verifiedBy !== 'hit') {
    return false;
  }
  if (typeof answer.id === 'number' && options.acceptId !== false) {
    record.adapterId = answer.id;
  }
  return true;
}

/**
 * The pending-answer rule (issue #790): DAP marks an unverified
 * `setBreakpoints` entry `reason: 'pending'` when the adapter cannot verify
 * it *yet* — the Dart SDK adapters answer every set that way, pre-launch and
 * on every live re-send, verify afterwards with `breakpoint` events, and hand
 * out new ids on every re-send. Such an answer is no evidence against a
 * record the adapter already verified (or a stop proved bound): the id is
 * kept current and nothing else changes. An unverified record takes the
 * answer as usual — the event will verify it. Returns true when the answer
 * was absorbed this way; the caller then skips its usual stamping.
 */
export function keepPendingAnswer(
  record: Breakpoint | FunctionBreakpoint,
  answer: { verified?: boolean; reason?: string; id?: number }
): boolean {
  if (answer.verified !== false || answer.reason !== 'pending' || record.verified !== true) {
    return false;
  }
  if (typeof answer.id === 'number') {
    record.adapterId = answer.id;
  }
  return true;
}

/**
 * The record's own words with the server's "Not checked" note taken off: only
 * the exact note this server appended (`keepUncheckedNote`), never anything
 * parsed out of an adapter's text (issue #1487). What a policy reads as the
 * adapter's message (`describeUnboundBreakpoint`) is this, not `message`.
 */
export function adapterWordsOf(record: Breakpoint | FunctionBreakpoint): string | undefined {
  const { message, uncheckedNote: note } = record;
  if (message === undefined || note === undefined) {
    return message;
  }
  if (message === note) {
    return undefined;
  }
  return message.endsWith(` ${note}`) ? message.slice(0, message.length - note.length - 1) : message;
}

/** The server's "Not checked" note stays in `message`, after whatever else is there. */
function keepUncheckedNote(record: Breakpoint | FunctionBreakpoint): void {
  const note = record.uncheckedNote;
  if (note === undefined) {
    return;
  }
  record.message = record.message !== undefined ? `${record.message} ${note}` : note;
}

/**
 * Store the adapter's answer about the record, normalized for its current
 * `verified` state (issue #471). Words displace whatever note was there — a
 * stamped refusal and a curated note included: the adapter's words about the
 * breakpoint win over ours (#754). No words: a curated note stands (the
 * adapter said nothing against it); on a verified record everything else — a
 * provisional "unbound" note, a stamped refusal, the adapter's own earlier
 * verdict — is stale and dropped; on an unverified record the existing
 * explanation stays.
 *
 * The engine-wire funnel's "Not checked" note (issue #1487) is the server's
 * fact about the last write, carried in a typed field of the write's answer,
 * never in the adapter's text: only `answer` (an answer to a write) sets or
 * clears it, and it survives every later event, whatever the event says.
 */
export function setAdapterMessage(
  record: Breakpoint | FunctionBreakpoint,
  message: string | undefined,
  verified: boolean,
  answer?: { readonly unchecked: string | undefined }
): void {
  const own = adapterWordsOf(record);
  if (answer !== undefined) {
    record.uncheckedNote = answer.unchecked;
  }
  if (message !== undefined) {
    record.message = normalizeBreakpointMessage(message, verified);
    record.messageOrigin = undefined;
  } else if (record.messageOrigin === 'curated') {
    record.message = own;
  } else if (verified) {
    record.message = undefined;
    record.messageOrigin = undefined;
  } else {
    record.message = normalizeBreakpointMessage(own, verified);
  }
  keepUncheckedNote(record);
}

/**
 * Re-settle the stored note after `verified` changed without a fresh adapter
 * message — the no-words case of setAdapterMessage.
 */
export function settleStoredMessage(record: Breakpoint | FunctionBreakpoint): void {
  setAdapterMessage(record, undefined, record.verified);
}

/**
 * Whether the connection a session talks through mirrors breakpoints to an
 * in-session child (js-debug's root connection, issues #500/#495). The read
 * is the connection's own behaviour (`connectionBehaviorOf`): a root's and an
 * adopted child's differ (issue #1211). A read that throws — an unknown
 * language, a policy without client behaviour — is "no": the default
 * handling, the same answer in every writer that asks.
 */
export function mirrorsBreakpointsToChild(
  read: () => Pick<DapClientBehavior, 'mirrorBreakpointsToChild'> | undefined
): boolean {
  try {
    return !!read()?.mirrorBreakpointsToChild;
  } catch {
    return false;
  }
}

/**
 * The record an adapter id names: the one record that holds it, or nothing
 * when none or more than one does (issue #1220). Older js-debug engines could
 * reuse a pending target's pre-attach ids after attach (fixed in v1.151.0,
 * #2474/#2494). Keep this adapter-independent ambiguity guard for custom
 * engines and other adapters: an id two records hold addresses neither.
 */
export function soleHolderOf<T extends { adapterId?: number }>(records: readonly T[], adapterId: number): T | undefined {
  const holders = records.filter((record) => record.adapterId === adapterId);
  return holders.length === 1 ? holders[0] : undefined;
}

/**
 * Reconcile `sharedAdapterIdNote` across every stored source breakpoint in the
 * session (issue #1593). Whenever two or more stored breakpoints hold the same
 * numeric `adapterId`, each receives one sentence naming the other breakpoint
 * id(s); any breakpoint that is now the sole holder (or has no `adapterId`)
 * has the property removed.
 */
export function reconcileSharedAdapterIds(
  session: Pick<ManagedSession, 'breakpoints'>
): void {
  const byAdapterId = new Map<number, Breakpoint[]>();
  for (const bp of session.breakpoints.values()) {
    if (typeof bp.adapterId === 'number') {
      const group = byAdapterId.get(bp.adapterId);
      if (group) {
        group.push(bp);
      } else {
        byAdapterId.set(bp.adapterId, [bp]);
      }
    }
  }
  for (const bp of session.breakpoints.values()) {
    if (typeof bp.adapterId === 'number') {
      const group = byAdapterId.get(bp.adapterId);
      if (group && group.length > 1) {
        const otherIds = group.filter((other) => other.id !== bp.id).map((other) => other.id);
        bp.sharedAdapterIdNote = ErrorMessages.sharedAdapterBreakpointId(bp.adapterId, otherIds);
        continue;
      }
    }
    delete bp.sharedAdapterIdNote;
  }
}

/**
 * Stamp the adapter's refusal of a re-send onto an unverified record (issue
 * #754). It displaces an absent note, a provisional one, the adapter's own
 * earlier verdict and an earlier refusal — everything but a curated note of
 * the server's own (capability drift, a re-resolved anchor), which stays;
 * the refusal still reaches the caller through the warning.
 */
export function stampRefusalMessage(
  record: Breakpoint | FunctionBreakpoint,
  refusal: string,
  unchecked?: string
): void {
  if (record.messageOrigin === 'curated') {
    return;
  }
  // A refusal answers a write: its note (the guard failed for this entry) or none.
  record.uncheckedNote = unchecked;
  record.message = normalizeBreakpointMessage(refusal, false);
  record.messageOrigin = 'refusal';
  keepUncheckedNote(record);
}

/**
 * Store a note of the server's own — capability drift, a re-resolved anchor,
 * never bound — marked so a later refusal cannot displace it and the resync
 * report can quote it beside a refused function re-send.
 */
export function setCuratedMessage(record: Breakpoint | FunctionBreakpoint, message: string): void {
  record.message = message;
  record.messageOrigin = 'curated';
  keepUncheckedNote(record);
}

export interface HitUpgrade {
  kind: 'line' | 'function';
  breakpoint: Breakpoint | FunctionBreakpoint;
  adapterId: number;
}

/**
 * Upgrade every unverified line or function breakpoint a stop's
 * `hitBreakpointIds` resolves to (by `adapterId`; the child's provisional ids
 * are stamped there as soon as its replay answers). A provisional "unbound"
 * note, a stamped refusal or a stale adapter verdict cannot outlive the hit
 * that disproves it; a curated note (a stale content anchor reported at
 * restart) is kept. Upgrade-only: verified records
 * are untouched, unknown or non-numeric ids are ignored, and so is an id
 * that more than one record holds (issue #1220: the stop says which id, not
 * which of the records).
 */
export function applyHitBreakpointIds(
  session: Pick<ManagedSession, 'breakpoints' | 'functionBreakpoints'> & Partial<Pick<ManagedSession, 'run'>>,
  hitBreakpointIds: readonly unknown[]
): HitUpgrade[] {
  const upgraded: HitUpgrade[] = [];
  const lineBreakpoints = Array.from(session.breakpoints.values());
  const functionBreakpoints = Array.from(session.functionBreakpoints?.values() ?? []);
  for (const id of hitBreakpointIds) {
    if (typeof id !== 'number') {
      continue;
    }
    const lineHolders = lineBreakpoints.filter(bp => bp.adapterId === id);
    if (lineHolders.length > 1) {
      continue;
    }
    const line = lineHolders[0];
    if (line) {
      if (!line.verified) {
        line.verified = true;
        line.verifiedBy = 'hit';
        settleStoredMessage(line);
        upgraded.push({ kind: 'line', breakpoint: line, adapterId: id });
      }
      recordTreeVerifiedBreakpoint(session, line);
      continue;
    }
    const fn = soleHolderOf(functionBreakpoints, id);
    if (fn) {
      if (!fn.verified) {
        fn.verified = true;
        fn.verifiedBy = 'hit';
        settleStoredMessage(fn);
        upgraded.push({ kind: 'function', breakpoint: fn, adapterId: id });
      }
      recordTreeVerifiedBreakpoint(session, fn);
    }
  }
  return upgraded;
}
