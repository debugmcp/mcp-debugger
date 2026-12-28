/**
 * Debuggee output tool: get_output.
 */
import type { WithSessionId } from '../tool-validation.js';
import { OutputRingBuffer } from '../../session/output-buffer.js';
import type { ToolContext, ToolHandler } from '../tool-context.js';
import { failureResult, jsonResult, type ToolResult } from '../tool-result.js';
import { redactionSummary, runFactsFor } from './shared.js';
import { endedWithoutProgramTarget, NO_PROGRAM_TARGET_CONNECTED_MESSAGE } from '../../session/run-facts.js';

export async function handleGetOutput(ctx: ToolContext, args: WithSessionId): Promise<ToolResult> {
  // Deliberately no validateSession(): that rejects TERMINATED sessions, but
  // reading output after the program finished is the primary use case.
  // Output stays readable until close_debug_session removes the session.
  const session = ctx.sessionManager.getSession(args.sessionId);
  if (!session) {
    return failureResult(`Session not found: ${args.sessionId}`);
  }
  if (args.tail !== undefined && !Number.isFinite(args.tail)) {
    return failureResult('tail must be a finite number');
  }
  const since = Math.max(0, args.since ?? 0);
  const limit = Math.min(Math.max(1, Math.trunc(args.tail ?? args.limit ?? 100)), 1000);
  const buffer = session.outputBuffer ?? new OutputRingBuffer(); // never launched
  const read = args.tail === undefined ? buffer.read(since, limit) : buffer.readTail(limit);
  let cursorNote: string | undefined;
  if (args.tail !== undefined) {
    if (args.since !== undefined) cursorNote = 'since is ignored when tail is given.';
  } else if (since > (read.newestSeq ?? 0)) {
    const end = read.newestSeq === undefined ? 'the end of the empty buffer' : `the newest entry (seq ${read.newestSeq})`;
    cursorNote = `since=${since} is past ${end} — use since=${read.nextSince} for new output or tail=N for the latest N entries.`;
  }
  const redaction = redactionSummary(read.entries);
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
    ...read,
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
