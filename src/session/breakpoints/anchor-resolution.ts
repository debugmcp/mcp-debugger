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
import type { AdapterPolicy, Breakpoint, DebugLanguage, IFileSystem, ILogger } from '@debugmcp/shared';
import type { ManagedSession } from '../session-store.js';
import { samePath } from './hit-verification.js';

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
  /** The id of the breakpoint holding `targetLine` when a move was blocked by a same-line collision (issue #1593). */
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
  targetLine: number;
  candidates?: number[];
}

/**
 * Re-resolve statement-anchored breakpoints against the current file
 * contents (fresh read — deliberately not the server's LineReader cache).
 * The breakpoint's current line doubles as the nearLine hint so duplicate
 * statements re-anchor to the nearest occurrence of where the breakpoint
 * last was. Anchors that no longer match keep their stale line and warn:
 * failing the restart would block the edit-relaunch loop, and dropping the
 * breakpoint would destroy user state (issue #271).
 *
 * On engines that keep one source breakpoint per file and line (issue #1593),
 * a move that would land on a line held by another breakpoint in the same file
 * is blocked rather than colliding or dropping either breakpoint: the blocked
 * breakpoint keeps its previous line and is reported in `stale` naming the
 * target line and conflicting breakpoint id. Swaps between two anchored
 * breakpoints still succeed cleanly.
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

  const moved: AnchorMove[] = [];
  const stale: AnchorStale[] = [];
  const pendingMoves: PendingAnchorMove[] = [];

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
      if (!lines) {
        stale.push({
          breakpointId: bp.id,
          file,
          line: bp.line,
          statement: bp.anchor.statement,
          reason: 'file unreadable',
        });
        continue;
      }
      const resolution = resolveStatement(lines, bp.anchor.statement, file, bp.line);
      if (resolution.ok) {
        if (resolution.line !== bp.line) {
          pendingMoves.push({
            bp,
            targetLine: resolution.line,
            ...(resolution.candidates !== undefined ? { candidates: resolution.candidates } : {}),
          });
        }
      } else {
        stale.push({
          breakpointId: bp.id,
          file,
          line: bp.line,
          statement: bp.anchor.statement,
          reason: 'statement not found',
        });
      }
    }
  }

  let approvedMoves = pendingMoves;
  if (pendingMoves.length > 0 && isOnePerLineEngine(session, ctx)) {
    approvedMoves = resolveOnePerLineCollisions(session.breakpoints, pendingMoves, stale, ctx.logger);
  }

  for (const m of approvedMoves) {
    moved.push({
      breakpointId: m.bp.id,
      file: m.bp.file,
      from: m.bp.line,
      to: m.targetLine,
      statement: m.bp.anchor.statement,
      // The bp's old line doubles as nearLine here, so the ambiguity
      // error can never fire on this path — a multi-match proximity
      // pick must be flagged instead of passing as unambiguous
      // (issue #379).
      ...(m.candidates !== undefined ? { candidates: m.candidates } : {}),
    });
    ctx.logger.info(
      `[SessionManager] Anchor re-resolved: breakpoint ${m.bp.id} moved ${m.bp.line} -> ${m.targetLine} ("${m.bp.anchor.statement}")`
    );
    m.bp.line = m.targetLine;
    m.bp.requestedLine = m.targetLine;
  }

  return { moved, stale };
}

/**
 * Filter candidate anchor moves for a one-breakpoint-per-line engine so no two
 * breakpoints in the same file end on the same line (issue #1593). Fixed
 * breakpoints (unanchored, unmatched, or staying put) keep their lines; if a
 * mover targets a fixed line or a line already claimed by an earlier mover, it
 * reverts to its previous line (becoming fixed there, which may block another
 * mover targeting that line in the next pass) and records a collision `stale`
 * entry naming the occupant. Pure swaps between movers succeed cleanly.
 */
function resolveOnePerLineCollisions(
  allBreakpoints: ReadonlyMap<string, Breakpoint>,
  pendingMoves: PendingAnchorMove[],
  stale: AnchorStale[],
  logger: ILogger
): PendingAnchorMove[] {
  // Partition all breakpoints into file-equivalence groups using `samePath`.
  const fileGroups: Breakpoint[][] = [];
  const groupOfBp = new Map<string, number>();
  for (const bp of allBreakpoints.values()) {
    let groupIdx = fileGroups.findIndex((group) => samePath(group[0].file, bp.file));
    if (groupIdx === -1) {
      groupIdx = fileGroups.length;
      fileGroups.push([]);
    }
    fileGroups[groupIdx].push(bp);
    groupOfBp.set(bp.id, groupIdx);
  }

  const surviving = new Set<PendingAnchorMove>(pendingMoves);
  const survivingIds = new Set<string>(pendingMoves.map((m) => m.bp.id));

  let changed = true;
  while (changed) {
    changed = false;
    // Build per-group fixed-line maps for all non-moving breakpoints.
    const fixedByGroup = fileGroups.map((group) => {
      const map = new Map<number, Breakpoint>();
      for (const bp of group) {
        if (!survivingIds.has(bp.id)) {
          map.set(bp.line, bp);
        }
      }
      return map;
    });
    const claimedByGroup = fileGroups.map(() => new Map<number, Breakpoint>());

    for (const move of [...surviving]) {
      const groupIdx = groupOfBp.get(move.bp.id)!;
      const conflict =
        fixedByGroup[groupIdx].get(move.targetLine) ??
        claimedByGroup[groupIdx].get(move.targetLine);
      if (conflict !== undefined) {
        surviving.delete(move);
        survivingIds.delete(move.bp.id);
        stale.push({
          breakpointId: move.bp.id,
          file: move.bp.file,
          line: move.bp.line,
          statement: move.bp.anchor.statement,
          targetLine: move.targetLine,
          conflictingBreakpointId: conflict.id,
          reason: `target line ${move.targetLine} is already held by breakpoint ${conflict.id} (this debug engine keeps one breakpoint per line)`,
        });
        logger.warn(
          `[SessionManager] Anchor move blocked: breakpoint ${move.bp.id} resolved to ${move.bp.file}:${move.targetLine}, ` +
          `already held by ${conflict.id}; kept at line ${move.bp.line}`
        );
        changed = true;
        break;
      }
      claimedByGroup[groupIdx].set(move.targetLine, move.bp);
    }
  }

  return pendingMoves.filter((m) => surviving.has(m));
}
