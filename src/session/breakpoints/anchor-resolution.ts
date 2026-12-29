/**
 * Statement-anchor re-resolution (issue #271).
 *
 * A content-addressed breakpoint remembers the statement it was set on, not
 * just a line. Whenever the file underneath it may have changed — a restart
 * replaying the launch, or a JVM hot swap (issue #464) — the anchors are
 * re-resolved against what is on disk now, so the breakpoint follows the code
 * instead of the line number.
 *
 * A free function rather than a method because both callers live in different
 * collaborators and it needs nothing but a filesystem and a logger.
 */
import { getErrorMessage } from '../../errors/debug-errors.js';
import { resolveStatement } from '../../utils/breakpoint-resolver.js';
import { breakpointFileKey } from '../../utils/dap-source.js';
import {
  askedLineOf,
  type AdapterPolicy,
  type Breakpoint,
  type DebugLanguage,
  type IFileSystem,
  type ILogger
} from '@debugmcp/shared';
import type { ManagedSession } from '../session-store.js';

/** What re-resolution needs: the file's current text, somewhere to narrate, and optionally the policy. */
export interface AnchorResolutionDeps {
  logger: ILogger;
  fileSystem: Pick<IFileSystem, 'readFile'>;
  selectPolicy?: (language: string | DebugLanguage) => AdapterPolicy;
}

/** An anchor that re-resolved to a different line than the breakpoint held. */
export interface AnchorMove {
  breakpointId: string;
  file: string;
  from: number;
  to: number;
  statement: string;
  candidates?: number[];
}

/** An anchor that no longer matches or cannot move without colliding; the breakpoint keeps its previous line. */
export interface AnchorStale {
  breakpointId: string;
  file: string;
  line: number;
  statement: string;
  reason: string;
  /** Set when the statement resolved to a line already held by another breakpoint on a one-breakpoint-per-line engine (issue #1593). */
  targetLine?: number;
  /** The id of the breakpoint holding `targetLine` in the final layout when a move was blocked by a same-line collision (issue #1593). */
  conflictingBreakpointId?: string;
}

export interface AnchorResolution {
  moved: AnchorMove[];
  stale: AnchorStale[];
}

function isOnePerLineEngine(
  session: Partial<Pick<ManagedSession, 'language'>>,
  ctx: AnchorResolutionDeps
): boolean {
  if (session.language === undefined || ctx.selectPolicy === undefined) {
    return false;
  }
  try {
    return ctx.selectPolicy(session.language)?.oneSourceBreakpointPerLine === true;
  } catch {
    return false;
  }
}

interface PendingAnchorMove {
  bp: Breakpoint & { anchor: { statement: string; nearLine?: number } };
  fromLine: number;
  targetLine: number;
  candidates?: number[];
}

/**
 * Re-resolve statement-anchored breakpoints against the current file
 * contents (fresh read — deliberately not the server's LineReader cache).
 * The breakpoint's current asked-for line doubles as the nearLine hint so
 * duplicate statements re-anchor to the nearest occurrence of where the
 * breakpoint last was. Anchors that no longer match keep their stale line and
 * warn: failing the restart would block the edit-relaunch loop, and dropping
 * the breakpoint would destroy user state (issue #271).
 *
 * On engines that keep one source breakpoint per file and line (issue #1593),
 * collisions are judged on the durable asked-for line (`askedLineOf`). A move
 * that would land on a line held by another breakpoint in the same file is
 * blocked rather than colliding or dropping either breakpoint: the blocked
 * breakpoint keeps its previous line and is reported in `stale` naming the
 * final occupant of `targetLine`. Swaps between anchored breakpoints succeed.
 * Records removed or replaced while file reads are pending are discarded
 * before collision resolution and mutation.
 *
 * Returns undefined when the session has no anchored breakpoints at all.
 */
export async function reresolveAnchors(
  session: Pick<ManagedSession, 'breakpoints'> & Partial<Pick<ManagedSession, 'language'>>,
  ctx: AnchorResolutionDeps
): Promise<AnchorResolution | undefined> {
  const anchored = Array.from(session.breakpoints.values()).filter(
    (bp): bp is Breakpoint & { anchor: { statement: string; nearLine?: number } } => bp.anchor !== undefined
  );
  if (anchored.length === 0) {
    return undefined;
  }

  const onePerLine = isOnePerLineEngine(session, ctx);
  const moved: AnchorMove[] = [];
  const rawStale: Array<{ bp: Breakpoint; entry: AnchorStale }> = [];
  const rawPendingMoves: PendingAnchorMove[] = [];

  const byFile = new Map<string, typeof anchored>();
  for (const bp of anchored) {
    const group = byFile.get(bp.file);
    if (group) {
      group.push(bp);
    } else {
      byFile.set(bp.file, [bp]);
    }
  }

  for (const [file, bps] of byFile) {
    let lines: string[] | null = null;
    try {
      const content = await ctx.fileSystem.readFile(file, 'utf8');
      lines = content.split(/\r?\n/);
    } catch (error) {
      ctx.logger.warn(
        `[SessionManager] Could not re-read ${file} for anchor re-resolution: ${
          getErrorMessage(error)
        }`
      );
    }

    for (const bp of bps) {
      // On one-per-line engines, origin and collision checks use the durable
      // asked-for line (issue #1593); other engines keep the previous `bp.line` origin.
      const fromLine = onePerLine ? askedLineOf(bp) : bp.line;
      if (!lines) {
        rawStale.push({
          bp,
          entry: {
            breakpointId: bp.id,
            file,
            line: fromLine,
            statement: bp.anchor.statement,
            reason: 'file unreadable',
          }
        });
        continue;
      }
      const resolution = resolveStatement(lines, bp.anchor.statement, file, fromLine);
      if (resolution.ok) {
        if (resolution.line !== fromLine) {
          rawPendingMoves.push({
            bp,
            fromLine,
            targetLine: resolution.line,
            ...(resolution.candidates !== undefined ? { candidates: resolution.candidates } : {}),
          });
        }
      } else {
        rawStale.push({
          bp,
          entry: {
            breakpointId: bp.id,
            file,
            line: fromLine,
            statement: bp.anchor.statement,
            reason: 'statement not found',
          }
        });
      }
    }
  }

  // Discard any record removed or replaced while file reads were pending.
  // No await follows, so `session.breakpoints` cannot change underneath us.
  const isCurrent = (bp: Breakpoint): boolean => session.breakpoints.get(bp.id) === bp;
  const stale: AnchorStale[] = rawStale.filter((item) => isCurrent(item.bp)).map((item) => item.entry);
  const pendingMoves = rawPendingMoves.filter((m) => isCurrent(m.bp));

  let approvedMoves = pendingMoves;
  if (pendingMoves.length > 0 && onePerLine) {
    approvedMoves = resolveOnePerLineCollisions(session.breakpoints, pendingMoves, stale, ctx.logger);
  }

  for (const m of approvedMoves) {
    moved.push({
      breakpointId: m.bp.id,
      file: m.bp.file,
      from: m.fromLine,
      to: m.targetLine,
      statement: m.bp.anchor.statement,
      // The bp's old line doubles as nearLine here, so the ambiguity
      // error can never fire on this path — a multi-match proximity
      // pick must be flagged instead of passing as unambiguous
      // (issue #379).
      ...(m.candidates !== undefined ? { candidates: m.candidates } : {}),
    });
    ctx.logger.info(
      `[SessionManager] Anchor re-resolved: breakpoint ${m.bp.id} moved ${m.fromLine} -> ${m.targetLine} ("${m.bp.anchor.statement}")`
    );
    m.bp.line = m.targetLine;
    m.bp.sourceLine = m.targetLine;
    m.bp.requestedLine = m.targetLine;
  }

  return { moved, stale };
}

/**
 * Filter candidate anchor moves for a one-breakpoint-per-line engine so no two
 * breakpoints in the same file end on the same asked-for line (issue #1593).
 *
 * Ties between two movers targeting the same line go to the earlier record in
 * session store insertion order. Fixed breakpoints (unanchored, unmatched, or
 * staying put) keep their lines; if a mover targets a fixed line or a line
 * claimed by an earlier surviving mover, it leaves the survivor map (becoming
 * fixed at its own asked-for line for the next pass). Pure swaps, cycles and
 * non-colliding shifts survive.
 *
 * After convergence, every rejected mover's `conflictingBreakpointId` is read
 * from the final positions of all breakpoints, so it always names the actual
 * occupant of `targetLine` rather than a provisional claimant that later moved
 * back.
 */
function resolveOnePerLineCollisions(
  allBreakpoints: ReadonlyMap<string, Breakpoint>,
  pendingMoves: PendingAnchorMove[],
  stale: AnchorStale[],
  logger: ILogger
): PendingAnchorMove[] {
  const survivors = new Map<string, PendingAnchorMove>(pendingMoves.map((m) => [m.bp.id, m]));
  const rejected: PendingAnchorMove[] = [];

  let changed = true;
  while (changed) {
    changed = false;
    const fixedByKey = new Map<string, Map<number, Breakpoint>>();
    for (const bp of allBreakpoints.values()) {
      if (survivors.has(bp.id)) continue;
      const key = breakpointFileKey(bp.file);
      let map = fixedByKey.get(key);
      if (!map) {
        map = new Map();
        fixedByKey.set(key, map);
      }
      const line = askedLineOf(bp);
      if (!map.has(line)) {
        map.set(line, bp);
      }
    }

    const claimedByKey = new Map<string, Map<number, Breakpoint>>();
    for (const move of [...survivors.values()]) {
      const key = breakpointFileKey(move.bp.file);
      let claimed = claimedByKey.get(key);
      if (!claimed) {
        claimed = new Map();
        claimedByKey.set(key, claimed);
      }
      const conflict = fixedByKey.get(key)?.get(move.targetLine) ?? claimed.get(move.targetLine);
      if (conflict !== undefined) {
        survivors.delete(move.bp.id);
        rejected.push(move);
        changed = true;
        break;
      }
      claimed.set(move.targetLine, move.bp);
    }
  }

  if (rejected.length > 0) {
    const finalOccupantByKey = new Map<string, Map<number, Breakpoint>>();
    for (const bp of allBreakpoints.values()) {
      const key = breakpointFileKey(bp.file);
      let map = finalOccupantByKey.get(key);
      if (!map) {
        map = new Map();
        finalOccupantByKey.set(key, map);
      }
      const finalLine = survivors.get(bp.id)?.targetLine ?? askedLineOf(bp);
      if (!map.has(finalLine)) {
        map.set(finalLine, bp);
      }
    }

    for (const move of rejected) {
      const occupant = finalOccupantByKey.get(breakpointFileKey(move.bp.file))?.get(move.targetLine);
      const occupantId = occupant?.id;
      stale.push({
        breakpointId: move.bp.id,
        file: move.bp.file,
        line: move.fromLine,
        statement: move.bp.anchor.statement,
        targetLine: move.targetLine,
        ...(occupantId !== undefined ? { conflictingBreakpointId: occupantId } : {}),
        reason:
          occupantId !== undefined
            ? `target line ${move.targetLine} is already held by breakpoint ${occupantId} (this debug engine keeps one breakpoint per line)`
            : `target line ${move.targetLine} is already held by another breakpoint (this debug engine keeps one breakpoint per line)`,
      });
      logger.warn(
        `[SessionManager] Anchor move blocked: breakpoint ${move.bp.id} resolved to ${move.bp.file}:${move.targetLine}, ` +
        `already held by ${occupantId ?? 'another breakpoint'}; kept at line ${move.fromLine}`
      );
    }
  }

  return pendingMoves.filter((m) => survivors.has(m.bp.id));
}
