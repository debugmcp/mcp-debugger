/**
 * Debuggee output tool: get_output.
 */
import { isSessionTerminated, isTerminalSessionState } from '@debugmcp/shared';
import type { WithSessionId } from '../tool-validation.js';
import { OUTPUT_BUFFER_CAP, OutputRingBuffer } from '../../session/output-buffer.js';
import type { ToolContext, ToolHandler } from '../tool-context.js';
import { failureResult, jsonResult, type ToolResult } from '../tool-result.js';
import { redactionSummaryFromCount, runFactsFor } from './shared.js';
import { endedWithoutProgramTarget, NO_PROGRAM_TARGET_CONNECTED_MESSAGE } from '../../session/run-facts.js';

export async function handleGetOutput(ctx: ToolContext, args: WithSessionId): Promise<ToolResult> {
  // Deliberately no validateSession(): that rejects TERMINATED sessions, but
  // reading output after the program finished is the primary use case.
  // Output stays readable until close_debug_session removes the session.
  const session = ctx.sessionManager.getSession(args.sessionId);
  if (!session) {
    return failureResult(`Session not found: ${args.sessionId}`);
  }
  for (const name of ['since', 'limit', 'tail'] as const) {
    if (args[name] != null && !Number.isFinite(args[name])) {
      return failureResult(`${name} must be a finite number`);
    }
  }
  if (args.tail != null && args.tail < 1) {
    return failureResult('tail must be at least 1');
  }
  if (args.collapseRepeats != null && typeof args.collapseRepeats !== 'boolean') {
    return failureResult('collapseRepeats must be a boolean');
  }
  const since = Math.max(0, args.since ?? 0);
  const buffer = session.outputBuffer ?? new OutputRingBuffer(); // never launched
  const read = args.tail == null
    ? buffer.read(since, Math.min(args.limit ?? 100, OUTPUT_BUFFER_CAP), args.collapseRepeats ?? true)
    : buffer.readTail(args.tail, args.collapseRepeats ?? true);
  let cursorNote: string | undefined;
  if (args.tail != null) {
    if (args.since != null) cursorNote = 'since is ignored when tail is given.';
  } else if (since > read.nextSince) {
    const ended = isTerminalSessionState(session.state) || isSessionTerminated(session);
    if (read.newestSeq === undefined) {
      const advice = ended ? 'The run has ended with no captured output.'
        : session.outputBuffer ? 'Use since=0 to poll.' : 'Use since=0 after launch.';
      cursorNote = `since=${since} is past the empty buffer. ${advice}`;
    } else {
      const advice = ended
        ? 'The run has ended, so use since=0 for all retained entries or tail=N for the latest N.'
        : `Use since=${read.nextSince} for new output, since=0 for all retained entries or tail=N for the latest N.`;
      cursorNote = `since=${since} is past the newest entry (seq ${read.newestSeq}). ${advice}`;
    }
  }
  const redaction = redactionSummaryFromCount(read.masked ?? 0);
  // A child whose adapter delivers the tree's stdout and stderr on the
  // launch session only (js-debug, issue #1082): say where those are read
  // instead of answering as if the process printed nothing. What is listed
  // here is the debugger's own for that process (issue #1212).
  const outputOn = ctx.sessionManager.outputOnFor(args.sessionId);
  // The tree, as every tree answer lists it (issue #1212): a session's
  // logpoint lines are on the session that hit them, so a caller reading
  // one buffer is told in the same answer which other sessions exist.
  const children = ctx.sessionManager.treeChildrenOf(args.sessionId);
  const noTargetNote = endedWithoutProgramTarget(session.state, runFactsFor(ctx, args.sessionId))
    ? NO_PROGRAM_TARGET_CONNECTED_MESSAGE
    : undefined;
  const note = [outputOn ? outputOnNote(outputOn) : undefined, noTargetNote, cursorNote].filter(Boolean).join(' ');
  return jsonResult({
    success: true,
    sessionId: args.sessionId,
    entries: read.entries,
    ...(read.collapsedRuns ? { collapsedRuns: read.collapsedRuns } : {}),
    oldestSeq: read.oldestSeq,
    newestSeq: read.newestSeq,
    nextSince: read.nextSince,
    hasMore: read.hasMore,
    dropped: read.dropped,
    ...(redaction ? { redaction } : {}),
    ...(outputOn ? { outputOn } : {}),
    ...(note ? { note } : {}),
    ...(children ? { children } : {})
  });
}

/**
 * What a child answers with when its adapter attributes no program output
 * to it (js-debug, issue #1082): where what it writes can be read, and what
 * the entries of this answer are (issue #1212). Two cases, both said,
 * because the session cannot tell which one its process is: inherited
 * stdio lands on the launch session's buffer; a pipe (`fork` with
 * `silent: true`, `spawn` with `stdio: 'pipe'`) is read by the parent
 * process and by nobody else, the debugger included. The old sentence
 * said "on its launch session's buffer" for both, which was false for the
 * second.
 */
export function outputOnNote(outputOn: string): string {
  return `This adapter attributes no stdout or stderr to a child process: what this process writes to inherited stdio is on its launch session's buffer (session ${outputOn}), and what it writes to a pipe is read by its parent process only. The entries here are the debugger's own for this process: the lines of the logpoints it hit, and notices.`;
}

export const getOutputTool: ToolHandler = async (ctx, args) => {
  return await handleGetOutput(ctx, args as WithSessionId);
};
