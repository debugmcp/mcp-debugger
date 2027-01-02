/**
 * Breakpoint tools: set_breakpoint (function and line branches),
 * list_breakpoints, remove_breakpoint, clear_breakpoints.
 */
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { ContentAddressingNotSupportedError, DuplicateBreakpointOnLineError } from '../../errors/debug-errors.js';
import { attachChildBreakpointHint, buildAttachBreakpointScopeWarning } from '../../session/breakpoints/launch-warnings.js';
import { publicBreakpoint } from '../../session/breakpoints/logpoint-checks.js';
import { Breakpoint, FunctionBreakpoint, SessionState, isWithheldBreakpointMessage } from '@debugmcp/shared';
import {
  BP_ADDRESSING_ENV_KEY,
  getBpAddressingMode,
  supportsExpectedContent,
  supportsStatementAnchors
} from '../../utils/bp-addressing.js';
import type { FunctionBreakpointRemoval } from '../../session/session-manager-operations.js';
import type { ToolContext, ToolHandler } from '../tool-context.js';
import { requireSessionId, type WithSessionId } from '../tool-validation.js';
import { debuggerOffWhyFor, describeStaleBuild, isForeignAttach, readLineContext, runFactsFor, wordedLocality } from './shared.js';
import {
  endedWithoutProgramTarget,
  NO_PROGRAM_TARGET_CONNECTED_MESSAGE,
  NO_PROGRAM_TARGET_ENDED_SET_BREAKPOINT_WARNING
} from '../../session/run-facts.js';
import { failureResult, jsonResult, sessionErrorResultOrThrow, type ToolResult } from '../tool-result.js';

/**
 * The record's message for the response — unless it is the adapter's refusal
 * the sync warning already quotes (issue #754): a refused live re-send stamps
 * the answer on the record AND reports it, and the response says it once. A
 * record this call just created carries `messageOrigin: 'refusal'` exactly
 * when this call's re-send was refused.
 *
 * And only for a breakpoint that did not bind (issue #1144). `warning` is the
 * field for something to act on; a bind that succeeded describes itself in
 * `message` (a COBOL paragraph's "2000-COMPUTE (paragraph of HELLO) ->
 * hello.cob:42", CodeLLDB's "Resolved locations: 1"), and repeating that in
 * `warning` made every such breakpoint read as a problem.
 */
function messageBesideWarning(breakpoint: { message?: string; messageOrigin?: string; verified?: boolean }): string | undefined {
  if (breakpoint.verified) {
    return undefined;
  }
  return breakpoint.messageOrigin === 'refusal' ? undefined : breakpoint.message;
}

/**
 * The why beside an unverified answer while the session's launch runs with
 * the debugger off (issue #749). The request still went to the adapter and
 * its own answer is kept; a breakpoint it verified anyway needs no note.
 */
function debuggerOffNote(ctx: ToolContext, sessionId: string, verified: boolean): string | undefined {
  return verified ? undefined : debuggerOffWhyFor(ctx, sessionId);
}

export const setBreakpointTool: ToolHandler = async (ctx, args) => {
  const isFunctionBp = args.function !== undefined;
  if (!isFunctionBp && (!args.file || (args.line === undefined && args.statement === undefined))) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Missing required parameters');
  }

  // Addressing-mode gating (issue #271): reject params outside the
  // configured mode even though the schema omits them — a client
  // replaying a cached schema must not slip features into a
  // restricted server. Checked on the raw args so unknown params
  // are caught too.
  const bpMode = getBpAddressingMode(ctx.environment);
  if (args.expectedContent !== undefined && !supportsExpectedContent(bpMode)) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `expectedContent is disabled (${BP_ADDRESSING_ENV_KEY}=${bpMode}). Use plain line addressing.`
    );
  }
  if ((args.statement !== undefined || args.nearLine !== undefined) && !supportsStatementAnchors(bpMode)) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `statement addressing is disabled (${BP_ADDRESSING_ENV_KEY}=${bpMode}). Use line addressing.`
    );
  }
  if (isFunctionBp && !supportsStatementAnchors(bpMode)) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `function breakpoints are disabled (${BP_ADDRESSING_ENV_KEY}=${bpMode}). Use line addressing.`
    );
  }

  if (isFunctionBp) {
    return setFunctionBreakpointBranch(ctx, args as WithSessionId);
  }

  return setLineBreakpointBranch(ctx, args as WithSessionId);
};

/**
 * Function-breakpoint branch of set_breakpoint (the `function` parameter).
 */
// Module-private: callers must already have run setBreakpointTool's entry guard,
// which is what makes the `args as WithSessionId` narrowing sound.
async function setFunctionBreakpointBranch(ctx: ToolContext, args: WithSessionId): Promise<ToolResult> {
  // Function breakpoints are session-global symbols — no file,
  // no line, no content anchor, no logpoint, no suspend policy
  // (DAP FunctionBreakpoint supports name + condition only).
  if (args.file !== undefined) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams,
      'Function breakpoints are not file-scoped; omit file. The adapter resolves the symbol name across the whole program.');
  }
  if (args.line !== undefined || args.statement !== undefined ||
      args.expectedContent !== undefined || args.nearLine !== undefined) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams,
      'Provide function alone (optionally with condition) — it cannot be combined with line, statement, expectedContent, or nearLine.');
  }
  if (args.logMessage !== undefined) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams,
      'logMessage is not supported on function breakpoints (DAP has no logpoint form for them); use a line or statement breakpoint.');
  }
  if (args.suspendPolicy !== undefined) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams,
      'suspendPolicy is not supported on function breakpoints.');
  }

  try {
    const fnGate = ctx.validateFunctionBreakpointSupport(args.sessionId);
    const condGate = args.condition !== undefined
      ? await ctx.validateBreakpointCondition(args.sessionId, args.condition)
      : {};
    // The session layer owns the name (issue #559): the same resolution
    // remove_breakpoint uses, so a policy-certain rewrite (issue #467 — a
    // name the adapter can never bind as given, go bare 'main') is stored
    // and removable under one name, and the per-adapter advisory (issues
    // #303/#308 — rust bare 'main' -> CRT entry) rides along. Both are
    // reported in the warning; neither blocks the request.
    const { requestedName, effectiveName, normalized, hint: nameHint } =
      ctx.sessionManager.resolveFunctionBreakpointName(args.sessionId, args.function!);
    const { breakpoint, warning: syncWarning } = await ctx.setFunctionBreakpoint(
      args.sessionId, effectiveName, args.condition
    );
    const recordMessage = messageBesideWarning(breakpoint);

    ctx.logger.info('debug:breakpoint', {
      event: 'set',
      sessionId: args.sessionId,
      sessionName: ctx.getSessionName(args.sessionId),
      breakpointId: breakpoint.id,
      functionName: breakpoint.functionName,
      verified: breakpoint.verified,
      timestamp: Date.now()
    });

    const session = ctx.sessionManager.getSession(args.sessionId);
    const noTargetEndedWarning = endedWithoutProgramTarget(session?.state, runFactsFor(ctx, args.sessionId))
      ? NO_PROGRAM_TARGET_ENDED_SET_BREAKPOINT_WARNING
      : undefined;
    const warnings = [
      recordMessage, fnGate.warning, condGate.policyNote, normalized?.note, nameHint, syncWarning,
      debuggerOffNote(ctx, args.sessionId, breakpoint.verified), noTargetEndedWarning
    ].filter(Boolean);
    return jsonResult({
      success: breakpoint.verified || !isWithheldBreakpointMessage(breakpoint.message),
      breakpointId: breakpoint.id,
      // Disclosed only when a policy rewrite changed the name (issue #550);
      // an undefined value drops the key.
      requestedName: normalized ? requestedName : undefined,
      functionName: breakpoint.functionName,
      condition: breakpoint.condition,
      verified: breakpoint.verified,
      boundFile: breakpoint.boundFile,
      boundLine: breakpoint.boundLine,
      message: breakpoint.message || `Function breakpoint set on ${breakpoint.functionName}`,
      warning: warnings.length > 0 ? warnings.join('; ') : undefined
    });
  } catch (error) {
    return sessionErrorResultOrThrow(error);
  }
}

/**
 * Line / statement branch of set_breakpoint.
 */
// Module-private: see setFunctionBreakpointBranch — the entry guard has run.
async function setLineBreakpointBranch(ctx: ToolContext, args: WithSessionId): Promise<ToolResult> {
  try {
    // Logpoint gating (issue #235): hard error for known-unsupported
    // adapters; a warning when support is unknown pre-launch. A policy that
    // compiles logpoints itself also refuses a malformed message here (#853).
    const logPointGate = args.logMessage !== undefined
      ? await ctx.validateLogPointSupport(args.sessionId, args.logMessage, args.condition)
      : {};
    const condGate = args.logMessage === undefined && args.condition !== undefined
      ? await ctx.validateBreakpointCondition(args.sessionId, args.condition)
      : {};

    const { breakpoint, warning: syncWarning, contentAddressable } = await ctx.setBreakpoint({
      sessionId: args.sessionId,
      // Non-function path: the entry guard above ensures file is set
      file: args.file!,
      line: args.line,
      expectedContent: args.expectedContent,
      statement: args.statement,
      nearLine: args.nearLine,
      condition: args.condition,
      suspendPolicy: args.suspendPolicy,
      logMessage: args.logMessage
    });

    // Log breakpoint event
    ctx.logger.info('debug:breakpoint', {
      event: 'set',
      sessionId: args.sessionId,
      sessionName: ctx.getSessionName(args.sessionId),
      breakpointId: breakpoint.id,
      file: breakpoint.file,
      line: breakpoint.line,
      verified: breakpoint.verified,
      timestamp: Date.now()
    });

    // Try to get line context for the breakpoint — unless the session is an
    // attach whose target is not on this host (issue #899) or the source was
    // already determined to be non-addressable on this host (a class name, or
    // a local attach whose file is absent or unusable here): quoting host file
    // text would either read the wrong file or contradict the warning.
    const run = runFactsFor(ctx, args.sessionId);
    const hostFileIsForeign = run !== undefined && isForeignAttach(run);
    const skipLineContext = hostFileIsForeign || contentAddressable === false;
    // The build behind the echo (issue #938): when the adapter binds this
    // file through a compiled one that is older than it, the content and the
    // line are the newer source's, not the running code's. Say so. Both are
    // independent reads of the same file, overlapped.
    const [context, staleBuild] = await Promise.all([
      skipLineContext ? undefined : readLineContext(ctx, breakpoint.file, breakpoint.line, 'breakpoint'),
      describeStaleBuild(ctx, args.sessionId, breakpoint.file, 'breakpoint')
    ]);

    // Loud snapping (issue #271): if the adapter bound the
    // breakpoint to a different line than requested, say so
    // prominently instead of silently reporting the moved line.
    const snapped =
      breakpoint.requestedLine !== undefined &&
      breakpoint.line !== breakpoint.requestedLine;
    const snapWarning = snapped
      ? `Breakpoint moved by the debugger: requested line ${breakpoint.requestedLine}, bound to line ${breakpoint.line}${
          context ? `: \`${context.lineContent.trim()}\`` : ''
        }`
      : undefined;

    const recordMessage = messageBesideWarning(breakpoint);
    const shown = publicBreakpoint(breakpoint);
    // When a live run's session-layer check populated `shown.logMessageCheck`,
    // omit the server gate's policyNote from `warning` so the note is reported
    // once (in `logMessageCheck`), while any capability-unknown warning remains.
    const gatePolicyNote =
      shown.logMessageCheck !== undefined
        ? undefined
        : (logPointGate.policyNote ?? condGate.policyNote);
    const session = ctx.sessionManager.getSession(args.sessionId);
    const noTargetEndedWarning = endedWithoutProgramTarget(session?.state, run)
      ? NO_PROGRAM_TARGET_ENDED_SET_BREAKPOINT_WARNING
      : undefined;
    // The stale-build sentence follows a snap on purpose: a move onto an
    // unlikely line is the symptom, the old build its likely cause.
    const warnings = [
      recordMessage, logPointGate.capabilityWarning, gatePolicyNote, syncWarning, snapWarning, staleBuild,
      recordMessage === 'Unbound breakpoint' ? attachChildBreakpointHint(run) : undefined,
      debuggerOffNote(ctx, args.sessionId, breakpoint.verified), noTargetEndedWarning
    ].filter(Boolean);
    const result: ToolResult = jsonResult({
      success: breakpoint.verified || !isWithheldBreakpointMessage(breakpoint.message),
      breakpointId: breakpoint.id,
      file: breakpoint.file,
      line: breakpoint.line,
      requestedLine: breakpoint.requestedLine,
      boundFile: breakpoint.boundFile,
      boundLine: breakpoint.boundLine,
      anchor: breakpoint.anchor,
      content: context?.lineContent,
      verified: breakpoint.verified,
      logMessage: breakpoint.logMessage,
      // What the run's logpoint check found (issue #1334): the message the
      // adapter received when it is not the one written, and the check's
      // sentence when it has one. A message that runs as written adds nothing.
      logMessageSent: shown.logMessageSent,
      logMessageCheck: shown.logMessageCheck,
      message: snapWarning || breakpoint.message || `${breakpoint.logMessage !== undefined ? 'Logpoint' : 'Breakpoint'} set at ${breakpoint.file}:${breakpoint.line}`,
      // Warn on adapter validation messages, sync failures, snaps,
      // and unknown logpoint support
      warning: warnings.length > 0 ? warnings.join('; ') : undefined,
      // Include context if available
      context: context || undefined,
      ...(hostFileIsForeign
        ? {
            note:
              run && wordedLocality(run) === 'remote'
                ? 'content and context omitted: the target of this attach is not on the mcp-debugger host, so the host file is not the debuggee\'s source'
                : 'content and context omitted: the target host of this attach is not known, so the host file may not be the debuggee\'s source'
          }
        : {})
    });
    const contentEntry = Array.isArray(result.content) ? result.content[0] : undefined;
    const textContent = contentEntry && typeof (contentEntry as { text?: unknown }).text === 'string'
      ? (contentEntry as { text: string }).text
      : undefined;
    let parsedResponse: Record<string, unknown> | null = null;
    if (typeof textContent === 'string') {
      try {
        parsedResponse = JSON.parse(textContent) as Record<string, unknown>;
      } catch {
        parsedResponse = null;
      }
    }
    ctx.logger.info('tool:set_breakpoint:result', {
      sessionId: args.sessionId,
      response: parsedResponse
    });
    return result;
  } catch (error) {
    if (error instanceof DuplicateBreakpointOnLineError) {
      return failureResult(error.detail, { existingBreakpointId: error.existingBreakpointId });
    }
    if (error instanceof ContentAddressingNotSupportedError) {
      const session = ctx.sessionManager.getSession(error.sessionId);
      return failureResult(
        error.detail,
        session?.state !== undefined ? { state: session.state } : undefined
      );
    }
    return sessionErrorResultOrThrow(error);
  }
}

export const listBreakpointsTool: ToolHandler = async (ctx, args) => {
  requireSessionId(args);
  try {
    const breakpoints = ctx.listBreakpoints(args.sessionId, args.file);
    // Function breakpoints are session-global, so a file filter
    // deliberately excludes them (issue #271 phase 3).
    const functionBreakpoints = args.file === undefined
      ? ctx.sessionManager.listFunctionBreakpoints(args.sessionId)
      : [];
    // Per-breakpoint records carry the adapter's own answers; the one reason
    // the unverified ones cannot bind right now goes on the response (issue
    // #749) — like set_breakpoint's note, a breakpoint the adapter verified
    // anyway is not contradicted.
    const anyUnverified =
      breakpoints.some((bp) => !bp.verified) || functionBreakpoints.some((bp) => !bp.verified);
    const session = ctx.sessionManager.getSession(args.sessionId);
    const run = runFactsFor(ctx, args.sessionId);
    const scopeWarning = breakpoints.length + functionBreakpoints.length > 0 &&
      (session?.state === SessionState.UNKNOWN || session?.state === SessionState.RUNNING || session?.state === SessionState.PAUSED)
      ? buildAttachBreakpointScopeWarning(run)
      : undefined;
    const noTargetWarning = anyUnverified && endedWithoutProgramTarget(session?.state, run)
      ? NO_PROGRAM_TARGET_CONNECTED_MESSAGE
      : undefined;
    const why = [debuggerOffNote(ctx, args.sessionId, !anyUnverified), scopeWarning, noTargetWarning].filter(Boolean).join(' ');
    return jsonResult({
      success: true,
      // The caller's logMessage, with logMessageSent beside it when the
      // adapter received another (issue #1334); never the record's bookkeeping.
      breakpoints: breakpoints.map(publicBreakpoint),
      count: breakpoints.length,
      ...(args.file === undefined
        ? { functionBreakpoints, functionCount: functionBreakpoints.length }
        : {}),
      ...(why ? { warning: why } : {})
    });
  } catch (error) {
    return sessionErrorResultOrThrow(error);
  }
};

export const removeBreakpointTool: ToolHandler = async (ctx, args) => {
  requireSessionId(args);
  if (!args.breakpointId && args.function === undefined && (!args.file || args.line === undefined)) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      'Provide breakpointId, function, or file and line together'
    );
  }
  try {
    let removed: Array<Breakpoint | FunctionBreakpoint>;
    let warning: string | undefined;
    // Function-addressed removal discloses names the way
    // set_breakpoint does: `functionName` is always the effective
    // name, `requestedName` appears only when a policy rewrite
    // changed it (issue #550).
    let functionDisclosure: { functionName: string; requestedName?: string } | undefined;
    if (!args.breakpointId && args.function !== undefined) {
      // One session-layer call (issue #559): it resolves the name the way
      // set_breakpoint does — so the name the caller supplied removes the
      // normalized record that was stored (issue #550), and the literal name
      // is matched too — deletes every match, and re-sends the surviving set
      // ONCE (setFunctionBreakpoints is replace-all for the session).
      const res = await ctx.sessionManager.removeFunctionBreakpointsByName(
        args.sessionId,
        args.function
      );
      if (res.removed.length === 0) {
        return functionRemovalNotFoundResult(res);
      }
      removed = res.removed;
      warning = res.warning;
      functionDisclosure = {
        functionName: res.functionName,
        requestedName: res.normalized ? res.requestedName : undefined
      };
    } else if (args.breakpointId) {
      const res = await ctx.removeBreakpoint(args.sessionId, args.breakpointId);
      removed = res.removed ? [res.removed] : [];
      warning = res.warning;
      if (removed.length === 0) {
        return failureResult(`No breakpoint found with id ${args.breakpointId}`);
      }
    } else {
      const res = await ctx.removeBreakpointsByLocation(args.sessionId, args.file!, args.line!);
      removed = res.removed;
      warning = res.warning;
      if (removed.length === 0) {
        return failureResult(`No breakpoint found at ${args.file}:${args.line}`);
      }
    }
    return jsonResult({
      success: true,
      removed: removed.map((record) => ('functionName' in record ? record : publicBreakpoint(record))),
      message: `Removed ${removed.length} breakpoint(s)`,
      ...(functionDisclosure ?? {}),
      warning
    });
  } catch (error) {
    return sessionErrorResultOrThrow(error);
  }
};

/**
 * The not-found payload for a function-addressed removal. `functionName` is
 * always the effective name and `requestedName` appears only when a policy
 * rewrite changed it (issue #550), the same disclosure the success payload
 * makes. `warning` carries the per-adapter name advisory set_breakpoint gives
 * (issues #303/#308), so a bare Go name that never matched learns the
 * package-qualified form it should use.
 */
function functionRemovalNotFoundResult(res: FunctionBreakpointRemoval): ToolResult {
  return failureResult(
    res.normalized
      ? `No function breakpoint found for ${res.requestedName} (normalized to ${res.functionName})`
      : `No function breakpoint found for ${res.functionName}`,
    {
      functionName: res.functionName,
      requestedName: res.normalized ? res.requestedName : undefined,
      warning: res.warning
    }
  );
}

export const clearBreakpointsTool: ToolHandler = async (ctx, args) => {
  requireSessionId(args);
  try {
    const res = await ctx.clearBreakpoints(args.sessionId, args.file);
    return jsonResult({
      success: true,
      cleared: res.cleared,
      files: res.files,
      message: `Cleared ${res.cleared} breakpoint(s)`,
      warning: res.warning
    });
  } catch (error) {
    return sessionErrorResultOrThrow(error);
  }
};
