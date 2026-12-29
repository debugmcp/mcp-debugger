import { detachCompleted } from '../../session/endings/composer.js';
/**
 * Debuggee lifecycle tools: start_debugging, restart_debugging,
 * attach_to_process, detach_from_process, hot_reload.
 */
import type { ToolHandler } from '../tool-context.js';
import type { HotReloadArgs } from '@debugmcp/shared';
import { attachRequestFromArgs, childSessionRefusal, hoistAttachFootprint, hoistPausedChild, hoistProgramEnd, hoistStopLanding, hoistTreeFields, successWarning } from './shared.js';
import {
  assertPlainObjectArg,
  foldTestRunnerPreset,
  normalizeStartDebuggingArgs,
  requireSessionId,
  validateBreakOnExceptions
} from '../tool-validation.js';
import { jsonResult, prettyJsonResult, sessionErrorResultOrThrow } from '../tool-result.js';

export const startDebuggingTool: ToolHandler = async (ctx, args) => {
  const sessionId = args.sessionId!;
  const scriptPath = args.scriptPath!;

  // A child session has no launch of its own (issue #1081): refused by name
  // before the file check and the launch.
  const childRefusal = childSessionRefusal(ctx, sessionId, 'start_debugging');
  if (childRefusal) {
    return childRefusal;
  }

  try {
    assertPlainObjectArg(args.adapterLaunchConfig, 'adapterLaunchConfig');

    const intake = normalizeStartDebuggingArgs(
      args.dapLaunchArgs,
      args.breakOnExceptions,
      args as Record<string, unknown>
    );
    const debugResult = await ctx.startDebugging(
      sessionId,
      scriptPath,
      args.args,
      intake.dapLaunchArgs,
      args.dryRunSpawn,
      foldTestRunnerPreset(args.adapterLaunchConfig, args.testRunner, args.testTarget),
      validateBreakOnExceptions(intake.breakOnExceptions)
    );
    const responsePayload: Record<string, unknown> = {
      success: debugResult.success,
      state: debugResult.state,
      message: debugResult.error ? debugResult.error : debugResult.data?.message || `Operation status for ${scriptPath}`,
    };
    if (debugResult.data) {
      responsePayload.data = debugResult.data;
    }
    // `pending` is part of the public tool-result contract, as for the step
    // tools (issue #144) and attach_to_process (issue #598): a launch answered
    // while the program still runs — it did not stop within the launch's
    // short hold (issues #815, #823) — is visible at the top level.
    if (debugResult.data?.pending) {
      responsePayload.pending = true;
    }
    // Top-level warning join (set_breakpoint pattern): intake
    // normalization notes (issue #305) plus any session-manager
    // warning (unbound function breakpoints, issue #308).
    const dataWarning = debugResult.data?.warning;
    const startWarnings = [...intake.warnings, dataWarning].filter((w): w is string => Boolean(w));
    if (debugResult.success && startWarnings.length > 0) {
      responsePayload.warning = startWarnings.map((w, i) => (i < startWarnings.length - 1 ? w.replace(/\.$/, '') : w)).join('; ');
    }
    // Where the launch stopped (issue #951), the way wait_for_stop answers a
    // stop: location, threadId and note beside state, the source line, and
    // the stale-build sentence when the artefact the launch runs is older
    // than the source (issue #950). Nothing for a launch that answered
    // running or that ended: the session layer gave those no location.
    await hoistStopLanding(ctx, responsePayload, debugResult.data, sessionId, 'launch result');
    hoistProgramEnd(responsePayload, debugResult.data);
    // The session tree (issue #1081): children adopted during the hold, what
    // a relaunch closed, what ran undebugged.
    hoistTreeFields(responsePayload, debugResult.data);
    await hoistPausedChild(ctx, responsePayload, debugResult.data, 'launch child result');
    return jsonResult(responsePayload);
  } catch (error) {
    return sessionErrorResultOrThrow(error, { state: 'stopped' });
  }
};

export const restartDebuggingTool: ToolHandler = async (ctx, args) => {
  requireSessionId(args);
  // A child session has no launch to replay (issue #1081).
  const childRefusal = childSessionRefusal(ctx, args.sessionId, 'restart_debugging');
  if (childRefusal) {
    return childRefusal;
  }
  try {
    const debugResult = await ctx.restartDebugging(args.sessionId);
    const responsePayload: Record<string, unknown> = {
      success: debugResult.success,
      state: debugResult.state,
      message: debugResult.error
        ? debugResult.error
        : debugResult.data?.message || 'Debugging restarted',
    };
    if (debugResult.error) {
      responsePayload.error = debugResult.error;
    }
    if (debugResult.data) {
      responsePayload.data = debugResult.data;
      // Surface the merged restart warning (stale anchors and/or
      // unbound function breakpoints) at the top level too —
      // same discoverability as set_breakpoint/start_debugging.
      const restartWarning = successWarning(debugResult);
      if (restartWarning) {
        responsePayload.warning = restartWarning;
      }
      // A relaunch that is still running when the hold elapses (issues
      // #815, #823): same top-level pending as start_debugging.
      if (debugResult.data.pending) {
        responsePayload.pending = true;
      }
      // And the same landing when it stopped (issue #951).
      await hoistStopLanding(ctx, responsePayload, debugResult.data, args.sessionId, 'restart result');
      hoistProgramEnd(responsePayload, debugResult.data);
      hoistTreeFields(responsePayload, debugResult.data);
      await hoistPausedChild(ctx, responsePayload, debugResult.data, 'restart child result');
    }
    return jsonResult(responsePayload);
  } catch (error) {
    return sessionErrorResultOrThrow(error);
  }
};

export const attachToProcessTool: ToolHandler = async (ctx, args) => {
  requireSessionId(args);
  // A child session is already attached, by its parent (issue #1081).
  const childRefusal = childSessionRefusal(ctx, args.sessionId, 'attach_to_process');
  if (childRefusal) {
    return childRefusal;
  }

  try {
    assertPlainObjectArg(args.adapterConfig, 'adapterConfig');

    ctx.logger.info('Attach to process requested', {
      sessionId: args.sessionId,
      port: args.port,
      host: args.host,
      processId: args.processId
    });

    const attachResult = await ctx.sessionManager.attachToProcess(args.sessionId, attachRequestFromArgs(args));

    const responsePayload: Record<string, unknown> = {
      success: attachResult.success,
      state: attachResult.state,
      message: attachResult.error ||
        attachResult.data?.message ||
        'Attach operation completed'
    };

    // `pending` is part of the public tool-result contract, not merely an
    // implementation detail in the structured data bag. A post-attach pause
    // that has not observed its stopped event yet must therefore be visible
    // to clients at the top level (issue #598).
    if (attachResult.data?.pending) {
      responsePayload.pending = true;
    }

    if (attachResult.data) {
      responsePayload.data = attachResult.data;
      // Surface the dropped-adapterConfig-keys warning (issue
      // #450) at the top level too — same discoverability as
      // set_breakpoint/start_debugging/restart_debugging.
      const warning = successWarning(attachResult);
      if (warning) {
        responsePayload.warning = warning;
      }
    }
    // Landing parity with every other stop answer (issues #904/#982):
    // location, threadId, note, snapshot, the source line and the
    // stale-build sentence — not just the note (issue #900's shape).
    await hoistStopLanding(ctx, responsePayload, attachResult.data, args.sessionId!, 'attach result');
    // What the attach left in the target (issue #1261), on success and failure.
    await hoistAttachFootprint(responsePayload, attachResult.data?.attachFootprint, 'attach');

    return jsonResult(responsePayload);
  } catch (error) {
    return sessionErrorResultOrThrow(error, { state: 'stopped' });
  }
};

export const detachFromProcessTool: ToolHandler = async (ctx, args) => {
  requireSessionId(args);
  // A child session ends through close_debug_session, not a detach of its
  // own (issue #1081).
  const childRefusal = childSessionRefusal(ctx, args.sessionId, 'detach_from_process');
  if (childRefusal) {
    return childRefusal;
  }

  try {
    ctx.logger.info('Detach from process requested', {
      sessionId: args.sessionId,
      terminateProcess: args.terminateProcess
    });

    const detachResult = await ctx.sessionManager.detachFromProcess(
      args.sessionId,
      args.terminateProcess ?? false
    );

    const responsePayload: Record<string, unknown> = {
      success: detachResult.success,
      state: detachResult.state,
      message: detachResult.error ||
        detachResult.data?.message ||
        detachCompleted
    };

    if (detachResult.data) {
      responsePayload.data = detachResult.data;
      // The children a detach released, or a terminating detach closed (issue #1081).
      hoistTreeFields(responsePayload, detachResult.data);
      hoistProgramEnd(responsePayload, detachResult.data);
      // Policy explanation of target changes that outlive the detach (#1288).
      if (detachResult.data.note) responsePayload.note = detachResult.data.note;
      // What became of the process, as observed (issue #1148), beside the
      // message the way close_debug_session carries it.
      if (detachResult.data.released) responsePayload.released = true;
      if (detachResult.data.processEnded) responsePayload.processEnded = true;
      if (detachResult.data.warning !== undefined) responsePayload.warning = detachResult.data.warning;
      // What the attach left in the target, as seen now (issue #1261).
      await hoistAttachFootprint(responsePayload, detachResult.data.attachFootprint, 'end');
    }

    return jsonResult(responsePayload);
  } catch (error) {
    return sessionErrorResultOrThrow(error, { state: 'stopped' });
  }
};

/** The deprecation `redefine_classes` callers are told about (issue #876). */
const REDEFINE_CLASSES_ALIAS_WARNING =
  'redefine_classes is a deprecated alias of hot_reload and is removed at 1.0: call hot_reload with the same arguments';

export const hotReloadTool: ToolHandler = async (ctx, args, toolName) => {
  requireSessionId(args);
  try {
    const request: HotReloadArgs = {
      ...(args.classesDir !== undefined ? { classesDir: args.classesDir } : {}),
      ...(args.sinceTimestamp !== undefined ? { sinceTimestamp: args.sinceTimestamp } : {}),
    };
    const result = await ctx.sessionManager.hotReload(args.sessionId as string, request, args.timeout);
    const payload: Record<string, unknown> = { ...result };
    if (toolName === 'redefine_classes') {
      payload.warning = result.warning ? `${result.warning}; ${REDEFINE_CLASSES_ALIAS_WARNING}` : REDEFINE_CLASSES_ALIAS_WARNING;
    }
    return prettyJsonResult(payload);
  } catch (error) {
    return sessionErrorResultOrThrow(error, { state: 'stopped' });
  }
};
