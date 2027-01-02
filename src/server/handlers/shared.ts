/**
 * Helpers shared by more than one tool handler: the best-effort line-context
 * read, the redaction notice, the get_variables / get_local_variables payload
 * extras, the attach warning both attach paths surface, the one
 * AttachRequest both attach entry points send, and the child-session gate
 * the launch-shaped tools and the mirror apply first.
 */
import * as path from 'path';
import {
  isSettledSessionState,
  isTerminalSessionState,
  NO_DEBUG_TARGET_MARKER,
  redactStopInfo,
  REDACTION_NOTICE,
  SessionState,
  Variable,
  type AttachFootprint,
  type SessionStopInfo
} from '@debugmcp/shared';
import { isRedactionEnabled } from '../../utils/redaction-mode.js';
import type { LineContext } from '../../utils/line-reader.js';
import { buildTruncationNotice, VariableTruncationSummary } from '../../session/variable-caps.js';
import type { ToolContext } from '../tool-context.js';
import type { ToolArguments } from '../tool-arguments.js';
import { validateBreakOnExceptions } from '../tool-validation.js';
import { debuggerOffWhy } from '../../session/debugger-off.js';
import type { DebugResult, DebugResultData, LaunchResultData, StopAnswerFields, TreeAnswerFields } from '../../session/session-manager-core.js';
import type { AttachRequest } from '../../session/attach/attach-controller.js';
import { runFactsOf, targetNotVerifiedLocal, type RunFacts } from '../../session/run-facts.js';
import { ErrorMessages } from '../../utils/error-messages.js';
import { SessionTerminatedError } from '../../errors/debug-errors.js';
import { failureResult, type ToolResult } from '../tool-result.js';

/**
 * The refusal a launch-shaped tool, or the DAP mirror, answers on a child
 * session (the session tree, issue #1081), or nothing when the gate does not
 * apply. A child was started by its parent: it has no launch of its own to
 * run, replay or end, and the mirror follows the root's connection. Only a
 * session that exists AND carries `parentSessionId` is a child — an unknown
 * id falls through to the handler's own not-found path, so the answer never
 * names a parent it cannot vouch for. Called before any session-manager
 * operation, the way the attach contract refuses an undeclared addressing
 * form (issue #903): the child's state is untouched, and the answer carries
 * it the way every failed launch-shaped answer carries a state.
 */
export function childSessionRefusal(
  ctx: ToolContext,
  sessionId: string,
  toolName: string
): ToolResult | undefined {
  const session = ctx.sessionManager.getSession(sessionId);
  if (!session?.parentSessionId) {
    return undefined;
  }
  return failureResult(
    ErrorMessages.childSessionRefused(toolName, sessionId, session.parentSessionId),
    { state: session.state }
  );
}

/**
 * What an inspection tool adds beside the bare `Session is terminated: <id>`
 * error (issue #1141), or nothing for any other failure. An ended session is
 * a normal state — the program finished, the debugger was detached — and
 * the answer says so and names the next step, which depends on what the
 * session is: the same three cases `restart_debugging` tells apart (a child
 * first, then an attach, else a launch). A session row that cannot be read
 * gets the launch wording, the one this sentence always had.
 */
export function endedSessionExtras(ctx: ToolContext, error: unknown): { message: string } | undefined {
  if (!(error instanceof SessionTerminatedError)) {
    return undefined;
  }
  const session = ctx.sessionManager.getSession(error.sessionId);
  if (session?.parentSessionId) {
    return { message: ErrorMessages.endedSessionNothingToInspect('child', session.parentSessionId) };
  }
  return { message: ErrorMessages.endedSessionNothingToInspect(runFactsFor(ctx, error.sessionId)?.attached ? 'attach' : 'launch') };
}

/**
 * Whether a session's recorded `lastStop` describes where it is now. The
 * model keeps the record across continue/step (the run-to-completion summary
 * and the PAUSED invariant depend on it), so a running session still holds
 * the stop it already left; only a paused session (the stop it is at) or a
 * terminal one (the last stop before it ended) should surface it (issue #720).
 *
 * `SessionStore.getAll()` already applies the same gate to the session
 * listing; this is the second line for handlers that read a ManagedSession
 * directly. `get_stack_trace` is one of those, and in practice only its
 * PAUSED arm can carry a stop: a terminal session is refused earlier
 * (SessionTerminatedError, or no proxy to ask), so that tool simply omits
 * `lastStop`/`stopReason` whenever the session is not paused.
 */
export function carriesLastStop(state: SessionState | undefined): boolean {
  return isSettledSessionState(state);
}

/**
 * The debugger-off why for a session the handler names by id (issue #749):
 * the gated sentence from `debuggerOffWhy`, or nothing when the session is
 * unknown or the decision does not apply.
 */
export function debuggerOffWhyFor(ctx: ToolContext, sessionId: string): string | undefined {
  const session = ctx.sessionManager.getSession(sessionId);
  return session ? debuggerOffWhy(session) : undefined;
}

/** The line-context slice the breakpoint and step payloads embed. */
export type EmbeddedLineContext = Pick<LineContext, 'lineContent' | 'surrounding'>;

/**
 * Read the source around a location for a response payload. Advisory: a
 * failure is logged at debug level (with the caller's label, so the two log
 * lines read the way they always have) and reported as no context, never as a
 * failed tool call.
 */
export async function readLineContext(
  ctx: ToolContext,
  file: string,
  line: number,
  logLabel: string
): Promise<EmbeddedLineContext | undefined> {
  try {
    const lineContext = await ctx.lineReader.getLineContext(file, line, { contextLines: 2 });
    if (lineContext) {
      return {
        lineContent: lineContext.lineContent,
        surrounding: lineContext.surrounding
      };
    }
  } catch (contextError) {
    // Log but don't fail if we can't get context
    ctx.logger.debug(`Could not get line context for ${logLabel}`, {
      file,
      line,
      error: contextError
    });
  }
  return undefined;
}

/**
 * Whether a session is an attach whose target is not on this host, so a
 * file that exists here is not the debuggee's source (issue #899). A local
 * attach — by `processId` or to a loopback endpoint — is not foreign, and
 * neither is any launch. The one spelling for the breakpoint echo, the
 * stale-build check and the server's breakpoint path resolution.
 *
 * A direct start_debugging attach is read as a launch (`attached` is false),
 * except when it records a locality: only one whose target a command list
 * chose does, as unknown (issue #1654), and it is then foreign too.
 */
export function isForeignAttach(run: Pick<RunFacts, 'attached' | 'targetLocality' | 'targetChangeInFlight'>): boolean {
  return targetNotVerifiedLocal(run.attached, run.targetLocality, run.targetChangeInFlight === true);
}

/** The locality a reader words its answer by: unknown while the target may be changing (issue #1654). */
export function wordedLocality(run: Pick<RunFacts, 'targetLocality' | 'targetChangeInFlight'>): RunFacts['targetLocality'] {
  return run.targetChangeInFlight ? 'unknown' : run.targetLocality;
}

/**
 * The run a session belongs to (issue #1214): how its tree's program was
 * started, or nothing for an unknown id. A child session was adopted, not
 * launched: the record it reads is its tree's.
 */
export function runFactsFor(ctx: ToolContext, sessionId: string): RunFacts | undefined {
  const session = ctx.sessionManager.getSession(sessionId);
  if (!session) return undefined;
  const facts = runFactsOf(session, (id) => ctx.sessionManager.getSession(id));
  // The claim of a call that may change the target (issue #1654): the
  // recorded locality is the previous run's until that call records its own.
  return ctx.sessionManager.targetChangeInFlight(sessionId) ? { ...facts, targetChangeInFlight: true } : facts;
}

const ENDED_TARGET_REATTACH_SUFFIX = '. Re-attach to continue debugging.';
const PENDING_END_CLAUSE =
  "The session's end is still being recorded, so the state shown is the last one before the target ended.";

/**
 * Tailor a proxy-level ended-target error (`NO_DEBUG_TARGET_MARKER`) for the
 * run's kind (launch vs attach, via `runFactsOf`) and reconcile it with any
 * still-non-terminal session state (issue #1474).
 */
export function formatNoDebugTargetError(
  ctx: ToolContext,
  sessionId: string,
  errorMessage: string,
  state?: SessionState
): string {
  if (!errorMessage.includes(NO_DEBUG_TARGET_MARKER) || !errorMessage.includes(ENDED_TARGET_REATTACH_SUFFIX)) {
    return errorMessage;
  }
  const attached = runFactsFor(ctx, sessionId)?.attached === true;
  const effectiveState = state ?? ctx.sessionManager.getSession(sessionId)?.state;
  const pendingEnd = effectiveState !== undefined && !isTerminalSessionState(effectiveState);
  const replacement = attached
    ? pendingEnd
      ? `. ${PENDING_END_CLAUSE} Re-attach to continue debugging.`
      : ENDED_TARGET_REATTACH_SUFFIX
    : pendingEnd
      ? `. ${PENDING_END_CLAUSE} Call restart_debugging to start a new run, or close_debug_session; list_debug_sessions shows the end once it is recorded.`
      : '. Call restart_debugging to start a new run, or close_debug_session.';
  return errorMessage.replace(ENDED_TARGET_REATTACH_SUFFIX, replacement);
}

/**
 * The stale-build sentence for a location the session's adapter binds
 * through a compiled file (issues #938/#950), or nothing. Advisory like
 * `readLineContext`: every failure is a debug line under the caller's label.
 *
 * Nothing is said when the session is unknown or when the attach target is
 * not on this host (`isForeignAttach`); a policy that declares no generated
 * files is the checker's to answer (nothing, without a file touched). What
 * the engine runs — the transformed launch's program and config — goes to
 * the policy through the checker, and the policy says what it means:
 * js-debug declines a program that is itself a `.ts` or a runner under
 * `node_modules` (the sources run as they are, so there is no build to be
 * stale), the compiled languages name their artefact from it and have
 * nothing to name before a launch. The core knows no language. The launch is
 * read only while the session is a launch: an attach in the same session
 * debugs some other process, whatever was launched before.
 */
export async function describeStaleBuild(
  ctx: ToolContext,
  sessionId: string,
  file: string,
  logLabel: string
): Promise<string | undefined> {
  try {
    // The run's (issue #1214): a child was never launched, and what decides
    // here is how its tree was started.
    const run = runFactsFor(ctx, sessionId);
    if (!run || isForeignAttach(run)) {
      return undefined;
    }
    const policy = ctx.sessionManager.getSessionPolicy(sessionId);
    const evidence = await ctx.buildStaleness.check(file, policy, run.launch);
    return evidence ? ErrorMessages.staleGeneratedFile(evidence) : undefined;
  } catch (error) {
    ctx.logger.debug(`Could not check build staleness for ${logLabel}`, { file, error });
    return undefined;
  }
}

/** Space-join `note` onto a response's existing `note`, or set it; nothing for an absent note. */
export function appendNote(response: Record<string, unknown>, note: string | undefined): void {
  if (!note) {
    return;
  }
  const existing = response.note;
  response.note = typeof existing === 'string' && existing.length > 0 ? `${existing} ${note}` : note;
}

/**
 * Whether a frame's `file` is a path this host can open: not a `<…>` label,
 * and not the relative spelling an adapter uses for a source it could not
 * locate (a JDI package path such as `java/io/PrintStream.java`, a runtime
 * built elsewhere under CodeLLDB). Such a frame names no file here, so
 * neither the line context nor the stale-build check is read for it — a
 * relative path would otherwise be resolved against the server's cwd.
 */
export function hasOpenableSourcePath(file: string): boolean {
  return !file.startsWith('<') && path.isAbsolute(file);
}

/**
 * Hoist the session tree's answer fields (issue #1081) beside `pending`:
 * `children` (every descendant with its state), `childrenClosed` (what a
 * relaunch or a close took with it) and `childrenReleased` (confirmed child releases) — copied whenever the session layer set them, so a
 * session with no tree keeps exactly the fields it had.
 */
export function hoistTreeFields(response: Record<string, unknown>, data: TreeAnswerFields | undefined): void {
  if (!data) {
    return;
  }
  if (data.children) {
    response.children = data.children;
  }
  if (typeof data.childrenClosed === 'number') {
    response.childrenClosed = data.childrenClosed;
  }
  if (typeof data.childrenReleased === 'number') {
    response.childrenReleased = data.childrenReleased;
  }
}

/** A field name an adapter may give its attach footprint: a lowerCamelCase word. */
const ATTACH_FOOTPRINT_FIELD = /^[a-z][A-Za-z0-9]*$/;

/**
 * Say what the run's attach left in its target (issue #1261) in one
 * top-level field named by the adapter — `inspector` for JavaScript: on an
 * attach answer what the attach did, on a detach or close answer what is seen
 * of it now. The carrier is taken out of an embedded `data`. A name that is
 * not a plain word, or that the answer already uses, falls back to
 * `attachFootprint`.
 */
export async function hoistAttachFootprint(
  response: Record<string, unknown>,
  footprint: AttachFootprint | undefined,
  moment: 'attach' | 'end'
): Promise<void> {
  const embedded = response.data;
  if (embedded && typeof embedded === 'object' && 'attachFootprint' in embedded) {
    const { attachFootprint: _carrier, ...rest } = embedded as Record<string, unknown>;
    if (Object.keys(rest).length > 0) {
      response.data = rest;
    } else {
      delete response.data;
    }
  }
  if (!footprint) {
    return;
  }
  const field = ATTACH_FOOTPRINT_FIELD.test(footprint.field) && !(footprint.field in response) ? footprint.field : 'attachFootprint';
  response[field] = moment === 'attach' ? footprint.atAttach : await footprint.atEnd();
}

export type ProgramEndAnswerFields = Pick<DebugResultData, 'exitCode' | 'unhitBreakpoints' | 'outputTail'>;

/**
 * Hoist the program-end fields (`exitCode`, non-empty `unhitBreakpoints`, and
 * non-empty `outputTail`) to the top level of a tool answer (issues #701,
 * #1033, #1177, #1254). Shared by `start_debugging`, `restart_debugging`,
 * `wait_for_stop` and the step tools; an empty `unhitBreakpoints` list stays in
 * `data` where present and is omitted from the top level, while `outputTail` is
 * stripped from `response.data` like `snapshot` so the lines never ship twice.
 */
export function hoistProgramEnd(
  response: Record<string, unknown>,
  data: ProgramEndAnswerFields | undefined
): void {
  if (!data) {
    return;
  }
  for (const key of ['processEnded', 'released', 'connectionClosedBy', 'detail'] as const) {
    if (key in data && !(key in response)) response[key] = Reflect.get(data, key);
  }
  if (typeof data.exitCode === 'number') {
    response.exitCode = data.exitCode;
  }
  if (Array.isArray(data.unhitBreakpoints) && data.unhitBreakpoints.length > 0) {
    response.unhitBreakpoints = data.unhitBreakpoints;
  }
  if (Array.isArray(data.outputTail) && data.outputTail.length > 0) {
    response.outputTail = data.outputTail;
    const embedded = response.data;
    if (embedded && typeof embedded === 'object' && 'outputTail' in embedded) {
      const { outputTail: _omitted, ...rest } = embedded as Record<string, unknown>;
      response.data = rest;
    }
  }
}

/**
 * Hoist and enrich `pausedChild` on `start_debugging` / `restart_debugging`
 * when an adopted child session is already paused while the launched root is
 * running (issue #1150). Adds source `context` and stale-build `note` for the
 * child's location, and strips the duplicate `snapshot` from `response.data`
 * just like `hoistStopLanding` does for a root stop.
 */
export async function hoistPausedChild(
  ctx: ToolContext,
  response: Record<string, unknown>,
  data: Pick<LaunchResultData, 'pausedChild'> | undefined,
  logLabel: string
): Promise<void> {
  if (!data?.pausedChild) {
    return;
  }
  const pausedChild: Record<string, unknown> = { ...data.pausedChild };
  const location = data.pausedChild.location;
  if (location && !location.unresolvedSource && hasOpenableSourcePath(location.file)) {
    const [context, staleBuild] = await Promise.all([
      readLineContext(ctx, location.file, location.line, logLabel),
      describeStaleBuild(ctx, data.pausedChild.sessionId, location.file, logLabel)
    ]);
    if (context) {
      pausedChild.context = context;
    }
    appendNote(pausedChild, staleBuild);
  }
  response.pausedChild = pausedChild;
  if (data.pausedChild.snapshot) {
    const embedded = response.data;
    if (embedded && typeof embedded === 'object' && 'pausedChild' in embedded) {
      const embeddedRecord = embedded as Record<string, unknown>;
      const inner = embeddedRecord.pausedChild;
      if (inner && typeof inner === 'object' && 'snapshot' in inner) {
        const { snapshot: _omitted, ...restChild } = inner as Record<string, unknown>;
        response.data = { ...embeddedRecord, pausedChild: restChild };
      }
    }
  }
}

/**
 * Hoist where a stop landed to the top level of a tool answer and annotate
 * it — the one shape every stop answer has: the step tools, pause_execution,
 * wait_for_stop, and a launch or relaunch that stopped (issue #951).
 *
 * Beyond the frame (issue #904): the thread the answer is anchored on when it
 * is not the reported one, and the note about it — copied whenever the
 * session layer set them, location or not (a resolver note on a stack that
 * came back empty). Then the location and, when its file is a path this host
 * can open, two reads of it, overlapped: the source line around it, and
 * whether the running code may be an older build than the source it was read
 * from (issues #938/#950) — that sentence is appended to the note, so it
 * always comes after what the session layer had to say. The launch handlers
 * call this on every answer: a pending one, a dry run, a failed launch or a
 * program's end carries none of these fields, so it keeps exactly the fields
 * it had.
 */
export async function hoistStopLanding(
  ctx: ToolContext,
  response: Record<string, unknown>,
  data: StopAnswerFields | undefined,
  sessionId: string,
  logLabel: string
): Promise<void> {
  if (typeof data?.threadId === 'number') {
    response.threadId = data.threadId;
  }
  if (data?.note) {
    response.note = data.note;
  }
  // The snapshot (issue #982) hoists like the landing — and leaves the
  // embedded copy: a 20-local payload must not ship twice in one answer.
  // The session layer's object is never mutated; the embed gets a copy.
  if (data?.snapshot) {
    response.snapshot = data.snapshot;
    const embedded = response.data;
    if (embedded && typeof embedded === 'object' && 'snapshot' in embedded) {
      const { snapshot: _omitted, ...rest } = embedded as Record<string, unknown>;
      response.data = rest;
    }
  }
  const location = data?.location;
  if (!location) {
    return;
  }
  response.location = location;
  // A label is not a file to read, also when it looks like a path (a
  // source-mapped original that is not on this host): the same rule
  // get_stack_trace applies to its top frame (issue #1131).
  if (location.unresolvedSource || !hasOpenableSourcePath(location.file)) {
    return;
  }
  const [context, staleBuild] = await Promise.all([
    readLineContext(ctx, location.file, location.line, logLabel),
    describeStaleBuild(ctx, sessionId, location.file, logLabel)
  ]);
  if (context) {
    response.context = context;
  }
  appendNote(response, staleBuild);
}

/**
 * The stop record as an answer may carry it (issue #982): a deep redacted
 * copy unless redaction is off. The stored record is never mutated — the
 * exceptionInfo merge guard and `lastStop !== before` checks compare by
 * identity. wait_for_stop redacts in the session layer (its snapshot is
 * built from the same copy). Other handlers take a publication or listing.
 */
export function emittableStopInfo(ctx: ToolContext, stop:
  import('../../session/inspection/arrival.js').PublishedStop | import('../../session/session-store.js').ListedStop
): SessionStopInfo {
  return isRedactionEnabled(ctx.environment) ? redactStopInfo(stop) : { ...stop };
}

/**
 * Top-level `redaction` notice object for tool results (issue #237):
 * present when any returned item carries the session layer's `redacted`
 * flag, so the agent learns why values changed and how to opt out.
 */
export function redactionSummary(
  items: Array<{ redacted?: boolean }>
): { masked: number; notice: string } | undefined {
  return redactionSummaryFromCount(items.filter(item => item.redacted).length);
}

export function redactionSummaryFromCount(masked: number): { masked: number; notice: string } | undefined {
  return masked > 0 ? { masked, notice: REDACTION_NOTICE } : undefined;
}

/**
 * The three optional decorations a variables payload carries: the names that
 * were asked for but not returned, the redaction notice, and the size-guard
 * summary with its advisory (issues #356/#359). Each is an independent
 * optional field, so a caller can splice them in one at a time: get_variables
 * spreads the whole object at the tail of its payload while
 * get_local_variables assigns the three in a different order. Neither key
 * order may change.
 */
export function variablePayloadExtras(
  variables: Variable[],
  names: string[] | undefined,
  truncation: VariableTruncationSummary | undefined
): {
  notFound?: string[];
  redaction?: { masked: number; notice: string };
  truncation?: VariableTruncationSummary & { notice: string };
} {
  const notFound = names
    ? names.filter(name => !variables.some(v => v.name === name))
    : undefined;
  const redaction = redactionSummary(variables);
  const truncationInfo = truncation
    ? { ...truncation, notice: buildTruncationNotice(truncation, variables) }
    : undefined;
  return {
    ...(notFound !== undefined ? { notFound } : {}),
    ...(redaction ? { redaction } : {}),
    ...(truncationInfo ? { truncation: truncationInfo } : {})
  };
}

/**
 * The advisory warning an operation's result carries, lifted to the top level
 * of the tool response — reported only on success, where it is advice rather
 * than the failure itself. On a failure the error is the message, and echoing
 * a warning beside it just competes with it.
 *
 * Shared by the two attach entry points (dropped adapterConfig keys, issue
 * #450) and by restart_debugging (stale anchors and unbound function
 * breakpoints), which is why it is named for the rule it applies rather than
 * for the first caller that needed it.
 */
export function successWarning(
  result: Pick<DebugResult, 'success' | 'data'>
): string | undefined {
  return result.success ? result.data?.warning : undefined;
}

/**
 * The one AttachRequest both attach entry points send — attach_to_process and
 * the create_debug_session shortcut (issue #905) — so they cannot drift again.
 * Every key is spelled and forwarded as given: no layer below defaults `host`
 * (every adapter does) or `timeout` (js-debug honours a forwarded one, its
 * own default being 10 s; forcing 30 s on it would out-wait the 20 s verify
 * window, and a dead port would answer the generic verify failure instead of
 * the adapter's own last word, issue #897). An invalid breakOnExceptions
 * throws here, before any session exists. The `satisfies` keeps every key of
 * AttachRequest spelled: a key added there and forgotten here fails to compile.
 */
export function attachRequestFromArgs(args: ToolArguments): AttachRequest {
  const request = {
    port: args.port,
    host: args.host,
    processId: args.processId,
    timeout: args.timeout,
    verifyTimeout: args.verifyTimeout,
    sourcePaths: args.sourcePaths,
    stopOnEntry: args.stopOnEntry,
    justMyCode: args.justMyCode,
    breakOnExceptions: validateBreakOnExceptions(args.breakOnExceptions),
    adapterConfig: args.adapterConfig
  } satisfies Record<keyof AttachRequest, unknown>;
  return request;
}
