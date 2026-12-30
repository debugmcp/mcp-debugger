/**
 * Data retrieval operations for session management including variables,
 * stack traces, and scopes.
 */
import { changedMessage, publish, unreadStop } from './inspection/arrival.js';
import { bindInspection, type BoundStopReader } from './inspection/bound-stop-reader.js';
import {
  Variable,
  StackFrame,
  SessionState,
  AdapterPolicy,
  getPolicyForLanguage,
  DebugLanguage,
  Breakpoint,
  FunctionBreakpoint,
  sameBreakpointFile,
  redactVariableValue,
  extractionFromScope
} from '@debugmcp/shared';
import { SessionManagerCore } from './session-manager-core.js';
import { dapSourcePath } from '../utils/dap-source.js';
import { DapResponseError } from '../proxy/dap-response-error.js';
import { DebugProtocol } from '@vscode/debugprotocol';
import {
  applyVariableCaps,
  mergeTruncationSummaries,
  maxVariablesPerCall,
  VariableTruncationSummary
} from './variable-caps.js';
import {
  FrameAnchorResolver,
  frameSummary,
  type FrameSummary,
  type StackTraceResult
} from './inspection/frame-anchor-resolver.js';

export class InspectionChanged extends Error {
  constructor(readonly state: SessionState, note?: string) {
    super(note ?? changedMessage(state, 'inspection'));
  }
}

export type { FrameSummary, StackTraceResult } from './inspection/frame-anchor-resolver.js';

/** What getLocalVariables / extractLocalsFromResolved return (issue #982 named it). */
export interface LocalVariablesResult {
  variables: Variable[];
  frame: FrameSummary | null;
  scopeName: string | null;
  /**
   * Explains any departure from "the top frame's local scope": the top
   * frame had no locals and a lower frame was anchored instead (issue
   * #468), and/or a sibling scope on the anchor frame supplied the
   * variables because the canonical local scope was empty (issue #548).
   * Both notes may apply; they are joined with '; '.
   */
  anchorNote?: string;
  /**
   * Present when no frame of the resolved stack is program code (issue
   * #1135): the resolver's own verdict (`StackTraceResult.noProgramFrame`),
   * with what the sentence about it needs — the thread, how many frames it
   * reported, and its top frame. The variables are still the ones the
   * adapter reported for `frame`; this says whose frame that is.
   */
  noProgramFrame?: NoProgramFrameVerdict;
  /** A scope read failed; an absent variable cannot be treated as absent from the frame. */
  incomplete?: true;
  truncation?: VariableTruncationSummary;
}

/** The facts behind `ErrorMessages.stopWithoutProgramFrame` for a resolved stack. */
export interface NoProgramFrameVerdict {
  threadId?: number;
  frameCount: number;
  top: FrameSummary;
  /** Some frame is counted out for having no source, not for being runtime (issue #1131). */
  sourceless?: true;
}

/**
 * The resolver's "no program frame" verdict as the inspection answers carry
 * it, or nothing when the stack reaches the program (or has no frame at all).
 */
export function noProgramFrameVerdict(stackResult: StackTraceResult): NoProgramFrameVerdict | undefined {
  const top = stackResult.frames[0];
  if (!stackResult.noProgramFrame || !top) {
    return undefined;
  }
  return {
    ...(typeof stackResult.threadId === 'number' ? { threadId: stackResult.threadId } : {}),
    frameCount: stackResult.totalFrameCount,
    top: frameSummary(top),
    ...(stackResult.sourcelessFrames ? { sourceless: true as const } : {})
  };
}

/**
 * Stack trace frames plus filtering metadata (issue #346): how many frames the
 * adapter reported, how many the language policy hid, and whether the
 * kept-first-frame fallback fired because every frame was internal.
 */
/**
 * Data retrieval functionality for session management
 */
export abstract class SessionManagerData extends SessionManagerCore {
  /**
   * How long the agent-facing stack-trace path keeps polling a PAUSED session
   * whose adapter answers stackTrace with success + zero frames, before
   * returning the honest empty result. Some adapters report the stop before
   * the stack is materialized (netcoredbg after the post-attach pause — the
   * milder sibling of issue #353's 0x80131302), so success-with-0-frames
   * while paused is nearly always a transient race, not truth. The poll exits
   * on the first non-empty answer, so the window costs nothing when the
   * adapter is ready. Follows the attachVerifyTimeoutMs pattern.
   */
  protected pausedStackReadyTimeoutMs = 3000;
  protected pausedStackReadyIntervalMs = 250;

  /** One anchor contract shared by stack, locals, and expression evaluation. */
  protected readonly frameAnchorResolver = (() => {
    const facade = () => this;
    return new FrameAnchorResolver({
      get logger() { return facade().logger; },
      tunables: {
        get pausedStackReadyTimeoutMs() { return facade().pausedStackReadyTimeoutMs; },
        get pausedStackReadyIntervalMs() { return facade().pausedStackReadyIntervalMs; }
      },
      getSession: (sessionId) => this._getSessionById(sessionId),
      selectPolicy: (language) => this.selectPolicy(language)
    });
  })();

  /**
   * Selects the appropriate adapter policy based on language
   */
  protected selectPolicy(language: string | DebugLanguage): AdapterPolicy {
    return getPolicyForLanguage(language);
  }

  /**
   * List the session's breakpoints, optionally filtered to one file (exact
   * path match, same semantics as the per-file DAP re-send). Works in every
   * lifecycle state — including after the debuggee exits — since breakpoints
   * are session state, not debuggee state.
   */
  listBreakpoints(sessionId: string, file?: string): Breakpoint[] {
    const session = this._getSessionById(sessionId);
    let policy: AdapterPolicy | undefined;
    if (file !== undefined) {
      try {
        policy = this.selectPolicy(session.language);
      } catch {
        policy = undefined;
      }
    }
    const breakpoints = Array.from(session.breakpoints.values())
      .filter(bp => file === undefined || sameBreakpointFile(bp.file, file, policy, undefined, dapSourcePath));
    breakpoints.sort((a, b) =>
      a.file === b.file ? a.line - b.line : a.file.localeCompare(b.file)
    );
    return breakpoints;
  }

  /**
   * List the session's function breakpoints (issue #271 phase 3). Not
   * file-scoped — a file filter on list_breakpoints deliberately excludes
   * these; they are session-global.
   */
  listFunctionBreakpoints(sessionId: string): FunctionBreakpoint[] {
    const session = this._getSessionById(sessionId);
    return Array.from(session.functionBreakpoints?.values() ?? [])
      .sort((a, b) => a.functionName.localeCompare(b.functionName));
  }

  /**
   * @param names Optional exact-match, case-sensitive filter (issue #237,
   * least-privilege mode): only variables with these names are returned,
   * redacted, or logged.
   */
  async getVariables(sessionId: string, variablesReference: number, names?: string[]): Promise<Variable[]> {
    return (await this.getVariablesDetailed(sessionId, variablesReference, names)).variables;
  }

  /**
   * getVariables plus size-guard metadata (issues #356/#359): the returned
   * list is capped (variable count, per-value length, total size) and
   * `truncation` reports what was cut, so the tool layer can annotate the
   * response instead of blowing a client's per-result size limit.
   */
  async getVariablesDetailed(sessionId: string, variablesReference: number, names?: string[], reader?: BoundStopReader): Promise<{
    variables: Variable[];
    truncation?: VariableTruncationSummary;
    /** Internal observation status: a failed read is not an empty scope. */
    readFailed?: true;
    /**
     * The adapter's own refusal of the read, when it answered one: a
     * variablesReference from an earlier stop is refused by the Java bridge
     * (issue #1295), and that is not an empty scope either.
     */
    adapterError?: string;
  }> {
    const session = this._getSessionById(sessionId);
    this.logger.info(`[SM getVariables ${sessionId}] Entered. variablesReference: ${variablesReference}, Current state: ${session.state}`);
    
    if (!session.proxyManager || !session.proxyManager.isRunning()) {
      reader?.skip();
      this.logger.warn(`[SM getVariables ${sessionId}] No active proxy.`);
      return { variables: [], readFailed: true };
    }
    if (session.state !== SessionState.PAUSED) {
      reader?.skip();
      this.logger.warn(`[SM getVariables ${sessionId}] Session not paused. State: ${session.state}.`);
      return { variables: [], readFailed: true };
    }
    
    if (!reader) return this.inspect(sessionId, false, bound =>
      this.getVariablesDetailed(sessionId, variablesReference, names, bound));
    try {
      this.logger.info(`[SM getVariables ${sessionId}] Sending DAP 'variables' for variablesReference ${variablesReference}.`);
      const response = await reader.sendDapRequest<DebugProtocol.VariablesResponse>('variables', { variablesReference });
      // Count only — the raw body carries unredacted values (issue #237); the
      // parsed (post-redaction) values are logged below.
      this.logger.info(`[SM getVariables ${sessionId}] DAP 'variables' response received. ${response?.body?.variables?.length ?? 0} variable(s).`);

      if (response?.success !== false && response?.body?.variables) {
        let vars = response.body.variables.map((v: DebugProtocol.Variable) => ({
            name: v.name, value: v.value, type: v.type || "<unknown_type>",
            variablesReference: v.variablesReference,
            expandable: v.variablesReference > 0
        }));
        // Names filter before redaction/logging: unrequested values never
        // leave the raw response object.
        if (names) {
          vars = vars.filter(v => names.includes(v.name));
        }
        // Redaction hook (issue #237): this is the single DAP→Variable
        // mapping point, so get_variables, get_local_variables and child
        // expansion are all covered here, upstream of every log line.
        if (this.redactionEnabled()) {
          vars = vars.map(v => {
            const result = redactVariableValue(v.name, v.value);
            return result.redacted ? { ...v, value: result.value, redacted: true } : v;
          });
        }
        // Size guards LAST (issues #356/#359): after the names filter (an
        // explicit request is never starved by unrelated variables) and
        // after redaction (a cut value can't leak a secret prefix).
        const capped = applyVariableCaps(vars);
        if (capped.truncation) {
          this.logger.info(
            `[SM getVariables ${sessionId}] Truncated response: ` +
              `${capped.truncation.omittedCount} omitted, ${capped.truncation.valueTruncatedCount} values cut.`
          );
        }
        this.logger.info(`[SM getVariables ${sessionId}] Parsed variables:`, capped.variables.map(v => ({name: v.name, value: v.value, type: v.type})));
        return capped;
      }
      this.logger.warn(`[SM getVariables ${sessionId}] No variables in response body for reference ${variablesReference}. Response:`, response);
      return { variables: [], readFailed: true };
    } catch (error) {
      this.logger.error(`[SM getVariables ${sessionId}] Error getting variables:`, error);
      return error instanceof DapResponseError
        ? { variables: [], readFailed: true, adapterError: error.message }
        : { variables: [], readFailed: true };
    }
  }

  async getStackTrace(sessionId: string, threadId?: number, includeInternals: boolean = false): Promise<StackFrame[]> {
    return (await this.frameAnchorResolver.resolveDirect(sessionId, threadId, includeInternals)).frames;
  }

  /**
   * Stack trace plus filtering metadata. Guarantees a non-empty `frames` array
   * whenever the adapter reported any frames: if the language policy filters
   * every frame as internal (issue #346 — e.g. a goroutine paused entirely in
   * Go runtime frames), the top unfiltered frame is kept so the agent always
   * has a frameId to anchor scopes/evaluate, and `hiddenFrameCount` +
   * `allFramesInternal` let the response say what was hidden.
   *
   * Thread contract: `opts.ensureStackReady` is the caller's permission to
   * re-anchor — an empty stack then gets the bounded readiness retry and may
   * switch to a sibling thread that has frames (the implicit MCP path, which
   * resolved `threadId` itself), and a `pause` reported on a thread with no
   * program frame may switch to the first sibling whose stack reaches the
   * program (issue #898). Without it, an explicitly requested thread is
   * never re-anchored: an empty answer is only *described* (issue #553).
   */
  async getStackTraceDetailed(
    sessionId: string,
    threadId?: number,
    includeInternals: boolean = false,
    opts?: { ensureStackReady?: boolean; reader?: BoundStopReader }
  ): Promise<StackTraceResult> {
    return opts?.reader
      ? this.frameAnchorResolver.resolve(sessionId, threadId, includeInternals, { ...opts, reader: opts.reader })
      : this.frameAnchorResolver.resolveDirect(sessionId, threadId, includeInternals, opts?.ensureStackReady);
  }

  async getScopes(sessionId: string, frameId: number): Promise<DebugProtocol.Scope[]> {
    return (await this.getScopesDetailed(sessionId, frameId)).scopes;
  }

  /**
   * Scopes plus the adapter's own refusal, when it answered one: a frame id
   * from an earlier stop is refused by the Java bridge (issue #1295), and
   * that is not a frame without scopes. An adapter's successful empty answer
   * stays `{ scopes: [] }`.
   */
  async getScopesDetailed(sessionId: string, frameId: number): Promise<{ scopes: DebugProtocol.Scope[]; adapterError?: string }> {
    const session = this._getSessionById(sessionId);
    if (session.state !== SessionState.PAUSED || !session.proxyManager?.isRunning()) return { scopes: [] };
    return this.inspect(sessionId, false, async reader => {
      const { scopes, adapterError } = await this.readScopes(sessionId, frameId, 'public', reader);
      return adapterError !== undefined ? { scopes, adapterError } : { scopes };
    });
  }

  /** Internal frame-walk probe: an unsupported/frameless candidate is expected. */
  private async probeScopes(sessionId: string, frameId: number, reader: BoundStopReader): Promise<{
    scopes: DebugProtocol.Scope[];
    readFailed?: true;
  }> {
    return this.readScopes(sessionId, frameId, 'probe', reader);
  }

  private async readScopes(
    sessionId: string,
    frameId: number,
    purpose: 'public' | 'probe',
    reader: BoundStopReader
  ): Promise<{ scopes: DebugProtocol.Scope[]; readFailed?: true; adapterError?: string }> {
    const session = this._getSessionById(sessionId);
    const prefix = purpose === 'public' ? 'getScopes' : 'scopeProbe';
    this.logger.info(`[SM ${prefix} ${sessionId}] Entered. frameId: ${frameId}, Current state: ${session.state}`);
    
    if (!session.proxyManager || !session.proxyManager.isRunning()) { 
      reader?.skip();
      this.logger.warn(`[SM ${prefix} ${sessionId}] No active proxy.`); 
      return { scopes: [], readFailed: true };
    }
    if (session.state !== SessionState.PAUSED) { 
      reader?.skip();
      this.logger.warn(`[SM ${prefix} ${sessionId}] Session not paused. State: ${session.state}.`); 
      return { scopes: [], readFailed: true };
    }
    
    try {
      this.logger.info(`[SM ${prefix} ${sessionId}] Sending DAP 'scopes' for frameId ${frameId}.`);
      const response = await reader.sendDapRequest<DebugProtocol.ScopesResponse>('scopes', { frameId });
      this.logger.info(`[SM ${prefix} ${sessionId}] DAP 'scopes' response received. Body:`, response?.body);
      // A refusal never reaches this line: the bound reader throws it as a
      // DapResponseError (bound-stop-reader.ts), handled below.
      if (response && response.body && response.body.scopes) {
        this.logger.info(`[SM getScopes ${sessionId}] Parsed scopes:`, response.body.scopes.map(s => ({name: s.name, ref: s.variablesReference, expensive: s.expensive })));
        return { scopes: response.body.scopes };
      }
      const logMissing = purpose === 'public' ? this.logger.warn.bind(this.logger) : this.logger.debug.bind(this.logger);
      logMissing(`[SM ${prefix} ${sessionId}] No scopes in response body for frameId ${frameId}.`, response);
      return { scopes: [], readFailed: true };
    } catch (error) {
      if (purpose === 'public') {
        this.logger.error(`[SM getScopes ${sessionId}] Error getting scopes:`, error);
      } else {
        this.logger.debug(
          `[SM scopeProbe ${sessionId}] Frame ${frameId} did not provide scopes: ${error instanceof Error ? error.message : String(error)}`
        );
      }
      return error instanceof DapResponseError
        ? { scopes: [], readFailed: true, adapterError: error.message }
        : { scopes: [], readFailed: true };
    }
  }

  /**
   * Get local variables for the current or specified stack frame.
   * This is a convenience method that orchestrates getting stack trace,
   * scopes, and variables, then delegates to the adapter policy to extract
   * just the local variables.
   *
   * @param names Optional exact-match, case-sensitive filter (issue #237),
   * applied to the final extracted locals — the policy's scope traversal
   * still sees everything it needs to pick the right scopes.
   */
  async getLocalVariables(sessionId: string, includeSpecial: boolean = false, names?: string[]): Promise<LocalVariablesResult> {
    const session = this._getSessionById(sessionId);
    this.logger.info(`[SM getLocalVariables ${sessionId}] Entered. includeSpecial: ${includeSpecial}, Current state: ${session.state}`);

    // Validate session state
    if (!session.proxyManager || !session.proxyManager.isRunning()) {
      this.logger.warn(`[SM getLocalVariables ${sessionId}] No active proxy.`);
      return { variables: [], frame: null, scopeName: null };
    }
    if (session.state !== SessionState.PAUSED) {
      this.logger.warn(`[SM getLocalVariables ${sessionId}] Session not paused. State: ${session.state}.`);
      return { variables: [], frame: null, scopeName: null };
    }

    return this.inspect(sessionId, true, async reader => {
      const stack = await this.frameAnchorResolver.resolve(sessionId, undefined, false, { ensureStackReady: true, reader });
      return this.extractLocalsFromResolved(sessionId, stack, { includeSpecial, names, reader });
    });
  }

  // A numeric DAP handle has no generation. Never replay one against a
  // replacement stop. Locals can instead repeat the entire walk.
  private async inspect<T extends DebugProtocol.Scope[] | { scopes: DebugProtocol.Scope[]; adapterError?: string } | { variables: Variable[]; frame?: FrameSummary | null }>(
    sessionId: string, locals: boolean, read: (reader: BoundStopReader) => Promise<T>
  ): Promise<T> {
    const session = this._getSessionById(sessionId);
    for (let attempt = 0; attempt < (locals ? 2 : 1); attempt++) {
      const reader = bindInspection({ getSession: id => this._getSessionById(id) }, session, locals ? 'optionalLocals' : undefined);
      if (!reader) {
        if (!attempt) throw new InspectionChanged(session.state, session.proxyManager?.loss?.note ?? unreadStop);
        break;
      }
      try {
        const answer = await read(reader);
        if (publish(reader, session, 'inspection')) return answer;
        if (reader.current()) {
          // Preserve a stable empty/error answer (including adapter refusals).
          // A skipped read can never publish a frame or partial values.
          const empty = Array.isArray(answer) ? !answer.length
            : 'scopes' in answer ? !answer.scopes.length
              : !answer.frame && !answer.variables.length;
          if (empty) return answer;
          break;
        }
      } catch (error) {
        if (reader.current()) throw error;
      }
    }
    throw new InspectionChanged(session.state, session.proxyManager?.loss?.note);
  }

  /**
   * The body of getLocalVariables behind an already-resolved stack (issue
   * #982): the stop snapshot composes locals from the landing read's own
   * resolver result, so nothing re-resolves. `maxFrames` caps both the
   * per-frame scopes probe and the #468 walk-down — a snapshot on a deep
   * stack must not fan out a scopes request per frame.
   */
  protected async extractLocalsFromResolved(
    sessionId: string,
    stackResult: StackTraceResult,
    opts: { includeSpecial?: boolean; names?: string[]; maxFrames?: number; reader: BoundStopReader }
  ): Promise<LocalVariablesResult> {
    const session = this._getSessionById(sessionId);
    const includeSpecial = opts.includeSpecial ?? false;
    const names = opts.names;
    try {
      const allFrames = stackResult.frames;
      const stackFrames = opts.maxFrames !== undefined ? allFrames.slice(0, opts.maxFrames) : allFrames;
      if (!stackFrames || stackFrames.length === 0) {
        this.logger.warn(`[SM getLocalVariables ${sessionId}] No stack frames available.`);
        // Why the stack is empty, and what helps, is the resolver's to say
        // and it has said it (issue #1132: a Dart isolate idle between
        // events). Dropped here, the tool fell back on a remedy that names
        // threads and re-pausing, which that adapter's note exists to refute.
        return {
          variables: [],
          frame: null,
          scopeName: null,
          ...(stackResult.note ? { anchorNote: stackResult.note } : {})
        };
      }

      const topFrame = stackFrames[0];
      this.logger.info(`[SM getLocalVariables ${sessionId}] Top frame: ${topFrame.name} at ${topFrame.file}:${topFrame.line}`);

      // Step 2: Collect all scopes for all frames (may need multiple frames for closures)
      const scopesMap: Record<number, DebugProtocol.Scope[]> = {};
      const failedScopeFrames = new Set<number>();
      for (const frame of stackFrames) {
        const scopeResult = await this.probeScopes(sessionId, frame.id, opts.reader);
        if (scopeResult.readFailed) failedScopeFrames.add(frame.id);
        const scopes = scopeResult.scopes;
        if (scopes && scopes.length > 0) {
          scopesMap[frame.id] = scopes;
        }
      }
      
      // Step 3: Collect variables frame-by-frame — budget-aware (issue
      // #356) and anchor-aware (issues #468/#594). Stop as soon as a frame
      // yields usable locals; walking every async/runtime frame after the
      // answer is already known is both wasteful and unsafe (an unrelated
      // lower-frame formatter can hang the entire inspection). The `names`
      // filter remains authoritative for the top frame, so explicit-name
      // requests never walk down to a caller.
      const variablesMap: Record<number, Variable[]> = {};
      const truncationByScope = new Map<number, VariableTruncationSummary | undefined>();
      let fetchedCount = 0;
      let scopeFetchesSkipped = 0;
      let scopeReadFailed = false;
      const fetchBudget = maxVariablesPerCall();
      const policy = this.selectPolicy(session.language);
      for (let frameIndex = 0; frameIndex < stackFrames.length; frameIndex++) {
        const frame = stackFrames[frameIndex];
        // Discovery probes lower frames up front, but their failures do not
        // affect locals found above them. Only reads on the traversed path
        // can make this answer incomplete.
        scopeReadFailed ||= failedScopeFrames.has(frame.id);
        const scopes = scopesMap[frame.id];
        if (!scopes) continue;
        for (const scope of scopes) {
          if (scope.variablesReference <= 0) continue;
          if (fetchedCount >= fetchBudget) {
            scopeFetchesSkipped++;
            continue;
          }
          const detailed = await this.getVariablesDetailed(sessionId, scope.variablesReference, names, opts.reader);
          // An empty failed scope may be absent from the policy's selected
          // refs (e.g. a JS Block beside a readable Local). Keep this status
          // independently of truncation attributed to contributing scopes.
          scopeReadFailed ||= detailed.readFailed === true;
          truncationByScope.set(scope.variablesReference, detailed.truncation);
          fetchedCount += detailed.variables.length;
          if (detailed.variables.length > 0) {
            variablesMap[scope.variablesReference] = detailed.variables;
          }
        }

        const framesAtAnchor = stackFrames.slice(frameIndex);
        const extraction = policy.extractLocalVariables
          ? policy.extractLocalVariables(
              framesAtAnchor,
              scopesMap,
              variablesMap,
              includeSpecial
            )
          : undefined;
        const fallbackHasVariables = !policy.extractLocalVariables && scopes.some(
          scope =>
            !scope.name.toLowerCase().includes('global') &&
            (variablesMap[scope.variablesReference]?.length ?? 0) > 0
        );
        if (
          names !== undefined ||
          (extraction?.variables.length ?? 0) > 0 ||
          fallbackHasVariables ||
          fetchedCount >= fetchBudget
        ) {
          break;
        }
      }
      if (scopeFetchesSkipped > 0) {
        this.logger.info(
          `[SM getLocalVariables ${sessionId}] Skipped ${scopeFetchesSkipped} scope fetch(es) after hitting the ${fetchBudget}-variable budget.`
        );
      }
      
      // Step 4: Extract local variables using the adapter policy. Policies
      // anchor to the first frame of the list they receive, so extraction is
      // parameterized by anchor: slicing the frame list re-anchors it.
      const extractAt = (frames: StackFrame[]): {
        localVars: Variable[];
        scopeRefs: number[];
        scopeName: string | null;
        scopeNote?: string;
      } => {
        const anchor = frames[0];
        if (policy.extractLocalVariables) {
          const extraction = policy.extractLocalVariables(frames, scopesMap, variablesMap, includeSpecial);
          if (extraction.variables.length === 0 && extraction.note) {
            return {
              localVars: [],
              scopeRefs: [],
              scopeName: null,
              scopeNote: extraction.note
            };
          }

          // Report the ACTUAL scope name the adapter returned, not the policy's
          // canonical name — adapters may annotate it (e.g. Delve's "Locals
          // (warning: optimized function)") and that annotation matters to the
          // caller. Fall back to the canonical name when no scope matches.
          const canonicalNames = policy.getLocalScopeName
            ? ([] as string[]).concat(policy.getLocalScopeName())
            : [];
          const anchorScopes = scopesMap[anchor.id] || [];
          const matchesCanonicalName = (scopeName: string, canonicalName: string): boolean =>
            scopeName === canonicalName ||
            scopeName.startsWith(canonicalName + ' ') ||
            (canonicalName.endsWith(':') && scopeName.startsWith(canonicalName));
          // Rank by the policy's preference order, not the adapter's scope
          // order: an adapter listing e.g. "Closure (fn)" ahead of "Local"
          // must not make Closure the canonical scope and Local the
          // "fallback", or the note below would misreport every call.
          const canonicalScope = canonicalNames
            .map(canonicalName => anchorScopes.find(scope => matchesCanonicalName(scope.name, canonicalName)))
            .find((scope): scope is DebugProtocol.Scope => scope !== undefined);
          // The policy names the scopes it SELECTED. When the canonical scope
          // is among them it stays the reported one even if a sibling was
          // merged in ahead of it (js-debug's Block + Local, issue #558):
          // 'Local' with no note is the honest answer for a frame whose own
          // local scope took part — which is why a policy lists a selected
          // scope that happened to contribute no variables (all filtered, or
          // emptied by the `names` filter) rather than dropping it.
          // Otherwise the FIRST REF the policy listed is what the caller got;
          // read in scopeRefs order, not adapter order, because the policy's
          // order is the presentation order it promised.
          // No `variables.length > 0` guard: the contract is "no variables
          // implies no scopeRefs" (invariants 11/12, enforced by
          // extractionFromScope), so an empty result lists nothing to match.
          const contributingScope =
            canonicalScope && extraction.scopeRefs.includes(canonicalScope.variablesReference)
              ? canonicalScope
              : extraction.scopeRefs
                  .map(ref => anchorScopes.find(scope => scope.variablesReference === ref))
                  .find((scope): scope is DebugProtocol.Scope => scope !== undefined);
          const matchedScope = contributingScope ?? canonicalScope;
          const scopeNote = contributingScope && canonicalScope && contributingScope !== canonicalScope
            ? (
                `The ${canonicalScope.name} scope on frame '${anchor.name}' had no usable local variables; ` +
                `showing ${contributingScope.name} from the same frame instead`
              )
            : undefined;
          return {
            localVars: extraction.variables,
            scopeRefs: extraction.scopeRefs,
            scopeName: matchedScope?.name ?? canonicalNames[0] ?? null,
            ...(scopeNote ? { scopeNote } : {})
          };
        }
        // Fallback: use first non-global scope from the anchor frame
        const anchorScopes = scopesMap[anchor.id] || [];
        const localScope = anchorScopes.find(s => !s.name.toLowerCase().includes('global'));
        if (!localScope) {
          return { localVars: [], scopeRefs: [], scopeName: null };
        }
        // Built through the shared helper so this branch obeys the same
        // "no variables implies no scopeRefs" rule the policies do — naming a
        // scope that supplied nothing would let its truncation summary reach
        // a response none of its variables did (issue #438).
        const fallback = extractionFromScope(
          localScope,
          variablesMap[localScope.variablesReference] || []
        );
        return {
          localVars: fallback.variables,
          scopeRefs: fallback.scopeRefs,
          scopeName: localScope.name
        };
      };

      let anchorIndex = 0;
      let { localVars, scopeRefs, scopeName, scopeNote } = extractAt(stackFrames);

      // A pause inside a runtime/stdlib frame (blocking syscall, sleep) puts
      // an empty-locals frame on top while the user frame sits just below —
      // and its scopes are already fetched. Walk down to the first frame
      // that yields locals rather than returning an empty result the caller
      // cannot act on (issue #468). Skipped under an explicit `names` filter,
      // where "nothing matched in the top frame" is the honest answer.
      if (localVars.length === 0 && names === undefined) {
        for (let k = 1; k < stackFrames.length; k++) {
          const attempt = extractAt(stackFrames.slice(k));
          if (attempt.localVars.length > 0) {
            anchorIndex = k;
            localVars = attempt.localVars;
            scopeRefs = attempt.scopeRefs;
            scopeName = attempt.scopeName;
            scopeNote = attempt.scopeNote;
            this.logger.info(
              `[SM getLocalVariables ${sessionId}] Top frame '${topFrame.name}' had no locals; anchored to frame #${k} '${stackFrames[k].name}'.`
            );
            break;
          }
        }
      }
      const anchorFrame = stackFrames[anchorIndex];
      
      // Attribute per-scope truncation to the scopes the policy SELECTED
      // (issue #438): it names them in the extraction's scopeRefs, so nothing
      // has to be reconstructed from object identity. Cuts in the fan-out
      // scopes the policy discarded (Global/Closure, and every lower frame's)
      // never reached the response and must not be reported as cuts in it.
      // A selected scope that contributed no variables normally has no summary
      // either, so listing it to keep it nameable (issue #558) is free.
      // Read before the names filter so an explicit-names request cannot
      // break the attribution.
      const contributingSummaries: Array<VariableTruncationSummary | undefined> =
        scopeRefs.map(ref => truncationByScope.get(ref));

      if (names) {
        localVars = localVars.filter(v => names.includes(v.name));
      }

      this.logger.info(`[SM getLocalVariables ${sessionId}] Found ${localVars.length} local variables.`);

      // Cap the final extracted list too (policies may merge several scopes)
      // and surface every truncation that reached this response.
      const cappedLocals = applyVariableCaps(localVars);
      const truncation = mergeTruncationSummaries([
        ...contributingSummaries,
        cappedLocals.truncation,
        scopeFetchesSkipped > 0
          ? { omittedCount: 0, valueTruncatedCount: 0, scopesSkipped: scopeFetchesSkipped }
          : undefined
      ]);

      const anchorNotes: string[] = stackResult.note ? [stackResult.note] : [];
      const paused = stackResult.pausedFrame;
      if (paused?.kept && anchorIndex > 0) {
        // The kept paused frame had nothing to show (issue #672): name both
        // anchors in one sentence rather than "kept as frame 0" followed by
        // "showing frame #k instead".
        const pf = paused.frame;
        anchorNotes.push(
          `Paused inside an internal frame '${pf.name}' (${pf.file}:${pf.line}), which has no local variables; ` +
          `showing frame #${anchorIndex} '${anchorFrame.name}' instead (evaluate_expression still anchors on the paused frame)`
        );
      } else {
        if (paused && stackResult.pausedFrameNote) {
          // Advice that fits this tool: it has neither includeInternals nor
          // frameId, so point at the tools that take a frame id.
          anchorNotes.push(
            paused.kept
              ? stackResult.pausedFrameNote
              : `${stackResult.pausedFrameNote} Use evaluate_expression or get_scopes with frameId ${paused.frame.id} to inspect it.`
          );
        }
        if (anchorIndex > 0) {
          // "runtime/stdlib" only where the policy says so (issue #1131). The
          // sentence used to say it of every top frame without locals, which
          // a frame the policy keeps is not shown to be: it may be the
          // caller's own function before its first assignment, or code the
          // debugger has no source for.
          const runtime = policy.isInternalFrame?.(topFrame) === true;
          anchorNotes.push(
            `Top frame '${topFrame.name}' has no local variables${runtime ? ' (runtime/stdlib frame)' : ''}; ` +
            `showing frame #${anchorIndex} '${anchorFrame.name}' instead`
          );
        }
      }
      if (scopeNote) {
        anchorNotes.push(scopeNote);
      }
      if (scopeReadFailed) {
        anchorNotes.push('Some variable scopes could not be read; the locals list may be incomplete');
      }

      // No frame of this stack is program code (issue #1135): the variables
      // are a runtime frame's, and the answer must be able to say so.
      const noProgramFrame = noProgramFrameVerdict(stackResult);

      return {
        variables: cappedLocals.variables,
        frame: frameSummary(anchorFrame),
        scopeName,
        ...(anchorNotes.length > 0 ? { anchorNote: anchorNotes.join('; ') } : {}),
        ...(noProgramFrame ? { noProgramFrame } : {}),
        ...(scopeReadFailed ? { incomplete: true as const } : {}),
        ...(truncation ? { truncation } : {})
      };
      
    } catch (error) {
      // Do not flatten failures (e.g. a stack trace that could not be
      // retrieved) into an empty-but-successful result (issue #124).
      this.logger.error(`[SM getLocalVariables ${sessionId}] Error getting local variables:`, error);
      throw error instanceof Error ? error : new Error(String(error));
    }
  }
}
