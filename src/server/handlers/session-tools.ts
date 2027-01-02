/**
 * Session lifecycle tools: create_debug_session, list_debug_sessions,
 * close_debug_session.
 */
import { readProxyLogTail } from '../../session/launch/proxy-failure-diagnostics.js';
import { closeAnswer } from '../../session/endings/composer.js';
import { DebugLanguage } from '@debugmcp/shared';
import { UnsupportedLanguageError } from '../../errors/debug-errors.js';
import { ErrorMessages } from '../../utils/error-messages.js';
import { checkLaunchToolchain } from '../../utils/language-availability.js';
import { isContainerRuntime } from '../../utils/container-path-utils.js';
import type { ToolContext, ToolHandler } from '../tool-context.js';
import { assertPlainObjectArg, requireSessionId } from '../tool-validation.js';
import { attachRequestFromArgs, carriesLastStop, emittableStopInfo, hoistAttachFootprint, hoistStopLanding, successWarning } from './shared.js';
import { resolveAttachAddress } from '../../session/attach/attach-addressing.js';
import { failureResult, jsonResult, rethrowAsMcpError, type ToolResult } from '../tool-result.js';

function loggedError(error: unknown) {
  return error instanceof Error ? { message: error.message, stack: error.stack } : String(error);
}

function inlineAttachFailure(reason: string | undefined, remaining: { id: string; state: string } | undefined): string {
  const text = reason?.trim() || 'Attach failed';
  const sentence = /[.!?]$/.test(text) ? text : text + '.';
  return sentence + (remaining
    ? ` Session ${remaining.id} still exists in state ${remaining.state}. Use close_debug_session to close it.`
    : ' No session remains: a retry is a new create_debug_session call.');
}

export const createDebugSessionTool: ToolHandler = async (ctx, args, _toolName, extra) => {
  // Validate before creating the session so a bad argument does
  // not leave an orphan session behind (issue #336).
  assertPlainObjectArg(args.adapterConfig, 'adapterConfig');
  // Ensure requested language is among dynamically supported ones
  const supported = await ctx.getSupportedLanguagesAsync();
  const lang = (args.language || DebugLanguage.PYTHON) as DebugLanguage;
  const requested = lang as unknown as string;
  // Reads MCP_CONTAINER live rather than through the IEnvironment in scope: the
  // gating tests stub it with `vi.stubEnv` after a ProcessEnvironment has already
  // snapshotted process.env, so only the live read sees them.
  // eslint-disable-next-line structure/language-branch -- the container admits Python even when discovery misses it (c251b3ff); trusting discovery there would remove it
  const allowInContainer = isContainerRuntime() && requested === DebugLanguage.PYTHON;
  // eslint-disable-next-line structure/language-branch -- checks the requested id against the discovered list; it singles no language out
  if (!allowInContainer && !supported.includes(lang)) {
    throw new UnsupportedLanguageError(lang, supported);
  }

  // Use the same factory declaration as the attach controller before a
  // session exists. Validate attach-only arguments only for that route.
  const registry = ctx.getAdapterRegistry();
  const metadata = await registry?.getFactoryMetadata?.(requested).catch(() => undefined);
  const address = resolveAttachAddress(args, args.adapterConfig, metadata?.modes);
  if (address.inlineAttach && address.error) return jsonResult({ success: false, message: inlineAttachFailure(address.error, undefined) });
  const attachRequest = address.inlineAttach ? attachRequestFromArgs(args) : undefined;

  // Fail fast when the adapter can't do ANYTHING here (issue
  // #360). A failed launch-toolchain probe alone must not block
  // session creation: the caller may intend to attach (with or
  // without a port at create time), and direct-connect attach
  // needs no local toolchain — e.g. ruby attach works in the
  // container image without a launch toolchain. Launch itself is
  // still gated at start_debugging.
  {
    const launchGate = await checkLaunchToolchain(
      requested,
      registry,
      ctx.validationCache,
      ctx.logger
    );
    if (!launchGate.available) {
      const attachMechanism = await (async () => {
        try {
          const factory = typeof registry?.getFactory === 'function'
            ? await registry.getFactory(requested)
            : undefined;
          return factory?.getMetadata?.().modes?.attach ?? 'none';
        } catch {
          return 'none';
        }
      })();
      // 'direct-connect' attach runs inside the debuggee — usable
      // even when the local toolchain probe failed. 'spawn' attach
      // shares the failing toolchain; 'none' has no attach at all.
      if (attachMechanism !== 'direct-connect') {
        return failureResult(ErrorMessages.launchUnavailable(requested, launchGate.reason));
      }
      ctx.logger.warn(
        `[Server] create_debug_session(${requested}): launch toolchain unavailable (${launchGate.reason}); ` +
          `allowing session creation because direct-connect attach remains usable.`
      );
    }
  }

  const sessionInfo = await ctx.createDebugSession({
    language: lang,
    name: args.name,
    executablePath: args.executablePath,
    // The caller's scope (issue #1025, step 2); absent for the shared anonymous scope.
    ...(extra?.callerKey !== undefined ? { ownerKey: extra.callerKey } : {})
  });

  // Log session creation
  ctx.logger.info('session:created', {
    sessionId: sessionInfo.id,
    sessionName: sessionInfo.name,
    language: sessionInfo.language,
    executablePath: args.executablePath,
    timestamp: Date.now()
  });

  // A new output resource is now listable (issue #218), for every connected client
  ctx.notifications.resourcesChanged();

  if (attachRequest) {
    // Attach mode: immediately attach to the running process
    ctx.logger.info('session:attach-mode', {
      sessionId: sessionInfo.id,
      host: args.host,
      port: args.port,
      processId: args.processId,
      timestamp: Date.now()
    });

    // The attach runs inside this call, and this call names no session, so
    // the dispatch holds nothing for it: without a hold of its own the idle
    // policy closed the new session underneath its attach (issue #1127).
    const releaseIdleHold = ctx.sessionManager.holdForCall(sessionInfo.id);
    try {
      let attachResult;
      try {
        attachResult = await ctx.sessionManager.attachToProcess(sessionInfo.id, attachRequest);
      } catch (error) {
        ctx.logger.error('session:attach-failed', { sessionId: sessionInfo.id, error: loggedError(error), timestamp: Date.now() });
        attachResult = { success: false as const, data: undefined, error: error instanceof Error ? error.message : String(error) };
      }

      // The attach claim has settled. Keep the idle hold through rollback and
      // use the normal close so an overlapping ending is joined (#1325).
      const attachData = attachResult.data;
      if (!attachResult.success) {
        const id = sessionInfo.id;
        // A removed session can no longer serve its proxy-log resource.
        const proxyLogTail = await readProxyLogTail(ctx.fileSystem, attachData?.proxyLogPath, 20, 4 * 1024);
        if (ctx.sessionManager.getSession(id)) {
          try {
            await ctx.closeDebugSession(id);
          } catch (error) {
            ctx.logger.error('session:rollback-failed', { sessionId: id, error: loggedError(error) });
          }
        }
        const remaining = ctx.sessionManager.getSession(id);
        let data = attachData;
        if (!remaining && attachData) {
          const { proxyLogResource: _resource, ...diagnostics } = attachData;
          data = { ...diagnostics, ...(proxyLogTail !== undefined ? { proxyLogTail } : {}) };
        }
        const payload = {
          success: false,
          message: inlineAttachFailure(attachResult.error, remaining),
          ...(remaining ? { sessionId: id, state: remaining.state } : {}),
          ...(data ? { data } : {})
        };
        await hoistAttachFootprint(payload, attachData?.attachFootprint, 'attach');
        return jsonResult(payload);
      }

      const warning = successWarning(attachResult);
      const responsePayload: Record<string, unknown> = {
        success: true,
        sessionId: sessionInfo.id,
        state: attachResult.state,
        message: `Created and attached ${sessionInfo.language} debug session: ${sessionInfo.name}` +
          // The top-level message is what an agent reads; a pause that has
          // not landed yet must be named here too, not only in data (#654).
          (attachData?.pending ? `; ${ErrorMessages.attachPausePending}` : ''),
        ...(attachData?.pending ? { pending: true } : {}),
        ...(attachData ? { data: attachData } : {}),
        ...(warning ? { warning } : {})
      };
      // Landing parity with attach_to_process (issues #904/#982): location,
      // threadId, note, snapshot, line context and the stale-build sentence.
      await hoistStopLanding(ctx, responsePayload, attachData, sessionInfo.id, 'create+attach result');
      // And what the attach left in the target (issue #1261).
      await hoistAttachFootprint(responsePayload, attachData?.attachFootprint, 'attach');
      return jsonResult(responsePayload);
    } finally {
      releaseIdleHold();
    }
  } else {
    // Creation does not retain adapterConfig for start_debugging.
    const keys = Object.keys(args.adapterConfig ?? {}).map(key => `adapterConfig.${key}`);
    return jsonResult({
      success: true,
      sessionId: sessionInfo.id,
      message: `Created ${sessionInfo.language} debug session: ${sessionInfo.name}`,
      ...(keys.length ? {
        warning: `This launch session ignored ${keys.join(', ')}, so pass launch options in start_debugging.adapterLaunchConfig.`
      } : {})
    });
  }
};

export async function handleListDebugSessions(ctx: ToolContext, callerKey?: string): Promise<ToolResult> {
  try {
    // The whole process's list, in the caller's scope (issue #1025, step 2):
    // with no authentication every caller is anonymous and sees everything.
    const sessionsInfo = ctx.sessionManager.getSessionsVisibleTo(callerKey);
    const sessionData = sessionsInfo.map((session) => {
      const mappedSession: Record<string, unknown> = { 
          id: session.id, 
          name: session.name, 
          language: session.language as DebugLanguage, 
          state: session.state, 
          createdAt: session.createdAt.toISOString(),
      };
      if (session.updatedAt) {
          mappedSession.updatedAt = session.updatedAt.toISOString();
      }
      if (session.lastStop && carriesLastStop(session.state)) {
          // A redacted copy (issue #982): the listing is a tool answer too.
          mappedSession.lastStop = emittableStopInfo(ctx, session.lastStop);
      }
      if (session.exitCode !== undefined) {
          mappedSession.exitCode = session.exitCode;
      }
      if (session.programEnd) {
          // What the adapter read into the program's end (issue #877): the note as endNote, its
          // data (e.g. availableDevices) beside it under the policy's own keys; the row's own win.
          if (session.programEnd.note) {
              mappedSession.endNote = session.programEnd.note;
          }
          for (const [key, value] of Object.entries(session.programEnd.data ?? {})) {
              if (!(key in mappedSession)) {
                  mappedSession[key] = value;
              }
          }
      }
      if (session.diagnostics) {
          mappedSession.diagnostics = session.diagnostics;
      }
      if (session.debuggerDisabled) {
          // The current launch runs with the debugger off (issue #749);
          // SessionStore.getAll() is the one gate on it.
          mappedSession.debuggerDisabled = true;
      }
      if (session.exposure) {
          // Mirror endpoint host/port; the token never leaves expose_session.
          mappedSession.exposure = session.exposure;
      }
      if (session.parentSessionId) {
          // A child session (the session tree, issue #1081): the row names its parent.
          mappedSession.parentSessionId = session.parentSessionId;
      }
      // How long since a tool call named this session's tree (issue #1025): what
      // tells a forgotten session from a live one, and — when the operator turned
      // the idle policy on — how long it has left. A child reports its root's.
      const idleMs = ctx.sessionManager.idleMsOf(session.id);
      if (idleMs !== undefined) {
          mappedSession.idleMs = idleMs;
          if (ctx.idlePolicy.idleMs > 0) {
              mappedSession.expiresInMs = Math.max(0, ctx.idlePolicy.idleMs - idleMs);
          }
      }
      return mappedSession;
    });
    return jsonResult({ success: true, sessions: sessionData, count: sessionData.length });
  } catch (error) {
    ctx.logger.error('Failed to list debug sessions', { error });
    rethrowAsMcpError(error, 'Failed to list debug sessions');
  }
}

export const listDebugSessionsTool: ToolHandler = async (ctx, _args, _toolName, extra) => {
  return handleListDebugSessions(ctx, extra?.callerKey);
};

export const closeDebugSessionTool: ToolHandler = async (ctx, args) => {
  requireSessionId(args);

  const sessionName = ctx.getSessionName(args.sessionId);
  const outcome = await ctx.closeDebugSession(args.sessionId);

  if (outcome.closed) {
    // Log session closure
    ctx.logger.info('session:closed', {
      sessionId: args.sessionId,
      sessionName: sessionName,
      timestamp: Date.now()
    });
  }

  const payload: Record<string, unknown> = {
    ...closeAnswer(args.sessionId, outcome),
    ...(outcome.childrenClosed ? { childrenClosed: outcome.childrenClosed } : {})
  };
  // What the closed root's attach left in its target, as seen now (issue #1261).
  await hoistAttachFootprint(payload, outcome.attachFootprint, 'end');
  return jsonResult(payload);
};
