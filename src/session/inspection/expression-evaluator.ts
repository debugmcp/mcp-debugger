/**
 * `evaluate_expression`: run an expression in the paused debuggee's frame.
 *
 * Two things distinguish it from a bare DAP round trip. It resolves the frame
 * itself when the caller does not name one — an agent that just hit a
 * breakpoint has a thread, not a frame id. And it is the one tool that returns
 * an arbitrary program value straight to the caller, so the secret-redaction
 * hook (issue #237) runs before anything, including the logs, sees the result.
 */
import { getErrorMessage } from '../../errors/debug-errors.js';
import { debuggerOffWhy } from '../debugger-off.js';
import { hasPausingBreakpoint } from '../launch/launch-arming.js';
import { ErrorMessages } from '../../utils/error-messages.js';
import {
  ENGINE_GUARD_UNCHECKED_FIELD,
  buildRedactionNotice,
  isEngineGuardRefusal,
  uncheckedNoteField,
  isSensitiveName,
  redactSecretsDeep,
  redactVariableValue,
  SessionState
} from '@debugmcp/shared';
import { DebugProtocol } from '@vscode/debugprotocol';
import {
  resolveDapTimeoutOverride,
  truncateForLog,
  withTimeoutHint
} from '../dap-request-helpers.js';
import type { EvaluateContext } from '../operations-context.js';
import { bindInspection } from './bound-stop-reader.js';
import { changedMessage, publish, unreadStop } from './arrival.js';
import { frameSummary, type FrameAnchorResolver, type FrameSummary } from './frame-anchor-resolver.js';

/**
 * Result type for evaluate expression operations
 */
export interface EvaluateResult {
  success: boolean;
  result?: string;
  type?: string;
  variablesReference?: number;
  namedVariables?: number;
  indexedVariables?: number;
  presentationHint?: DebugProtocol.VariablePresentationHint;
  error?: string;
  /** Present when secret-shaped content was masked in `result` (issue #237) */
  redaction?: { rules: string[]; notice: string };
  /**
   * Discloses when default evaluation adopted a different stopped thread, or
   * when the frame the debuggee paused in is hidden by the display filter
   * (issue #672).
   */
  anchorNote?: string;
  /**
   * The frame the expression was evaluated in when no frameId was given —
   * the same shape get_local_variables reports — so a caller can tell which
   * frame answered without a second stack request. Present on failure too.
   */
  frame?: FrameSummary;
  /**
   * True when the default anchor is a runtime frame because no frame of the
   * stack is program code (issue #1135); `anchorNote` then carries the
   * sentence the stop's own answer gave. Never set for an explicit
   * frameId: the caller chose the frame.
   */
  noProgramFrame?: true;
  /**
   * Set when the engine-wire funnel's guard failed instead of deciding: the
   * expression was sent unchecked (issue #1487 follow-up), and this says so.
   */
  unchecked?: string;
}

/**
 * The engine-wire funnel's "Not checked" note on a failed evaluate: in the
 * engine's error answer's body, or on the error the parent settled the request
 * with when the adapter was lost first (issue #1487).
 */
function uncheckedNoteOfError(error: unknown): string | undefined {
  return uncheckedNoteField((error as { unchecked?: unknown } | undefined)?.unchecked) ??
    uncheckedNoteField((error as { response?: { body?: Record<string, unknown> } } | undefined)?.response?.body?.[ENGINE_GUARD_UNCHECKED_FIELD]);
}

/** The disclosure fields every return of a default-anchored evaluation carries. */
type AnchorFields = Pick<EvaluateResult, 'anchorNote' | 'frame' | 'noProgramFrame'>;

/**
 * The "variable name" an evaluate expression stands for, for name-based
 * redaction (issue #237): the whole expression when it is itself a
 * sensitive name, otherwise its final dot-segment — so `config.password`
 * is treated like the variable `password`.
 */
export function expressionNameForRedaction(expression: string): string {
  const trimmed = expression.trim();
  if (isSensitiveName(trimmed)) {
    return trimmed;
  }
  const lastDot = trimmed.lastIndexOf('.');
  return lastDot >= 0 ? trimmed.slice(lastDot + 1) : trimmed;
}

export class ExpressionEvaluator {
  constructor(
    private readonly ctx: EvaluateContext,
    private readonly frameAnchorResolver: FrameAnchorResolver
  ) {}

  /**
   * Evaluate an expression in the context of the current debug session.
   * The debugger must be paused for evaluation to work.
   * Expressions CAN and SHOULD be able to modify program state (this is a feature).
   *
   * @param sessionId - The session ID
   * @param expression - The expression to evaluate
   * @param frameId - Optional stack frame ID for context (defaults to current frame)
   * @param timeoutMs - Optional per-request timeout override (ms) for the DAP
   *   evaluate request (default 30s, max 600000). Issue #142.
   * @returns Evaluation result with value, type, and optional variable reference
   */
  async evaluateExpression(
    sessionId: string,
    expression: string,
    frameId?: number,
    timeoutMs?: number
  ): Promise<EvaluateResult> {
    const session = this.ctx.getSession(sessionId);
    // Some debuggers (rdbg) reject the default 'variables' context; let the
    // adapter policy pick the context its debugger understands.
    const context = this.ctx.selectPolicy(session.language).getEvaluateContext?.() ?? 'variables';
    this.ctx.logger.info(
      `[SM evaluateExpression ${sessionId}] Entered. Expression: "${truncateForLog(
        expression,
        100
      )}", frameId: ${frameId}, context: ${context}, state: ${session.state}`
    );

    // Basic sanity checks
    if (!expression || expression.trim().length === 0) {
      this.ctx.logger.warn(`[SM evaluateExpression ${sessionId}] Empty expression provided`);
      return { success: false, error: 'Expression cannot be empty' };
    }

    const timeoutOverride = resolveDapTimeoutOverride(
      timeoutMs,
      `SM evaluateExpression ${sessionId}`,
      this.ctx.logger
    );
    if (timeoutOverride.error) {
      this.ctx.logger.warn(`[SM evaluateExpression ${sessionId}] ${timeoutOverride.error}`);
      return { success: false, error: timeoutOverride.error };
    }

    // Validate session state
    if (!session.proxyManager || !session.proxyManager.isRunning()) {
      this.ctx.logger.warn(`[SM evaluateExpression ${sessionId}] No active proxy or proxy not running`);
      return { success: false, error: (session.state === SessionState.ERROR && session.programEndExplanation?.note) || 'No active debug session' };
    }

    if (session.state !== SessionState.PAUSED) {
      this.ctx.logger.warn(
        `[SM evaluateExpression ${sessionId}] Cannot evaluate: session not paused. State: ${session.state}`
      );
      return {
        success: false,
        // With the why, when the launch runs with the debugger off (issue #749).
        error: ErrorMessages.cannotEvaluateNotPaused(debuggerOffWhy(session)),
      };
    }

    // Resolve the same default anchor stack and locals use. An explicit
    // frameId is authoritative and deliberately bypasses the resolver.
    let reader = bindInspection(this.ctx, session);
    if (!reader) return { success: false, error: unreadStop };
    let anchorFields: AnchorFields = {};
    if (frameId === undefined) {
      try {
        this.ctx.logger.info(
          `[SM evaluateExpression ${sessionId}] No frameId provided; resolving the shared inspection anchor`
        );
        let anchor;
        for (let attempt = 0; attempt < 2; attempt++) {
          if (attempt) reader = bindInspection(this.ctx, session);
          if (!reader) break;
          try {
            anchor = await this.frameAnchorResolver.resolve(sessionId, undefined, false, { ensureStackReady: true, reader });
            if (reader.current()) break;
          } catch (error) {
            if (reader.current()) throw error;
          }
        }
        if (!anchor || !reader?.current()) {
          return { success: false, error: session.proxyManager.loss?.note ?? changedMessage(session.state, 'inspection') };
        }
        // The thread-adoption note and the paused-frame fact, with the advice
        // that fits this tool: it has a frameId parameter and nothing else.
        const pausedAdvice =
          anchor.pausedFrame && !anchor.pausedFrame.kept
            ? ` Pass frameId: ${anchor.pausedFrame.frame.id} to evaluate there.`
            : '';
        // No frame of the stack is program code (issue #1135): the expression
        // runs in a runtime frame, and the answer says so in the sentence the
        // stack and the stop answers use for the same stop.
        const top = anchor.frames[0];
        const outsideProgram = anchor.noProgramFrame && top
          ? `${ErrorMessages.stopWithoutProgramFrame(anchor.threadId, anchor.totalFrameCount, top, {
              framesUnseen: anchor.totalFrameCount > 1,
              hasBreakpoints: hasPausingBreakpoint(session),
              sourceless: anchor.sourcelessFrames
            })} The expression was evaluated in that frame.`
          : undefined;
        const anchorNote = [anchor.note, anchor.pausedFrameNote && `${anchor.pausedFrameNote}${pausedAdvice}`, outsideProgram]
          .filter((part): part is string => !!part)
          .join(' ');
        anchorFields = {
          ...(anchorNote ? { anchorNote } : {}),
          ...(outsideProgram ? { noProgramFrame: true as const } : {})
        };
        if (top) {
          frameId = top.id;
          anchorFields = { ...anchorFields, frame: frameSummary(top) };
          this.ctx.logger.info(
            `[SM evaluateExpression ${sessionId}] Using shared anchor frame ID: ${frameId}`
          );
        } else {
          this.ctx.logger.warn(
            `[SM evaluateExpression ${sessionId}] No stack frame available: ${anchor.note ?? 'no detail'}`
          );
          return {
            success: false,
            error: anchor.note?.includes('No stopped thread')
              ? 'Unable to find thread for evaluation. Ensure the debugger is paused at a breakpoint.'
              : 'No active stack frame. Ensure the debugger is paused at a breakpoint.',
            ...anchorFields
          };
        }
      } catch (error) {
        const errorMessage = getErrorMessage(error);
        this.ctx.logger.error(
          `[SM evaluateExpression ${sessionId}] Error getting stack trace for default frame:`,
          error
        );
        return { success: false, error: `Unable to determine current frame: ${errorMessage}` };
      }
    }

    try {
      // Send DAP evaluate request
      this.ctx.logger.info(
        `[SM evaluateExpression ${sessionId}] Sending DAP 'evaluate' request. Expression: "${truncateForLog(
          expression,
          100
        )}", frameId: ${frameId}, context: ${context}`
      );

      const { response, certified } = await reader.evaluateOnce({ expression, frameId, context }, timeoutOverride.timeoutMs);
      if (!certified || !publish(reader, session, 'inspection')) {
        anchorFields = { anchorNote: 'The expression was evaluated once. The stop changed during evaluation, so the frame cannot be verified.' };
      }

      // Log raw response in debug mode — scrubbed, the raw body carries
      // unredacted values (issue #237)
      this.ctx.logger.debug(
        `[SM evaluateExpression ${sessionId}] DAP evaluate raw response:`,
        this.ctx.redactionEnabled() ? redactSecretsDeep(response).value : response
      );

      // Process response
      if (response && response.body) {
        const body = response.body;

        // Note: debugpy automatically truncates collections at 300 items for performance
        const result: EvaluateResult = {
          success: true,
          result: body.result || '', // Default to empty string if no result
          type: body.type, // Optional, can be undefined
          variablesReference: body.variablesReference || 0, // Default to 0 (no children)
          namedVariables: body.namedVariables,
          indexedVariables: body.indexedVariables,
          presentationHint: body.presentationHint,
          ...anchorFields
        };
        const unchecked = uncheckedNoteField((body as Record<string, unknown>)[ENGINE_GUARD_UNCHECKED_FIELD]);
        if (unchecked !== undefined) {
          result.unchecked = unchecked;
        }

        // Redaction hook (issue #237), placed above the logs below so they
        // only ever see masked values. The expression's final dot-segment
        // counts as the "variable name" so `config.password` is treated like
        // the variable `password` would be.
        if (this.ctx.redactionEnabled() && result.result) {
          const redacted = redactVariableValue(
            expressionNameForRedaction(expression),
            result.result
          );
          if (redacted.redacted) {
            result.result = redacted.value;
            result.redaction = {
              rules: redacted.hits.map(hit => hit.ruleId),
              notice: buildRedactionNotice(redacted.hits)
            };
          }
        }

        // Log the evaluation result with structured logging
        this.ctx.logger.info('debug:evaluate', {
          event: 'expression',
          sessionId,
          sessionName: session.name,
          expression: truncateForLog(expression, 100),
          frameId,
          context,
          result: truncateForLog(result.result || '', 1000),
          type: result.type,
          variablesReference: result.variablesReference,
          namedVariables: result.namedVariables,
          indexedVariables: result.indexedVariables,
          timestamp: Date.now(),
        });

        this.ctx.logger.info(
          `[SM evaluateExpression ${sessionId}] Evaluation successful. Result: "${truncateForLog(
            result.result || '',
            200
          )}", Type: ${result.type}, VarRef: ${result.variablesReference}`
        );

        return result;
      } else {
        this.ctx.logger.warn(`[SM evaluateExpression ${sessionId}] No body in evaluate response`);
        return { success: false, error: 'No response body from debug adapter', ...anchorFields };
      }
    } catch (error) {
      const errorMessage = getErrorMessage(error);

      // Log the error
      this.ctx.logger.error('debug:evaluate', {
        event: 'error',
        sessionId,
        sessionName: session.name,
        expression: truncateForLog(expression, 100),
        frameId,
        context,
        error: errorMessage,
        timestamp: Date.now(),
      });

      this.ctx.logger.error(`[SM evaluateExpression ${sessionId}] Error evaluating expression:`, error);

      // Determine error type for better user feedback. (A request the
      // engine-wire funnel refused is answered below, as written.)
      let userError = errorMessage;
      if (errorMessage.includes('SyntaxError')) {
        userError = `Syntax error in expression: ${errorMessage}`;
      } else if (errorMessage.includes('NameError')) {
        userError = `Name not found: ${errorMessage}`;
      } else if (errorMessage.includes('TypeError')) {
        userError = `Type error: ${errorMessage}`;
      } else if (errorMessage.includes('frame')) {
        userError = `Invalid frame context: ${errorMessage}`;
      }

      // A request the funnel sent unchecked says so on an error answer too,
      // and on a loss that settled it before any answer (issue #1487).
      const unchecked = uncheckedNoteOfError(error);
      // A refused request was never written (issue #1487): it was evaluated in
      // no frame and the program cannot have moved under it, so the answer is
      // the refusal alone.
      // Recognised by the funnel's typed marker, never by the wording (issue #1487).
      if (isEngineGuardRefusal(error)) {
        return { success: false, error: errorMessage };
      }

      // Name the frame the failed evaluation ran in: "Unable to evaluate on
      // async stack frame" is only actionable when the caller can see which
      // frame that was (issue #672).
      return {
        success: false,
        error: withTimeoutHint(userError, error),
        ...(reader.current() ? anchorFields : {}),
        ...(typeof unchecked === 'string' ? { unchecked } : {})
      };
    }
  }
}
