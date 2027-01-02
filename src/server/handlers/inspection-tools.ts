/**
 * Inspection tools: get_variables, get_stack_trace, get_scopes,
 * evaluate_expression, get_source_context, get_local_variables.
 */
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { NO_DEBUG_TARGET_MARKER, SessionState } from '@debugmcp/shared';
import { InspectionChanged } from '../../session/session-manager-data.js';
import { hasPausingBreakpoint } from '../../session/launch/launch-arming.js';
import { ErrorMessages } from '../../utils/error-messages.js';
import type { ToolContext, ToolHandler } from '../tool-context.js';
import { enforceExplicitNames, requireSessionId } from '../tool-validation.js';
import {
  debuggerOffWhyFor,
  describeStaleBuild,
  emittableStopInfo,
  endedSessionExtras,
  formatNoDebugTargetError,
  hasOpenableSourcePath,
  runFactsFor,
  variablePayloadExtras
} from './shared.js';
import {
  failureResult,
  jsonResult,
  rethrowAsMcpError,
  sessionErrorResultOrThrow,
  sessionErrorToResult,
  type ToolResult
} from '../tool-result.js';

function unknownInspection(ctx: ToolContext, sessionId?: string, empty?: Record<string, unknown>): ToolResult | undefined {
  if (!sessionId || ctx.sessionManager.getSession(sessionId)?.state !== SessionState.UNKNOWN) return;
  const note = 'Session not paused (state: unknown) - the last resume got no answer; whether the program is paused is unknown; call pause_execution or wait_for_stop';
  return empty ? jsonResult({ success: true, ...empty, state: SessionState.UNKNOWN, note })
    : failureResult(note, { state: SessionState.UNKNOWN });
}

function hasSessionBreakpoints(ctx: ToolContext, sessionId: string): boolean {
  const session = ctx.sessionManager.getSession(sessionId);
  return session ? hasPausingBreakpoint(session) : false;
}

/**
 * Two notes as one text: the first is given its full stop when it lacks one
 * (the locals anchor notes are clauses joined with '; ', a resolver note is a
 * finished sentence).
 */
function joinSentences(first: string | undefined, second: string): string {
  if (!first) {
    return second;
  }
  return `${/[.!?]$/.test(first) ? first : `${first}.`} ${second}`;
}

export const getVariablesTool: ToolHandler = async (ctx, args) => {
  const unknown = unknownInspection(ctx, args.sessionId, { variables: [], count: 0, variablesReference: args.scope });
  if (unknown) return unknown;
  const sessionId = args.sessionId!;
  const scope = args.scope!;
  enforceExplicitNames(ctx.environment, 'get_variables', args.names);

  try {
    const { variables, truncation, adapterError } = await ctx.getVariablesDetailed(sessionId, scope, args.names);
    // The adapter refused the read: a reference from an earlier stop, or a
    // frame that could not be read, is not an empty scope (issue #1295).
    if (adapterError !== undefined) {
      return failureResult(adapterError, { variablesReference: scope });
    }

    // Log variable inspection (truncate large values)
    const truncatedVars = variables.map(v => ({
      name: v.name,
      type: v.type,
      value: v.value.length > 200 ? v.value.substring(0, 200) + '... (truncated)' : v.value
    }));

    ctx.logger.info('debug:variables', {
      sessionId,
      sessionName: ctx.getSessionName(sessionId),
      variablesReference: scope,
      variableCount: variables.length,
      variables: truncatedVars.slice(0, 10), // Log first 10 variables
      timestamp: Date.now()
    });

    return jsonResult({ success: true, variables, count: variables.length, variablesReference: scope, ...variablePayloadExtras(variables, args.names, truncation) });
  } catch (error) {
    if (error instanceof InspectionChanged) {
      return jsonResult({ success: true, variables: [], count: 0, variablesReference: scope, state: error.state, note: error.message });
    }
    // Typed session errors report as {success: false}; anything else escapes.
    // An ended session says what that means and what to do next (issue #1141).
    return sessionErrorResultOrThrow(error, endedSessionExtras(ctx, error));
  }
};

export const getStackTraceTool: ToolHandler = async (ctx, args) => {
  const unknown = unknownInspection(ctx, args.sessionId, { stackFrames: [], count: 0, includeInternals: args.includeInternals ?? false });
  if (unknown) return unknown;
  requireSessionId(args);

  const failureDiagnostics = () =>
    ctx.sessionManager.getSession(args.sessionId)?.failureDiagnostics;

  try {
    // Default to false for cleaner output
    const includeInternals = args.includeInternals ?? false;
    const stackTrace = await ctx.getStackTrace(args.sessionId, includeInternals, args.threadId);
    const record = stackTrace.stopAtRead;
    const lastStop = record ? emittableStopInfo(ctx, record) : undefined;
    const payload: Record<string, unknown> = {
      success: true,
      ...(stackTrace.changedState && { state: stackTrace.changedState }),
      stackFrames: stackTrace.frames,
      count: stackTrace.frames.length,
      ...(typeof stackTrace.threadId === 'number' ? { threadId: stackTrace.threadId } : {}),
      includeInternals,
      stopReason: lastStop?.reason,
      lastStop,
      // No frame of the shown stack is program code (issue #904): a pause
      // between dispatches, a runtime thread no sibling could replace.
      ...(stackTrace.noProgramFrame ? { noProgramFrame: true } : {}),
      ...(stackTrace.frames.length === 0 && failureDiagnostics()
        ? { diagnostics: failureDiagnostics() }
        : {})
    };
    // Anything the result needs explaining (not paused, stack came
    // from a different thread, all threads frameless) plus the
    // issue #346 hidden-frames disclosure share the note field.
    const notes: string[] = [];
    if (stackTrace.note) {
      notes.push(stackTrace.note);
    }
    // The frame the debuggee is paused in was filtered as internal (issue
    // #672): say where the pause really is, and whether it was kept as
    // stackFrames[0]. The includeInternals advice below already covers how to
    // see everything.
    if (stackTrace.pausedFrame) {
      payload.pausedFrame = { ...stackTrace.pausedFrame.frame, kept: stackTrace.pausedFrame.kept };
      if (stackTrace.pausedFrameNote) {
        notes.push(stackTrace.pausedFrameNote);
      }
    }
    if (stackTrace.hiddenFrameCount > 0) {
      payload.hiddenFrames = stackTrace.hiddenFrameCount;
      // A kept frame with no source (a `<…>` label) has no scopes to offer.
      const keptHasSource = !(stackTrace.frames[0]?.file ?? '').startsWith('<');
      notes.push(stackTrace.allFramesInternal
        ? `All ${stackTrace.totalFrameCount} frames are internal/runtime frames; showing the top internal frame ${keptHasSource ? 'so scopes and evaluate still work' : 'although it has no source, so scopes may be empty'}. Pass includeInternals: true to see the full stack.`
        : `${stackTrace.hiddenFrameCount} internal frame(s) hidden — pass includeInternals: true to see them.`);
    }
    // No frame of the shown stack is program code and nothing was hidden to
    // say so (issue #904): a lone sourceless frame (an idle js-debug pause,
    // issue #900), or a Java stack its filter handed back whole. Every frame
    // is in this answer, so the sentence never points back at this tool
    // (issue #1141).
    //
    // And when frames were hidden but the ones listed have no source (issue
    // #1131: Rust's start-up shim after a step out of `main`): the hidden-frames
    // note above speaks only for the frames it hid, and already says how to
    // list them.
    if (stackTrace.noProgramFrame && stackTrace.frames[0] && (stackTrace.hiddenFrameCount === 0 || stackTrace.sourcelessFrames)) {
      notes.push(ErrorMessages.stopWithoutProgramFrame(stackTrace.threadId, stackTrace.totalFrameCount, stackTrace.frames[0], {
        hasBreakpoints: hasSessionBreakpoints(ctx, args.sessionId!),
        sourceless: stackTrace.sourcelessFrames
      }));
    }
    // Frames whose file is a label rather than an openable path (issue #655):
    // say so once, so an agent does not feed them to get_source_context. What
    // such a frame IS differs by debugger — a js-debug source map naming a
    // file the package did not ship, a CodeLLDB native frame without debug
    // info — so the adapter's policy supplies that sentence (issue #816); a
    // throwing hook costs only the sentence.
    const unresolvedFrames = stackTrace.frames.filter((frame) => frame.unresolvedSource);
    if (unresolvedFrames.length > 0) {
      notes.push(
        `${unresolvedFrames.length} frame(s) have no openable source path on this host (unresolvedSource: true) — their file is a label, not a path; do not pass it to get_source_context.`
      );
      let explanation: string | undefined;
      try {
        explanation = ctx.sessionManager
          .getSessionPolicy(args.sessionId)
          .describeUnresolvedSource?.({
            count: unresolvedFrames.length,
            files: unresolvedFrames.map((frame) => frame.file),
            attachMode: runFactsFor(ctx, args.sessionId)?.attached === true
          }) || undefined;
      } catch (error) {
        ctx.logger.debug(`[get_stack_trace ${args.sessionId}] unresolvedSource explanation failed:`, error);
      }
      if (explanation) {
        notes.push(explanation);
      }
    }
    // Whether the running code may be an older build than the source the top
    // frame was read from (issues #938/#950): the sentence the stop answers
    // carry, here on the tool the fast-program flow always calls (issue
    // #951). The top frame only, and only one with an openable path — a
    // `<…>` label, a relative spelling or an unresolvedSource frame names no
    // file on this host (the same rule the stop answers apply).
    const top = stackTrace.frames[0];
    if (top && !top.unresolvedSource && hasOpenableSourcePath(top.file)) {
      const staleBuild = await describeStaleBuild(ctx, args.sessionId, top.file, 'stack trace');
      if (staleBuild) {
        notes.push(staleBuild);
      }
    }
    if (notes.length > 0) {
      payload.note = notes.join(' ');
    }
    return jsonResult(payload);
  } catch (error) {
    const sessionResult = sessionErrorToResult(error);
    if (sessionResult) {
      // An ended session gets the sentence get_local_variables always gave
      // it, worded for what the session is (issue #1141).
      const diagnostics = failureDiagnostics();
      const ended = endedSessionExtras(ctx, error);
      return diagnostics || ended
        ? sessionErrorToResult(error, { ...(diagnostics ? { diagnostics } : {}), ...ended })!
        : sessionResult;
    }
    if (error instanceof Error && !(error instanceof ProtocolError)) {
      // DAP-level failures (e.g. "Child session not ready ...")
      // must surface as errors, not as an empty-but-successful
      // stack trace (issue #124).
      const diagnostics = failureDiagnostics();
      const state = error.message.includes(NO_DEBUG_TARGET_MARKER)
        ? ctx.sessionManager.getSession(args.sessionId)?.state
        : undefined;
      const extras = {
        ...(state ? { state } : {}),
        ...(diagnostics ? { diagnostics } : {})
      };
      return failureResult(
        formatNoDebugTargetError(ctx, args.sessionId, error.message, state),
        Object.keys(extras).length > 0 ? extras : undefined
      );
    }
    // Re-throw unexpected errors
    throw error;
  }
};

export const getScopesTool: ToolHandler = async (ctx, args) => {
  const unknown = unknownInspection(ctx, args.sessionId, { scopes: [] });
  if (unknown) return unknown;
  const sessionId = args.sessionId!;
  const frameId = args.frameId!;

  try {
    const { scopes, adapterError } = await ctx.getScopesDetailed(sessionId, frameId);
    // The adapter refused the read: a frame id from an earlier stop is not a
    // frame without scopes (issue #1295). A successful empty answer stays one.
    if (adapterError !== undefined) {
      return failureResult(adapterError, { frameId });
    }
    return jsonResult({ success: true, scopes });
  } catch (error) {
    if (error instanceof InspectionChanged) {
      return jsonResult({ success: true, scopes: [], state: error.state, note: error.message });
    }
    // Typed session errors report as {success: false}; anything else escapes.
    return sessionErrorResultOrThrow(error, endedSessionExtras(ctx, error));
  }
};

export async function handleEvaluateExpression(ctx: ToolContext, args: { sessionId: string, expression: string, frameId?: number, timeout?: number }): Promise<ToolResult> {
  try {
    // Validate session
    ctx.validateSession(args.sessionId);

    // Check expression length (sanity check)
    if (args.expression.length > 10240) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Expression too long (max 10KB)');
    }

    // Call SessionManager's evaluateExpression method (no context is passed here;
    // the adapter policy chooses the DAP evaluate context)
    const result = await ctx.sessionManager.evaluateExpression(
      args.sessionId,
      args.expression,
      args.frameId,
      // Context is chosen by the adapter policy inside SessionManager
      args.timeout
    );

    // Log for audit trail
    ctx.logger.info('tool:evaluate_expression', {
      sessionId: args.sessionId,
      sessionName: ctx.getSessionName(args.sessionId),
      expression: args.expression.substring(0, 100), // Truncate for logging
      success: result.success,
      hasResult: !!result.result,
      timestamp: Date.now()
    });

    // Return formatted response
    if (!result.success && result.error?.includes(NO_DEBUG_TARGET_MARKER)) {
      const state = ctx.sessionManager.getSession(args.sessionId)?.state;
      return jsonResult({
        ...result,
        error: formatNoDebugTargetError(ctx, args.sessionId, result.error, state),
        ...(state ? { state } : {})
      });
    }
    return jsonResult(result);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);

    // Log the error
    ctx.logger.error('tool:evaluate_expression:error', {
      sessionId: args.sessionId,
      expression: args.expression.substring(0, 100),
      error: errorMessage,
      timestamp: Date.now()
    });

    return sessionErrorToResult(error, endedSessionExtras(ctx, error)) ??
      rethrowAsMcpError(error, 'Failed to evaluate expression');
  }
}

export const evaluateExpressionTool: ToolHandler = async (ctx, args) => {
  const unknown = unknownInspection(ctx, args.sessionId);
  if (unknown) return unknown;
  return await handleEvaluateExpression(ctx, args as { sessionId: string; expression: string; frameId?: number; timeout?: number });
};

export async function handleGetSourceContext(ctx: ToolContext, args: { sessionId: string, file: string, line: number, linesContext?: number }): Promise<ToolResult> {
  try {
    // Validate session
    ctx.validateSession(args.sessionId);

    if (!Number.isInteger(args.line) || args.line < 1) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'line must be a positive integer');
    }
    if (args.linesContext !== undefined && (!Number.isInteger(args.linesContext) || args.linesContext < 0)) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'linesContext must be a non-negative integer');
    }

    // Check file exists for immediate feedback
    const contextLines = args.linesContext ?? 5;
    const { fileCheck, context: lineContext, note } = await ctx.targetSourceFor(args.sessionId)
      .sourceContext(args.file, args.line, contextLines);
    if (!fileCheck.exists) {
      const error = ctx.fileNotFoundError('Source file', args.file, fileCheck);
      if (note) return failureResult(error.message, { file: args.file, line: args.line, note });
      throw error;
    }

    ctx.logger.info(`Source context requested for session: ${args.sessionId}, file: ${fileCheck.effectivePath}, line: ${args.line}`);

    if (!lineContext) {
      // File might be binary or unreadable
      return failureResult('Could not read source context. File may be binary or inaccessible.', {
        file: args.file,
        line: args.line,
        note
      });
    }
    if ('lineCount' in lineContext) {
      const { lineCount } = lineContext;
      return failureResult(
        `Line ${args.line} is out of range. The file has ${lineCount} ${lineCount === 1 ? 'line' : 'lines'}.`,
        { file: args.file, line: args.line, lineCount, note }
      );
    }

    // Log source context request
    ctx.logger.info('debug:source_context', {
      sessionId: args.sessionId,
      sessionName: ctx.getSessionName(args.sessionId),
      file: args.file,
      line: args.line,
      contextLines: contextLines,
      timestamp: Date.now()
    });

    return jsonResult({
      success: true,
      file: args.file,
      line: args.line,
      lineContent: lineContext.lineContent,
      surrounding: lineContext.surrounding,
      note,
      contextLines: contextLines
    });
  } catch (error) {
    ctx.logger.error('Failed to get source context', { error });
    return sessionErrorToResult(error) ??
      rethrowAsMcpError(error, 'Failed to get source context');
  }
}

export const getSourceContextTool: ToolHandler = async (ctx, args) => {
  return await handleGetSourceContext(ctx, args as { sessionId: string; file: string; line: number; linesContext?: number });
};

export async function handleGetLocalVariables(ctx: ToolContext, args: { sessionId: string; includeSpecial?: boolean; names?: string[] }): Promise<ToolResult> {
  enforceExplicitNames(ctx.environment, 'get_local_variables', args.names);
  try {
    // Validate session
    ctx.validateSession(args.sessionId);

    // Get local variables using the new convenience method
    const result = await ctx.getLocalVariables(
      args.sessionId,
      args.includeSpecial ?? false,
      args.names
    );

    // Log for debugging
    ctx.logger.info('tool:get_local_variables', {
      sessionId: args.sessionId,
      sessionName: ctx.getSessionName(args.sessionId),
      includeSpecial: args.includeSpecial ?? false,
      variableCount: result.variables.length,
      frame: result.frame,
      scopeName: result.scopeName,
      timestamp: Date.now()
    });

    // Format response
    const response: Record<string, unknown> = {
      success: true,
      variables: result.variables,
      count: result.variables.length
    };

    // Same three decorations get_variables carries, in this tool's own order:
    // the size-guard advisory (issues #356/#359) says explicitly that data was
    // cut and how to fetch the rest, instead of silently dropping it.
    const extras = variablePayloadExtras(result.variables, args.names, result.truncation);
    if (extras.redaction) {
      response.redaction = extras.redaction;
    }
    if (extras.truncation) {
      response.truncation = extras.truncation;
    }
    if (extras.notFound) {
      response.notFound = extras.notFound;
    }

    // Include frame information if available
    if (result.frame) {
      response.frame = result.frame;
    }

    // Include scope name if available
    if (result.scopeName) {
      response.scopeName = result.scopeName;
    }

    // The tool walked down past an empty runtime/stdlib top frame — say so,
    // since `frame` no longer names the top of the stack (issue #468).
    if (result.anchorNote) {
      response.note = result.anchorNote;
    }

    // No frame of the stack is program code (issue #1135): the variables are
    // real — the adapter reported them for `frame` — but they are a runtime
    // frame's, and the stop's own answer already said so. The flag is the
    // one get_stack_trace carries and the sentence the stop answer's; the last clause
    // names the frame the variables came from, which is not the stack's top
    // after a walk-down, and is left out when there is nothing shown to name.
    if (result.noProgramFrame) {
      const { threadId, frameCount, top, sourceless } = result.noProgramFrame;
      response.noProgramFrame = true;
      // A frame without source is not shown to be a runtime's (issue #1131):
      // say what is known about it.
      const whose = result.variables.length > 0 && result.frame
        ? ` The variables shown belong to '${result.frame.name}', ${sourceless ? 'a frame without source' : 'not to your program'}.`
        : '';
      response.note = joinSentences(
        result.anchorNote,
        ErrorMessages.stopWithoutProgramFrame(threadId, frameCount, top, { framesUnseen: frameCount > 1, sourceless, hasBreakpoints: hasSessionBreakpoints(ctx, args.sessionId!) }) + whose
      );
    }

    // Surface adapter warnings embedded in the scope name — e.g. Delve
    // reports "Locals (warning: optimized function)" when the debuggee was
    // built with optimizations, which typically means missing variables.
    const warningMatch = result.scopeName?.match(/\(warning:[^)]*\)/i);
    if (warningMatch) {
      response.warning =
        `The debug adapter reported the locals scope as "${result.scopeName}". ` +
        'This usually means the target was compiled with optimizations, so variables may be missing or unreadable. ' +
        'For Go, rebuild the binary with -gcflags="all=-N -l" (exec mode) or launch the .go source directly (debug mode).';
    }

    // Add helpful messages for edge cases
    if (result.variables.length === 0) {
      if (!result.frame) {
        // Distinguish "not paused" from "paused but the anchored thread has
        // no frames" — the latter used to claim the debugger may not be
        // paused while list_debug_sessions said paused (issue #465).
        const sessionState = ctx.sessionManager.getSession(args.sessionId)?.state;
        response.message = sessionState === SessionState.PAUSED
          ? 'The session is paused, but the anchored thread reported no stack frames.' +
            // The stack read's own note, when it has one, says why and what
            // helps under this adapter (issue #1132), and is in `note`. The
            // generic remedy is for a read that had nothing to say.
            (result.anchorNote
              ? ''
              : ' Try get_stack_trace with a threadId from list_threads, or continue_execution ' +
                'followed by pause_execution to re-anchor on a reportable thread.')
          // With the why, when the launch runs with the debugger off (issue #749).
          : ErrorMessages.noStackFramesNotPaused(debuggerOffWhyFor(ctx, args.sessionId));
      } else if (!result.scopeName) {
        response.message = 'No local scope found in the current frame.';
      } else {
        response.message = `The ${result.scopeName} scope is empty.`;
      }
    }

    return jsonResult(response);
  } catch (error) {
    if (error instanceof InspectionChanged) {
      return jsonResult({ success: true, variables: [], count: 0, state: error.state, note: error.message });
    }
    const errorMessage = error instanceof Error ? error.message : String(error);

    // Log the error
    ctx.logger.error('tool:get_local_variables:error', {
      sessionId: args.sessionId,
      error: errorMessage,
      timestamp: Date.now()
    });

    // Handle session state errors specifically. A terminated session is a
    // normal end state (e.g. a step_out ran the program to completion) —
    // explain that instead of implying misuse, in the words every inspection
    // tool uses for it (issue #1141).
    const extras = endedSessionExtras(ctx, error) ??
      { message: 'Cannot get local variables. The session must be paused at a breakpoint.' };
    const sessionResult = sessionErrorToResult(error, extras);
    if (sessionResult) {
      return sessionResult;
    }
    if (error instanceof Error && error.message.includes(NO_DEBUG_TARGET_MARKER)) {
      const state = ctx.sessionManager.getSession(args.sessionId)?.state;
      return failureResult(
        formatNoDebugTargetError(ctx, args.sessionId, error.message, state),
        state ? { state } : undefined
      );
    }
    return rethrowAsMcpError(error, 'Failed to get local variables');
  }
}

export const getLocalVariablesTool: ToolHandler = async (ctx, args) => {
  const unknown = unknownInspection(ctx, args.sessionId, { variables: [], count: 0 });
  if (unknown) return unknown;
  return await handleGetLocalVariables(ctx, args as { sessionId: string; includeSpecial?: boolean; names?: string[] });
};
