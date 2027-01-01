/**
 * Execution control tools: step_over / step_into / step_out (one handler
 * keyed by toolName), continue_execution, wait_for_stop, pause_execution,
 * list_threads.
 */
import { isTerminalSessionState, NO_DEBUG_TARGET_MARKER, SessionState } from '@debugmcp/shared';
import { bindStop } from '../../session/inspection/bound-stop-reader.js';
import { publishRecord, stopPublication, unreadStop } from '../../session/inspection/arrival.js';
import { SessionNotFoundError, SessionTerminatedError } from '../../errors/debug-errors.js';
import type { ToolContext, ToolHandler } from '../tool-context.js';
import type { DebugResult, StepResultData } from '../../session/session-manager-core.js';
import { requireSessionId } from '../tool-validation.js';
import { ErrorMessages } from '../../utils/error-messages.js';
import { appendNote, emittableStopInfo, formatNoDebugTargetError, hoistProgramEnd, hoistStopLanding, hoistTreeFields, runFactsFor } from './shared.js';
import { endedWithoutProgramTarget, NO_PROGRAM_TARGET_CONNECTED_MESSAGE } from '../../session/run-facts.js';
import {
  failureResult,
  jsonResult,
  rethrowAsMcpError,
  sessionErrorToResult,
  type ToolResult
} from '../tool-result.js';

export const stepTool: ToolHandler = async (ctx, args, toolName) => {
  requireSessionId(args);

  try {
    let stepResult: DebugResult<StepResultData>;
    if (toolName === 'step_over') {
      stepResult = await ctx.stepOver(args.sessionId);
    } else if (toolName === 'step_into') {
      stepResult = await ctx.stepInto(args.sessionId);
    } else {
      stepResult = await ctx.stepOut(args.sessionId);
    }

    const stepType = toolName.replace('step_', '').replace('_', ' ');

    // The controller's failure verdict is data, not an exception: surface the
    // reason and the state it observed together (issue #638 — the facade used
    // to throw here and only the message string survived).
    if (!stepResult.success) {
      const error = formatNoDebugTargetError(
        ctx,
        args.sessionId,
        stepResult.error ?? `Failed to step ${stepType}`,
        stepResult.state
      );
      return failureResult(error, { state: stepResult.state });
    }

    // Build response with location and line context if available
    const resultData = stepResult.data;
    const response: Record<string, unknown> = {
      success: true,
      message: `Stepped ${stepType}`,
      state: stepResult.state
    };

    // A pending step means the program is still executing (e.g. stepping
    // over a long-running call); report that truthfully instead of "Stepped".
    if (resultData?.pending) {
      response.pending = true;
      if (resultData.message) {
        response.message = resultData.message;
      }
    } else if (isTerminalSessionState(stepResult.state) && resultData?.message) {
      // A step the debuggee did not survive completes with "Step completed as
      // session terminated./exited." and no `pending` marker. Gated on the
      // terminal states rather than a blanket `??` so the ordinary stop keeps
      // its "Stepped over" wording — but leaving it hard-coded here made
      // `state` the only clue that the program is gone (issue #574). ERROR
      // belongs here as much as STOPPED: the core maps an unexpected adapter
      // exit (non-zero, or no code at all) to ERROR, so a step that died with
      // the proxy lands there rather than in STOPPED.
      response.message = resultData.message;
    } else if (resultData?.message) {
      // The controller owns the step wording (issue #678 review): 'Stepped
      // over' for an ordinary stop, or its disclosure when the stop that
      // ended the step was not the step. The default above covers a result
      // that carries no message.
      response.message = resultData.message;
    }
    if (resultData?.stopReason) {
      // The stop that ended the step was not the step (issue #678): name it.
      response.stopReason = resultData.stopReason;
      if (resultData.rawStopReason) {
        response.rawStopReason = resultData.rawStopReason;
      }
    }
    if (resultData?.lastStop) {
      // The stop record when a non-step stop ended the step (issue #1614):
      // same redacted shape as wait_for_stop and continue_execution.
      response.lastStop = resultData.lastStop;
    }
    // A step whose debuggee exited before pausing carries the recorded exit
    // code (issue #1177) and, on a non-zero exit, outputTail (issue #1254).
    hoistProgramEnd(response, resultData);

    // Where the step landed (issues #904, #938): the shape every stop answer has.
    await hoistStopLanding(ctx, response, resultData, args.sessionId, 'step result');

    return jsonResult(response);
  } catch (error) {
    // Typed session errors and other expected Errors (like "Failed to step
    // over") both report as {success: false}; only non-Error throws escape.
    const state = ctx.sessionManager.getSession(args.sessionId)?.state;
    const sessionResult = sessionErrorToResult(error, state ? { state } : undefined);
    if (sessionResult) {
      return sessionResult;
    }
    if (error instanceof Error) {
      return failureResult(
        formatNoDebugTargetError(ctx, args.sessionId, error.message, state),
        state && (isTerminalSessionState(state) || error.message.includes(NO_DEBUG_TARGET_MARKER))
          ? { state }
          : undefined
      );
    }
    throw error;
  }
};

export const continueExecutionTool: ToolHandler = async (ctx, args) => {
  requireSessionId(args);

  try {
    const continueResult = await ctx.continueExecution(args.sessionId);
    if (!continueResult.success) {
      const error = formatNoDebugTargetError(
        ctx,
        args.sessionId,
        continueResult.error ?? 'Failed to continue execution',
        continueResult.state
      );
      return failureResult(error, { state: continueResult.state });
    }
    const note = continueResult.data?.message;
    const acknowledged = (state: DebugResult['state']) =>
      jsonResult({ success: true, message: state === SessionState.UNKNOWN
        ? 'Continue acknowledged, state unknown' : 'Continued execution', state, ...(note && { note }) });
    if (continueResult.state !== SessionState.PAUSED) {
      return acknowledged(continueResult.state);
    }

    // A paused root is selected synchronously by waitForStop. Never start a
    // wait for a future stop if another caller has already resumed it.
    const readSession = () => {
      const current = ctx.sessionManager.getSession(args.sessionId);
      if (!current) throw new SessionNotFoundError(args.sessionId);
      return current;
    };
    const session = readSession();
    if (session.state !== SessionState.PAUSED) {
      return acknowledged(session.state);
    }
    const stop = session.lastStop;
    const resumed = 'Continued execution and paused again';
    let response: Record<string, unknown> | undefined;
    try {
      const landing = await ctx.waitForStop(args.sessionId);
      const data = landing.data;
      if (landing.success && !data?.lastStop && data?.message) {
        return jsonResult({ success: true, state: landing.state, message: data.message, sessionId: data.sessionId,
          ...(data.pending && { pending: true }) });
      }
      if (landing.success && landing.state === SessionState.PAUSED && data?.lastStop) {
        const sessionId = data.sessionId ?? args.sessionId;
        const message = data.message?.match(/^Paused\b/)
          ? resumed + data.message.slice('Paused'.length)
          : data.message ? `${resumed}. ${data.message}` : resumed;
        response = { success: true, state: landing.state, message, sessionId, lastStop: data.lastStop };
        hoistTreeFields(response, data);
        await hoistStopLanding(ctx, response, data, sessionId, 'continue_execution result');
        appendNote(response, note);
      }
    } catch (error) {
      ctx.logger.debug('Could not read the stop after continue', { error });
    }
    const current = readSession();
    if (current.state !== SessionState.PAUSED) {
      return acknowledged(current.state);
    }
    const replaced = current !== session || current.lastStop !== stop;
    if (response && (!replaced || stopPublication.getStore()?.stop === current.lastStop)) return jsonResult(response);

    // The resume succeeded even if inspection failed. Bind the current
    // event afresh, without any of the attempted landing's reads.
    const record = bindStop({ getSession: readSession, descendantsOf: () => [] }, current.id, current);
    const published = record && publishRecord(record, current);
    if (!published) {
      return jsonResult({ success: true, state: current.state, message: unreadStop });
    }
    return jsonResult({
      success: true, state: current.state,
      ...(note && { note }),
      message: replaced ? `${resumed}. A newer stop arrived and wait_for_stop describes it.` : resumed,
      sessionId: current.id,
      lastStop: emittableStopInfo(ctx, published)
    });
  } catch (error) {
    // Same contract as the step tools: typed session errors and other
    // expected Errors report as {success: false}; non-Errors escape.
    const state = ctx.sessionManager.getSession(args.sessionId)?.state;
    const noProgramTarget =
      error instanceof SessionTerminatedError &&
      endedWithoutProgramTarget(state, runFactsFor(ctx, args.sessionId));
    const sessionResult = sessionErrorToResult(error, {
      ...(state ? { state } : {}),
      ...(noProgramTarget ? { message: NO_PROGRAM_TARGET_CONNECTED_MESSAGE } : {})
    });
    if (sessionResult) {
      return sessionResult;
    }
    if (error instanceof Error) {
      return failureResult(
        formatNoDebugTargetError(ctx, args.sessionId, error.message, state),
        state && (isTerminalSessionState(state) || error.message.includes(NO_DEBUG_TARGET_MARKER))
          ? { state }
          : undefined
      );
    }
    throw error;
  }
};

/**
 * wait_for_stop (issue #849): the session layer's answer, flattened the way
 * the step tools flatten theirs — `pending` at the top level, the stop record
 * and location beside the state, and the source line when it can be read.
 */
export const waitForStopTool: ToolHandler = async (ctx, args, _toolName, extra) => {
  requireSessionId(args);

  // A wait in flight protects the tree from idle expiry like every other call
  // naming it: the dispatch holds it for the call (issues #1025 step 2, #1127).
  try {
    const waitResult = await ctx.waitForStop(args.sessionId, args.timeout, extra?.signal);
    if (!waitResult.success) {
      return failureResult(waitResult.error ?? 'Failed to wait for a stop', { state: waitResult.state });
    }

    const data = waitResult.data;
    const response: Record<string, unknown> = {
      success: true,
      state: waitResult.state
    };
    if (data?.pending) {
      response.pending = true;
    }
    if (data?.message) {
      response.message = data.message;
    }
    // The session this answer is about (issue #1081): the one asked for, or
    // the descendant the tree-aware wait selected — inspect with this id.
    if (data?.sessionId) {
      response.sessionId = data.sessionId;
    }
    if (data?.lastStop) {
      response.lastStop = data.lastStop;
    }
    hoistProgramEnd(response, data);
    if (data?.warning) response.warning = data.warning;
    // The landing (issues #904, #938), as for pause_execution and the step
    // tools — read for the selected session, whose stop this is.
    await hoistStopLanding(ctx, response, data, data?.sessionId ?? args.sessionId, 'wait_for_stop result');
    hoistTreeFields(response, data);
    // What the adapter read into the program's end (issue #877: e.g. availableDevices)
    // lands beside the message under the policy's own keys, after everything the answer
    // says for itself: a key the answer already has — the landing's included — wins, the
    // same rule as the launch summary and the session listing.
    for (const [key, value] of Object.entries(data?.programEnd?.data ?? {})) {
      if (!(key in response)) {
        response[key] = value;
      }
    }
    return jsonResult(response);
  } catch (error) {
    // Same contract as the step tools: typed session errors and other
    // expected Errors report as {success: false}; non-Errors escape.
    const sessionResult = sessionErrorToResult(error);
    if (sessionResult) {
      return sessionResult;
    }
    if (error instanceof Error) {
      return failureResult(error.message);
    }
    throw error;
  }
};

export async function handlePause(ctx: ToolContext, args: { sessionId: string; threadId?: number }): Promise<ToolResult> {
  try {
    ctx.validateSession(args.sessionId);
    const result = await ctx.sessionManager.pause(args.sessionId, args.threadId);
    if (!result.success) {
      return jsonResult(
        result.error
          ? { ...result, error: formatNoDebugTargetError(ctx, args.sessionId, result.error, result.state) }
          : result
      );
    }
    // The shape the step tools and wait_for_stop answer with (issue #906):
    // what a caller branches on — pending, the stop reason, where it landed
    // and the note about it — at the top level, with the controller's own
    // data kept whole beneath for the callers that read it there.
    const data = result.data;
    const response: Record<string, unknown> = { ...result };
    if (data?.message) {
      response.message = data.message;
    }
    if (data?.pending) {
      response.pending = true;
    }
    if (data?.stopReason) {
      response.stopReason = data.stopReason;
      if (data.rawStopReason) {
        response.rawStopReason = data.rawStopReason;
      }
    }
    await hoistStopLanding(ctx, response, data, args.sessionId, 'pause result');
    return jsonResult(response);
  } catch (error) {
    ctx.logger.error('Failed to pause execution', { error });
    const state = ctx.sessionManager.getSession(args.sessionId)?.state;
    return sessionErrorToResult(error, state ? { state } : undefined) ??
      rethrowAsMcpError(error, 'Failed to pause execution');
  }
}

export const pauseExecutionTool: ToolHandler = async (ctx, args) => {
  return await handlePause(ctx, args as { sessionId: string; threadId?: number });
};

export async function handleListThreads(ctx: ToolContext, args: { sessionId: string }): Promise<ToolResult> {
  try {
    ctx.validateSession(args.sessionId);
    // The list holds only threads; a placeholder the engine answered while
    // the program runs was removed where its answer arrived (issue #1643),
    // and the note says what the debugger returned instead.
    const { threads, unlisted } = await ctx.sessionManager.listThreads(args.sessionId);
    return jsonResult({ success: true, threads, ...(unlisted ? { note: ErrorMessages.threadsUnlisted(unlisted) } : {}) });
  } catch (error) {
    ctx.logger.error('Failed to list threads', { error });
    const state = ctx.sessionManager.getSession(args.sessionId)?.state;
    const sessionResult = sessionErrorToResult(error, state ? { state } : undefined);
    if (sessionResult) {
      return sessionResult;
    }
    if (error instanceof Error && error.message.includes(NO_DEBUG_TARGET_MARKER)) {
      return failureResult(
        formatNoDebugTargetError(ctx, args.sessionId, error.message, state),
        state ? { state } : undefined
      );
    }
    return rethrowAsMcpError(error, 'Failed to list threads');
  }
}

export const listThreadsTool: ToolHandler = async (ctx, args) => {
  requireSessionId(args);
  return await handleListThreads(ctx, args);
};
