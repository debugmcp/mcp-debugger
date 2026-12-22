import { bindStop } from './session/inspection/bound-stop-reader.js';
import { changedMessage, publish, unreadStop } from './session/inspection/arrival.js';
/**
 * Debug MCP Server - Main Server Implementation
 *
 * Tool schemas, argument coercion, dispatch and the per-tool handlers live in
 * the sibling directory src/server/ (NodeNext resolves ./server.js and
 * ./server/x.js without conflict).
 */
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { buildServerInstructions } from './skill-content.js';
import { getVersion } from './cli/version.js';
import {
  ContentAddressingNotSupportedError,
  SessionNotFoundError,
  SessionTerminatedError,
  UnsupportedFeatureError,
  ProxyNotRunningError
} from './errors/debug-errors.js';
import { ErrorMessages } from './utils/error-messages.js';
import { SessionManager, SessionManagerConfig } from './session/session-manager.js';
import type { CloseSessionOutcome, DebugResult, LaunchResultData, StepResultData, WaitForStopResultData } from './session/session-manager-core.js';
import { LocalVariablesResult, StackTraceResult } from './session/session-manager-data.js';
import { VariableTruncationSummary } from './session/variable-caps.js';
import { createProductionDependencies } from './container/dependencies.js';
import { ContainerConfig } from './container/types.js';
import {
    DebugSessionInfo,
    Variable,
    DebugLanguage,
    Breakpoint,
    FunctionBreakpoint,
    isSessionTerminated,
    isTerminalSessionState,
    SessionState,
    IEnvironment,
    IFileSystem,
    ILogger,
    ExceptionBreakMode,
    runGuard
} from '@debugmcp/shared';
import { DebugProtocol } from '@vscode/debugprotocol';
import path from 'path';
import { SimpleFileChecker, createSimpleFileChecker, FileExistenceResult } from './utils/simple-file-checker.js';
import { LineReader, createLineReader } from './utils/line-reader.js';
import { BuildStalenessChecker, createBuildStalenessChecker } from './session/breakpoints/build-staleness.js';
import { isForeignAttach } from './server/handlers/shared.js';
import { runFactsOf } from './session/run-facts.js';
import { isLanguageDisabled } from './utils/language-config.js';
import { ValidationResultCache, resolveBackendVersion } from './utils/language-availability.js';
import { isContainerMode, isContainerRuntime, getWorkspaceRoot } from './utils/container-path-utils.js';
import {
  getBpAddressingMode,
  supportsStatementAnchors,
  supportsLoudSnapping
} from './utils/bp-addressing.js';
import { isRedactionEnabled } from './utils/redaction-mode.js';
import { isSnapshotEnabled } from './utils/snapshot-mode.js';
import { getVariableAccessMode } from './utils/variable-access.js';
import { assertLineContent, resolveStatement, stripTrailingComment } from './utils/breakpoint-resolver.js';
import { outputResourceUri } from './server/output-resources.js';
import { NotificationHub } from './server/notification-hub.js';
import { describeIdleWindow, resolveIdlePolicy, type IdlePolicy } from './session/idle-policy.js';
import {
  discoverSupportedLanguages,
  buildLanguageMetadata,
  LanguageMetadata
} from './server/language-discovery.js';
import type { ToolContext, SetBreakpointRequest } from './server/tool-context.js';

export { coerceToolArguments } from './server/tool-arguments.js';
export type { SetBreakpointRequest };

/**
 * Configuration options for the Debug MCP Server
 */
export interface DebugMcpServerOptions {
  logLevel?: string;
  logFile?: string;
}

/**
 * The debug core (issue #1025, step 2): the dependency container, the
 * SessionManager, the per-process services and the notification hub, shared by
 * every protocol facade in the process. It owns no SDK Server: the CLI
 * commands build one per connection or request with
 * `createProtocolServer(core, …)` (src/server/protocol-facade.ts).
 */
export class DebugMcpServer implements ToolContext {
  /** @internal ToolContext dependency; read live by the tool handlers. */
  public readonly sessionManager: SessionManager;
  /** @internal ToolContext dependency; read live by the tool handlers. */
  public readonly logger: ILogger;
  /** Detaches this server's logger from the shared file transport on stop() (issue #404). */
  private readonly disposeLogger?: () => void;
  /** @internal ToolContext dependency; read live by the tool handlers. */
  public readonly fileChecker: SimpleFileChecker;
  /** @internal ToolContext dependency; read live by the tool handlers. */
  public readonly lineReader: LineReader;
  /** @internal ToolContext dependency; read live by the tool handlers. */
  public readonly buildStaleness: BuildStalenessChecker;
  /** @internal ToolContext dependency; read live by the tool handlers. */
  public readonly environment: IEnvironment;
  /** The file system the resource handlers read proxy-log tails through. */
  public readonly fileSystem: IFileSystem;
  /**
   * The release version every facade advertises (clients and the MCP Registry
   * show it; the Docker bundle reads it baked in, issue #1054). Read once here:
   * the helper walks the file system, and a facade is built per request.
   */
  public readonly version: string;
  /**
   * The MCP `instructions` every facade advertises. Mode-gated (issue #271):
   * the handshake must not teach restricted addressing features. Env is
   * process-stable, so construction time is fine. Redaction state rides along
   * (issue #237) so agents aren't surprised by <redacted:...> placeholders.
   */
  public readonly instructions: string;

  // Debuggee-output resource notifications (issue #218), fanned out to every
  // facade's sink by the one hub (issue #1025, step 2).
  /** @internal ToolContext dependency; read live by the tool handlers. */
  public readonly notifications: NotificationHub;
  /** @internal ToolContext dependency; read live by the tool handlers. */
  public readonly validationCache = new ValidationResultCache();

  /** The idle policy in force (issue #1025, step 2); `idleMs` 0 = off. */
  public readonly idlePolicy: IdlePolicy;
  private idleSweepTimer?: NodeJS.Timeout;
  private idleSweepInFlight = false;
  /**
   * Whether a client is attending the process right now (an open legacy SSE
   * stream or a modern subscriptions/listen stream): while one is, the sweep
   * closes nothing. The transport layer supplies it; the default says nobody is.
   */
  private attendedSupplier: () => boolean = () => false;
  /** The 2026-07-28 clients already named in the log, by identity; bounded. */
  private readonly identifiedClients = new Set<string>();
  private static readonly IDENTIFIED_CLIENT_LIMIT = 256;

  /** @internal Language discovery is a ToolContext service; see src/server/language-discovery.ts. */
  public async getSupportedLanguagesAsync(): Promise<string[]> {
    return discoverSupportedLanguages(this.getAdapterRegistry(), this.logger);
  }

  /** @internal Language metadata is a ToolContext service; see src/server/language-discovery.ts. */
  public async getLanguageMetadata(): Promise<LanguageMetadata[]> {
    return buildLanguageMetadata(await this.getSupportedLanguagesAsync());
  }

  /**
   * Session gate for tools that need a LIVE debuggee (execution control —
   * all but wait_for_stop, see validateSessionExists — pause, threads,
   * inspection, evaluate, source context, mirror): an unknown
   * id throws SessionNotFoundError, a lifecycle-TERMINATED session throws
   * SessionTerminatedError. A TERMINATED-but-present session is the
   * between-launches state (the program exited, or only a dry run ran), so
   * tools that prepare the next launch or read the last one use
   * validateSessionExists instead (issues #793, #806).
   * @internal ToolContext service.
   */
  public validateSession(sessionId: string): void {
    const session = this.validateSessionExists(sessionId);
    if (isSessionTerminated(session)) {
      throw new SessionTerminatedError(sessionId);
    }
  }

  /**
   * Existence-only gate: start_debugging, restart_debugging, set_breakpoint,
   * set_breakpoint {function} and wait_for_stop accept a terminated-but-unclosed
   * session — the first four prepare the next launch, the last reports how the
   * finished one ended (issue #849).
   * The launcher tears down any leftover proxy and resets the per-launch state
   * itself (DebugLauncher.launch), and a breakpoint set between launches is
   * stored verified:false and applied by the next launch, whose response
   * carries the adapter's own answer (issues #793, #806). list/remove/
   * clear_breakpoints and get_output rely on the SessionManager's own lookup
   * for the same reason. Returns the session so validateSession builds on
   * the same lookup (facade-only; handlers reach it through the tool methods).
   * @internal
   */
  public validateSessionExists(sessionId: string): NonNullable<ReturnType<SessionManager['getSession']>> {
    const session = this.sessionManager.getSession(sessionId);
    if (!session) {
      // Typed subclass of McpError (same code/message) so per-tool catch blocks
      // can convert session-lifecycle failures into {success: false} results
      throw new SessionNotFoundError(sessionId);
    }
    return session;
  }

  /**
   * Hybrid logpoint gating (issue #235): a known-unsupported adapter — the
   * live DAP capabilities (post-launch) or the static policy rules out
   * logpoints — is a hard error; known-supported passes;
   * unknown support passes with a warning and is re-checked against the
   * adapter's real capabilities at launch (drift warning).
   * @internal ToolContext service.
   */
  public async validateLogPointSupport(
    sessionId: string,
    logMessage?: string,
    condition?: string
  ): Promise<{ warning?: string; capabilityWarning?: string; policyNote?: string }> {
    const session = this.sessionManager.getSession(sessionId);
    const liveCaps = session?.adapterCapabilities;
    const policy = this.sessionManager.getSessionPolicy(sessionId);
    const language = session?.language ?? policy.name;
    // A policy that compiles logpoints itself (js-debug, issue #850) or guards
    // against an engine abort (CodeLLDB 1.12.3, issue #1358) checks the message
    // up front, so a malformed or aborting message is refused here — like an
    // expectedContent mismatch — instead of surfacing only in stderr or killing
    // the adapter at hit time. A synchronous `unchecked` note passes through in
    // `policyNote` (and `warning`). A check that needs the program's runtime
    // (Python, issue #1334) runs in the session layer, with the run's checker,
    // and refuses nothing.
    let policyNote: string | undefined;
    const compileCheck = async (): Promise<void> => {
      if (logMessage === undefined || !policy.logpoints?.validate) {
        return;
      }
      const liveGate = this.sessionManager.activeRunGate?.(sessionId);
      const backendVersion =
        liveGate?.backendVersion !== undefined
          ? liveGate.backendVersion
          : await resolveBackendVersion(String(language), this.getAdapterRegistry());
      // The one fail-open rule (`runGuard`), the funnel's: a check that throws sends the message unchecked.
      const guarded = runGuard(() =>
        policy.logpoints!.validate!(logMessage, condition, undefined, {
          backendVersion,
          runConfig: liveGate?.runConfig
        })
      );
      const verdict = guarded.ok ? guarded.value : ({ status: 'unchecked', note: guarded.note } as const);
      if (verdict instanceof Promise) {
        verdict.catch(() => undefined);
        return;
      }
      if (verdict?.status === 'refused') {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, ErrorMessages.invalidLogpoint(verdict.reason));
      }
      if (verdict?.status === 'unchecked') {
        policyNote = verdict.note;
      }
    };

    const buildGateOutcome = (
      capabilityWarning?: string
    ): { warning?: string; capabilityWarning?: string; policyNote?: string } => {
      const combined = [capabilityWarning, policyNote].filter(Boolean).join('; ');
      return {
        ...(combined.length > 0 ? { warning: combined } : {}),
        ...(capabilityWarning !== undefined ? { capabilityWarning } : {}),
        ...(policyNote !== undefined ? { policyNote } : {})
      };
    };

    if (liveCaps) {
      if (liveCaps.supportsLogPoints === true) {
        await compileCheck();
        return buildGateOutcome();
      }
      throw new UnsupportedFeatureError('Logpoints (logMessage)', String(language),
        'the adapter did not advertise supportsLogPoints');
    }
    if (policy.logpoints?.supported === false) {
      throw new UnsupportedFeatureError('Logpoints (logMessage)', String(language));
    }
    await compileCheck();
    if (policy.logpoints?.supported === true) {
      return buildGateOutcome();
    }
    return buildGateOutcome(
      `Logpoint support for ${String(language)} is unknown; it will be validated against the adapter's capabilities at launch`
    );
  }

  /**
   * Standalone breakpoint-condition check (issue #1358): refuses conditions
   * that would panic the pinned engine at breakpoint-set time (CodeLLDB 1.12.3
   * `.N` `u32` overflow on line and function breakpoints).
   * @internal ToolContext service.
   */
  public async validateBreakpointCondition(
    sessionId: string,
    condition?: string
  ): Promise<{ policyNote?: string }> {
    if (condition === undefined) {
      return {};
    }
    const session = this.sessionManager.getSession(sessionId);
    const policy = this.sessionManager.getSessionPolicy(sessionId);
    if (!policy.logpoints?.validateCondition) {
      return {};
    }
    const language = session?.language ?? policy.name;
    const liveGate = this.sessionManager.activeRunGate?.(sessionId);
    const backendVersion =
      liveGate?.backendVersion !== undefined
        ? liveGate.backendVersion
        : await resolveBackendVersion(String(language), this.getAdapterRegistry());
    const guarded = runGuard(() =>
      policy.logpoints!.validateCondition!(condition, undefined, {
        backendVersion,
        runConfig: liveGate?.runConfig
      })
    );
    const verdict = guarded.ok ? guarded.value : ({ status: 'unchecked', note: guarded.note } as const);
    if (verdict?.status === 'refused') {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        ErrorMessages.invalidBreakpointCondition(verdict.reason)
      );
    }
    if (verdict?.status === 'unchecked') {
      return { policyNote: verdict.note };
    }
    return {};
  }

  /**
   * Function-breakpoint gating (issue #271 phase 3). Same hybrid shape as
   * validateLogPointSupport with one deliberate difference: the STATIC policy
   * verdict is checked FIRST. The policy encodes what the adapter and our
   * plumbing can actually deliver, so an explicit policy false must beat
   * whatever the live capabilities claim.
   * @internal ToolContext service.
   */
  public validateFunctionBreakpointSupport(sessionId: string): { warning?: string } {
    const session = this.sessionManager.getSession(sessionId);
    const liveCaps = session?.adapterCapabilities;
    const policy = this.sessionManager.getSessionPolicy(sessionId);
    const language = session?.language ?? policy.name;

    if (policy.supportsFunctionBreakpoints === false) {
      throw new UnsupportedFeatureError('Function breakpoints', String(language));
    }
    // CDP-delivered function breakpoints (issue #295): our proxy arms them out
    // of band, so the adapter's live capability bit is irrelevant — js-debug
    // will always report supportsFunctionBreakpoints: false.
    if (policy.supportsFunctionBreakpoints === true && policy.functionBreakpointsVia === 'cdp') {
      return {};
    }
    if (liveCaps) {
      if (liveCaps.supportsFunctionBreakpoints === true) {
        return {};
      }
      throw new UnsupportedFeatureError('Function breakpoints', String(language),
        'the adapter did not advertise supportsFunctionBreakpoints');
    }
    if (policy.supportsFunctionBreakpoints === true) {
      return {};
    }
    return {
      warning: `Function breakpoint support for ${String(language)} is unknown; it will be validated against the adapter's capabilities at launch`
    };
  }

  // Core business logic methods — delegated to by the MCP tool dispatch handler
  // (CallToolRequestSchema); public so they are also accessible for testing/external use
  public async createDebugSession(params: { language: DebugLanguage; name?: string; executablePath?: string; ownerKey?: string; }): Promise<DebugSessionInfo> {
    // Validate language support using dynamic discovery
    const supported = await this.getSupportedLanguagesAsync();
    const requested = params.language as unknown as string;
    // Reads MCP_CONTAINER live rather than through the IEnvironment in scope: the
    // gating tests stub it with `vi.stubEnv` after a ProcessEnvironment has already
    // snapshotted process.env, so only the live read sees them.
    // eslint-disable-next-line structure/language-branch -- the container admits Python even when discovery misses it (c251b3ff); trusting discovery there would remove it
    const allowInContainer = isContainerRuntime() && requested === DebugLanguage.PYTHON;
    if (isLanguageDisabled(requested)) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Language '${params.language}' is disabled in this runtime. Available languages: ${supported.join(', ')}`,
      );
    }
    if (!allowInContainer && !supported.includes(requested)) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams, 
        `Language '${params.language}' is not supported. Available languages: ${supported.join(', ')}`
      );
    }
    
    const name = params.name || `${params.language}-debug-${Date.now()}`;
    try {
      const sessionInfo: DebugSessionInfo = await this.sessionManager.createSession({
        language: params.language as DebugLanguage,
        name: name,
        executablePath: params.executablePath,  // Use executablePath for consistency
        // The caller's scope (issue #1025, step 2); absent for the shared anonymous scope.
        ...(params.ownerKey !== undefined ? { ownerKey: params.ownerKey } : {})
      });
      return sessionInfo;
    } catch (error) {
      const errorMessage = (error as Error).message || String(error);
      this.logger.error('Failed to create debug session', { error: errorMessage, stack: (error as Error).stack });
      throw new ProtocolError(ProtocolErrorCode.InternalError, `Failed to create debug session: ${errorMessage}`);
    }
  }

  public async startDebugging(
    sessionId: string,
    scriptPath: string,
    args?: string[],
    dapLaunchArgs?: Partial<DebugProtocol.LaunchRequestArguments>,
    dryRunSpawn?: boolean,
    adapterLaunchConfig?: Record<string, unknown>,
    breakOnExceptions?: ExceptionBreakMode
  ): Promise<DebugResult<LaunchResultData>> {
    this.validateSessionExists(sessionId);

    // Check script file exists for immediate feedback
    const fileCheck = await this.fileChecker.checkExists(scriptPath);
    if (!fileCheck.exists) {
      throw this.fileNotFoundError('Script file', scriptPath, fileCheck);
    }

    this.logger.info(`[DebugMcpServer.startDebugging] Script file exists: ${fileCheck.effectivePath} (original: ${scriptPath})`);

    // Pass the effective path (which has been resolved for container) to session manager
    const result = await this.sessionManager.startDebugging(
      sessionId,
      fileCheck.effectivePath,
      args,
      dapLaunchArgs,
      dryRunSpawn,
      adapterLaunchConfig,
      breakOnExceptions
    );
    return result;
  }

  public async restartDebugging(sessionId: string): Promise<DebugResult<LaunchResultData>> {
    // A finished debuggee is lifecycle-TERMINATED and restarting after exit
    // is the primary use case (cf. handleGetOutput).
    this.validateSessionExists(sessionId);
    return this.sessionManager.restartDebugging(sessionId);
  }

  public async closeDebugSession(sessionId: string): Promise<CloseSessionOutcome> {
    // An attached target is released the way detach_from_process releases it,
    // and an overlapping close or detach joins the one in flight (issue #1325).
    return this.sessionManager.closeDebugSession(sessionId);
  }

  /**
   * Resolve a breakpoint file argument the same way for every breakpoint
   * tool: Java FQCNs and attach-session paths pass through verbatim; host
   * paths are resolved (and container-translated) via the file checker so
   * they string-match the effective paths stored on the session.
   * With requireExists, a missing file throws (set_breakpoint's behavior);
   * without it the resolved path is returned regardless, so breakpoints on
   * files deleted since being set can still be removed.
   */
  private async resolveBreakpointFile(
    sessionId: string,
    file: string,
    options?: { requireExists?: boolean }
  ): Promise<{ path: string; contentAddressable: boolean; nonAddressableReason?: 'non-file-identifier' | 'attach'; detail?: string }> {
    // Check if the adapter handles non-file source identifiers (e.g. Java FQCNs)
    const policy = this.sessionManager.getSessionPolicy(sessionId);
    if (policy.isNonFileSourceIdentifier?.(file)) {
      this.logger.info(`[DebugMcpServer.resolveBreakpointFile] Non-file source identifier detected: ${file}`);
      return { path: file, contentAddressable: false, nonAddressableReason: 'non-file-identifier' };
    }

    // Attach sessions may debug a target on a remote filesystem (container,
    // pod, another machine); host-side existence checks don't apply. Pass the
    // path through as-is — the debugger knows its own filesystem best.
    // A local attach — by processId, or to a loopback endpoint (issue #903) —
    // is the exception: its debuggee runs on this host, so a file that exists
    // here is the debuggee's own source and content addressing is honest
    // (issue #899). A local attach whose file is not on this host (a stripped
    // binary's build tree, say) still passes through, carrying the checker's
    // own reason when it has one (a relative path in host mode) so the refusal
    // never claims a file is absent that was never looked for.
    // The run's facts (issue #1214): a child of an attach is debugging that
    // attach's target too.
    const session = this.sessionManager.getSession(sessionId);
    const run = session ? runFactsOf(session, (id) => this.sessionManager.getSession(id)) : undefined;
    if (run?.attached) {
      const local = !isForeignAttach(run);
      let detail: string | undefined;
      if (local) {
        const fileCheck = await this.fileChecker.checkExists(file);
        detail = fileCheck.errorMessage;
        if (fileCheck.exists) {
          this.logger.info(`[DebugMcpServer.resolveBreakpointFile] Local attach: ${file} -> ${fileCheck.effectivePath} (the host file is the debuggee's source)`);
          return { path: fileCheck.effectivePath, contentAddressable: true };
        }
      }
      this.logger.info(
        `[DebugMcpServer.resolveBreakpointFile] ${local ? 'Local attach, file not usable on this host' : 'Attach session'}: skipping host file check for ${file}`
      );
      return { path: file, contentAddressable: false, nonAddressableReason: 'attach', ...(detail ? { detail } : {}) };
    }

    const fileCheck = await this.fileChecker.checkExists(file);
    if (options?.requireExists && !fileCheck.exists) {
      throw this.fileNotFoundError('Breakpoint file', file, fileCheck);
    }

    this.logger.info(`[DebugMcpServer.resolveBreakpointFile] Resolved ${file} -> ${fileCheck.effectivePath} (exists: ${fileCheck.exists})`);
    return { path: fileCheck.effectivePath, contentAddressable: true };
  }

  public async setFunctionBreakpoint(
    sessionId: string,
    functionName: string,
    condition?: string
  ): Promise<{ breakpoint: FunctionBreakpoint; warning?: string }> {
    this.validateSessionExists(sessionId);
    return this.sessionManager.setFunctionBreakpoint(sessionId, { functionName, condition });
  }

  /** `refusal`: the adapter's own answer when the live re-send was refused, as stamped on the record (issue #754). */
  public async setBreakpoint(req: SetBreakpointRequest): Promise<{ breakpoint: Breakpoint; warning?: string; contentAddressable?: boolean }> {
    this.validateSessionExists(req.sessionId);

    // Addressing-parameter combinations (issue #271)
    if (req.statement !== undefined && req.line !== undefined) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        'Provide line or statement, not both. Use nearLine (with statement) to disambiguate repeated statements.'
      );
    }
    if (req.statement !== undefined && req.expectedContent !== undefined) {
      // A matching expectedContent alongside a statement anchor is redundant
      // but harmless — agents combine them constantly (issue #280), so only
      // genuinely contradictory intent is an error. "Matching" mirrors the
      // relaxed assertLineContent predicate (issue #379): either value may be
      // the more complete form of the other, and stale trailing comments on
      // either side are ignored.
      const stmt = req.statement.trim();
      const exp = req.expectedContent.trim();
      const strippedStmt = stripTrailingComment(req.statement).trim();
      const strippedExp = stripTrailingComment(req.expectedContent).trim();
      const compatible =
        stmt.includes(exp) ||
        exp.includes(stmt) ||
        (strippedStmt !== '' &&
          strippedExp !== '' &&
          (strippedStmt.includes(strippedExp) || strippedExp.includes(strippedStmt)));
      if (!compatible) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          'statement and expectedContent disagree; a statement anchor is already content-addressed. Provide one or the other (a matching expectedContent is accepted as redundant).'
        );
      }
    }
    if (req.nearLine !== undefined && req.statement === undefined) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        'nearLine only disambiguates a statement anchor — provide it together with statement.'
      );
    }
    if (req.line === undefined && req.statement === undefined) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Missing required parameters: provide line or statement');
    }

    const resolved = await this.resolveBreakpointFile(req.sessionId, req.file, { requireExists: true });
    const mode = getBpAddressingMode(this.environment);

    const contentUncheckableSource = () => {
      if (resolved.nonAddressableReason === 'attach') {
        const asked = this.sessionManager.getSession(req.sessionId);
        const locality = asked
          ? runFactsOf(asked, (id) => this.sessionManager.getSession(id)).targetLocality
          : undefined;
        return { reason: 'attach' as const, locality, file: req.file, detail: resolved.detail };
      }
      return { reason: 'non-file-identifier' as const, file: req.file };
    };

    const readCheckedFileLines = async (): Promise<string[]> => {
      const lines = await this.lineReader.getFileLines(resolved.path);
      if (!lines) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Breakpoint not set: could not read ${resolved.path} to verify content (binary, too large, or unreadable). Use plain line addressing to skip verification.`
        );
      }
      return lines;
    };

    let line: number;
    let anchor: { statement: string; nearLine?: number } | undefined;
    // Relaxed content matches succeed but must say so (issue #379), and so must
    // a line + expectedContent fallback when the server cannot check the source
    // (issue #1326): setting the breakpoint at `line` saves the caller a wasted
    // turn while disclosing exactly what was and was not checked.
    let addressingWarning: string | undefined;
    let skippedExpectedContent = false;
    if (req.statement !== undefined) {
      if (!resolved.contentAddressable) {
        // Two distinct causes, two honest reasons (issues #497, #903), and no
        // line to fall back on: refused as a state-dependent tool failure
        // naming file and line (issue #1326).
        throw new ContentAddressingNotSupportedError(
          req.sessionId,
          ErrorMessages.statementAddressingNotSupported({
            ...contentUncheckableSource(),
            hasNearLine: req.nearLine !== undefined
          })
        );
      }
      const lines = await readCheckedFileLines();
      const resolution = resolveStatement(lines, req.statement, resolved.path, req.nearLine);
      if (!resolution.ok) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, resolution.message);
      }
      line = resolution.line;
      if (resolution.candidates !== undefined) {
        addressingWarning =
          `statement matches ${resolution.candidates.length} lines (${resolution.candidates.join(', ')}); ` +
          `nearLine ${req.nearLine} selected line ${line} — verify against the echoed content.`;
      }
      anchor = {
        statement: req.statement.trim(),
        ...(req.nearLine !== undefined ? { nearLine: req.nearLine } : {})
      };
    } else {
      line = req.line!;
      if (req.expectedContent !== undefined) {
        if (!resolved.contentAddressable) {
          skippedExpectedContent = true;
        } else {
          const lines = await readCheckedFileLines();
          const check = assertLineContent(lines, line, req.expectedContent, resolved.path, {
            statementHint: supportsStatementAnchors(mode)
          });
          if (!check.ok) {
            throw new ProtocolError(ProtocolErrorCode.InvalidParams, check.message);
          }
          if (check.matchQuality === 'substring') {
            addressingWarning =
              `expectedContent matched line ${line} as a substring of "${check.actual}", ` +
              `not the whole line — confirm this is the intended line.`;
          } else if (check.matchQuality === 'comment-stripped') {
            addressingWarning =
              `expectedContent matched line ${line} only after ignoring text past a '//' or '#' comment marker, ` +
              `even inside strings (actual: "${check.actual}") — confirm this is the intended line.`;
          }
        }
      }
    }

    const result = await this.sessionManager.setBreakpoint(req.sessionId, {
      file: resolved.path,
      line,
      condition: req.condition,
      suspendPolicy: req.suspendPolicy,
      logMessage: req.logMessage,
      // Loud snapping bookkeeping is absent in line mode so the control arm's
      // breakpoint records stay byte-identical to pre-#271 behavior.
      ...(supportsLoudSnapping(mode) ? { requestedLine: line } : {}),
      ...(anchor !== undefined ? { anchor } : {})
    });
    if (skippedExpectedContent) {
      addressingWarning = ErrorMessages.expectedContentNotCheckedWarning({
        ...contentUncheckableSource(),
        requestedLine: line
      });
    }
    return {
      ...result,
      contentAddressable: resolved.contentAddressable,
      ...(addressingWarning !== undefined
        ? { warning: result.warning ? `${result.warning}; ${addressingWarning}` : addressingWarning }
        : {})
    };
  }

  // The breakpoint management tools below take no server-side gate at all: a
  // terminated-but-unclosed session keeps its breakpoints so they can be
  // listed and adjusted between launches (the validateSessionExists policy);
  // session existence is enforced by the SessionManager's own lookup.
  public listBreakpoints(sessionId: string, file?: string): Breakpoint[] {
    return this.sessionManager.listBreakpoints(sessionId, file);
  }

  public async removeBreakpoint(sessionId: string, breakpointId: string): Promise<{ removed?: Breakpoint | FunctionBreakpoint; warning?: string }> {
    return this.sessionManager.removeBreakpoint(sessionId, breakpointId);
  }

  public async removeBreakpointsByLocation(sessionId: string, file: string, line: number): Promise<{ removed: Breakpoint[]; warning?: string }> {
    const resolved = await this.resolveBreakpointFile(sessionId, file);
    return this.sessionManager.removeBreakpointsByLocation(sessionId, resolved.path, line);
  }

  public async clearBreakpoints(sessionId: string, file?: string): Promise<{ cleared: number; files: string[]; warning?: string }> {
    const effectiveFile = file !== undefined
      ? (await this.resolveBreakpointFile(sessionId, file)).path
      : undefined;
    return this.sessionManager.clearBreakpoints(sessionId, effectiveFile);
  }

  public async getVariables(sessionId: string, variablesReference: number, names?: string[]): Promise<Variable[]> {
    this.validateSession(sessionId);
    return this.sessionManager.getVariables(sessionId, variablesReference, names);
  }

  public async getVariablesDetailed(sessionId: string, variablesReference: number, names?: string[]): Promise<{
    variables: Variable[];
    truncation?: VariableTruncationSummary;
  }> {
    this.validateSession(sessionId);
    return this.sessionManager.getVariablesDetailed(sessionId, variablesReference, names);
  }

  public async getStackTrace(
    sessionId: string,
    includeInternals: boolean = false,
    threadId?: number
  ): Promise<StackTraceResult> {
    this.validateSession(sessionId);
    const session = this.sessionManager.getSession(sessionId);
    if (!session || !session.proxyManager) {
        throw new ProxyNotRunningError(sessionId || 'unknown', 'get stack trace', session?.state === SessionState.ERROR ? session.programEndExplanation?.note : undefined);
    }
    // An explicit threadId (issue #465) targets that thread AND adopts it as
    // current when it reports frames, so follow-up scopes/locals/evaluate
    // anchor to it — this is the escape hatch when the session anchored to a
    // frameless thread.
    if (typeof threadId === 'number') {
      // No ensureStackReady here: the caller asked about THIS thread, so an
      // empty answer for it is the honest one — the session layer may look
      // at sibling threads to *suggest* an alternative in `note` (issue
      // #553), but never silently re-anchors to one.
      const result = await this.sessionManager.getStackTraceDetailed(
        sessionId, threadId, includeInternals
      );
      if (result.frames.length > 0) {
        session.proxyManager.setCurrentThreadId(threadId);
      }
      return result;
    }
    // A session that is not paused has no stack to read, and the session
    // layer's answer — "not paused", with the why when the launch runs with
    // the debugger off (issue #749) — needs no thread. Say so before asking
    // the adapter for one: a launch under noDebug never stops, so no thread
    // is ever current, and debugpy refuses the `threads` discovery ("Server
    // is not available") — a wasted round trip at best, the DAP timeout on
    // a wedged adapter at worst.
    if (session.state !== SessionState.PAUSED) {
      return this.sessionManager.getStackTraceDetailed(sessionId, undefined, includeInternals);
    }
    const view = session.proxyManager;
    let attempted = false;
    const ctx = {
      getSession: (id: string) => this.sessionManager.getSession(id)!,
      descendantsOf: () => []
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const reader = bindStop(ctx, sessionId, session);
      if (!reader) break;
      attempted = true;
      try {
        let current = view.getCurrentThreadId();
        if (typeof current !== 'number') {
          try {
            const response = await reader.sendDapRequest<DebugProtocol.ThreadsResponse>('threads', {});
            current = response.body?.threads?.[0]?.id ?? null;
          } catch (error) {
            if (!reader.current()) throw error;
          }
        }
        const result = await this.sessionManager.getStackTraceDetailed(sessionId, current ?? undefined,
          includeInternals, { ensureStackReady: true, reader });
        if (publish(reader, session, 'inspection')) return { ...result, stopAtRead: { ...reader.stop } };
        if (reader.current() && !result.frames.length) return { ...result, stopAtRead: null };
        if (reader.current()) break;
      } catch (error) {
        if (reader.current() || session.proxyManager?.loss || isTerminalSessionState(session.state)) throw error;
      }
    }
    return {
      frames: [], totalFrameCount: 0, hiddenFrameCount: 0, allFramesInternal: false, stopAtRead: null,
      changedState: session.state,
      note: view.loss?.note ?? (session.state === SessionState.PAUSED && !attempted
        ? unreadStop : changedMessage(session.state, 'inspection'))
    };
  }

  public async getScopes(sessionId: string, frameId: number): Promise<DebugProtocol.Scope[]> {
    this.validateSession(sessionId);
    return this.sessionManager.getScopes(sessionId, frameId);
  }

  public async getLocalVariables(sessionId: string, includeSpecial: boolean = false, names?: string[]): Promise<LocalVariablesResult> {
    this.validateSession(sessionId);
    return this.sessionManager.getLocalVariables(sessionId, includeSpecial, names);
  }

  // Step/continue return the controller's DebugResult verbatim, success or
  // not — a failed result is data for the handler's envelope, which needs the
  // state alongside the reason. Throwing `new Error(result.error)` here used
  // to destroy everything but the message string (issue #638; pause always
  // had it right). Typed session errors from the layers below still throw.
  public async continueExecution(sessionId: string): Promise<DebugResult> {
    this.validateSession(sessionId);
    return this.sessionManager.continue(sessionId);
  }

  public async stepOver(sessionId: string): Promise<DebugResult<StepResultData>> {
    this.validateSession(sessionId);
    return this.sessionManager.stepOver(sessionId);
  }

  public async stepInto(sessionId: string): Promise<DebugResult<StepResultData>> {
    this.validateSession(sessionId);
    return this.sessionManager.stepInto(sessionId);
  }

  public async stepOut(sessionId: string): Promise<DebugResult<StepResultData>> {
    this.validateSession(sessionId);
    return this.sessionManager.stepOut(sessionId);
  }

  /**
   * Existence-only gate (issue #849): a session whose program has finished is
   * exactly what a wait may be asked about, and the answer is how it ended —
   * not SessionTerminatedError.
   */
  public async waitForStop(
    sessionId: string,
    timeoutMs?: number,
    signal?: AbortSignal
  ): Promise<DebugResult<WaitForStopResultData>> {
    this.validateSessionExists(sessionId);
    return this.sessionManager.waitForStop(sessionId, timeoutMs, signal);
  }

  constructor(options: DebugMcpServerOptions = {}) {
    const containerConfig: ContainerConfig = {
      logLevel: options.logLevel,
      logFile: options.logFile,
      sessionLogDirBase: options.logFile ? path.resolve(path.dirname(options.logFile), 'sessions') : undefined
    };
    
    const dependencies = createProductionDependencies(containerConfig);

    this.logger = dependencies.logger;
    this.disposeLogger = dependencies.disposeLogger;
    this.environment = dependencies.environment;
    this.logger.info('[DebugMcpServer Constructor] Main server logger instance assigned.');

    // Create simple file checker for existence validation only
    this.fileChecker = createSimpleFileChecker(
      dependencies.fileSystem,
      dependencies.environment,
      this.logger
    );

    // Create line reader
    this.lineReader = createLineReader(
      dependencies.fileSystem,
      this.logger
    );

    // The stale-build check behind the breakpoint echo and the stop notes (issue #938)
    this.buildStaleness = createBuildStalenessChecker(
      dependencies.fileSystem,
      this.logger
    );

    this.fileSystem = dependencies.fileSystem;
    this.version = getVersion();
    this.idlePolicy = resolveIdlePolicy(this.environment, (message) => this.logger.warn(message));
    this.instructions = buildServerInstructions(getBpAddressingMode(this.environment), {
      redactionEnabled: isRedactionEnabled(this.environment),
      variableAccessMode: getVariableAccessMode(this.environment),
      snapshotEnabled: isSnapshotEnabled(this.environment),
      containerMode: isContainerMode(this.environment),
      idleMs: this.idlePolicy.idleMs
    });

    const sessionManagerConfig: SessionManagerConfig = {
      logDirBase: containerConfig.sessionLogDirBase
    };

    this.sessionManager = new SessionManager(sessionManagerConfig, dependencies);
    this.notifications = new NotificationHub(this.logger);

    this.sessionManager.on('output-captured', this.handleOutputCaptured);
    // A child session adopted by the server (the session tree, issue #1081)
    // is a new output resource: subscribed clients learn of it as they do of
    // a session created or closed through the tools.
    this.sessionManager.on('child-session-adopted', this.handleChildSessionAdopted);
    // Removals also happen during relaunch and terminating detach, outside
    // close_debug_session. Clean up each resource at the removal itself.
    this.sessionManager.on('session-removed', this.handleSessionRemoved);
  }

  /** One listener instance each, so stop() can remove exactly what the constructor wired (issue #1081). */
  private readonly handleOutputCaptured = (sessionId: string): void => {
    this.notifications.resourceUpdated(outputResourceUri(sessionId));
  };

  private readonly handleChildSessionAdopted = (): void => {
    this.notifications.resourcesChanged();
  };

  private readonly handleSessionRemoved = (sessionId: string): void => {
    this.notifications.forgetUri(outputResourceUri(sessionId));
    this.notifications.resourcesChanged();
  };

  /**
   * Get session name for logging
   * @internal ToolContext service.
   */
  public getSessionName(sessionId: string): string {
    try {
      const session = this.sessionManager.getSession(sessionId);
      return session?.name || 'Unknown Session';
    } catch {
      return 'Unknown Session';
    }
  }

  /** @internal ToolContext service. */
  public fileNotFoundError(label: string, originalPath: string, fileCheck: FileExistenceResult): ProtocolError {
    const containerHint = isContainerMode(this.environment)
      ? `\nHint: Ensure the Docker volume mount maps your project root to ${getWorkspaceRoot(this.environment)} (e.g., -v /path/to/project:${getWorkspaceRoot(this.environment)})`
      : '';
    return new ProtocolError(ProtocolErrorCode.InvalidParams,
      `${label} not found: '${originalPath}'\nLooked for: '${fileCheck.effectivePath}'${fileCheck.errorMessage ? `\nError: ${fileCheck.errorMessage}` : ''}${containerHint}`);
  }

  /**
   * Public methods for server lifecycle and configuration
   */
  public async start(): Promise<void> {
    // For MCP servers, start is handled by transport
    const buildTime = new Date().toISOString();
    this.logger.info(`[MCP Server] Started at ${buildTime}, version: ${this.version}`);
    // The idle policy (issue #1025, step 2) is the operator's choice and off
    // otherwise; either way the log says which rule this process runs under.
    if (this.idlePolicy.idleMs <= 0) {
      this.logger.info(
        '[MCP Server] Debug-session idle policy: off (MCP_DEBUG_SESSION_IDLE_MS is not set): ' +
        'a debug session lives until it is closed, its program ends, or the server exits'
      );
    }
    // The sweep is armed once per process, unref'd so it never holds the event
    // loop open on its own.
    if (this.idlePolicy.idleMs > 0 && !this.idleSweepTimer) {
      this.idleSweepTimer = setInterval(() => {
        void this.runIdleSweep();
      }, this.idlePolicy.sweepMs);
      this.idleSweepTimer.unref?.();
      this.logger.info(
        `[MCP Server] Debug-session idle policy: a tree with no tool call for ${describeIdleWindow(this.idlePolicy.idleMs)} ` +
        `is closed (sweep every ${describeIdleWindow(this.idlePolicy.sweepMs)}; MCP_DEBUG_SESSION_IDLE_MS, MCP_DEBUG_SESSION_IDLE_SWEEP_MS)`
      );
    }
  }

  /**
   * A 2026-07-28 client reached a handler (issue #1025, step 2). The modern
   * era has no handshake, so this is the counterpart of the legacy
   * `Client initialized` line: each distinct client — its self-reported name
   * and version, and its protocol revision — is logged once per process,
   * whether it is one stdio connection or an `http` client served by a facade
   * per request. Past the bound a new identity is logged at debug and not
   * remembered, so a client that varies its name cannot grow the set.
   */
  public noteModernClient(identity: { protocolVersion?: string; client?: string }): void {
    const key = `${identity.protocolVersion ?? ''}|${identity.client ?? ''}`;
    if (this.identifiedClients.has(key)) {
      return;
    }
    const line = { era: 'modern', protocolVersion: identity.protocolVersion, client: identity.client };
    if (this.identifiedClients.size >= DebugMcpServer.IDENTIFIED_CLIENT_LIMIT) {
      this.logger.debug('[MCP Server] Client identified', line);
      return;
    }
    this.identifiedClients.add(key);
    this.logger.info('[MCP Server] Client identified', line);
  }

  /** Who decides whether a client is attending the process; see attendedSupplier. */
  public setAttendedSupplier(supplier: () => boolean): void {
    this.attendedSupplier = supplier;
  }

  private async runIdleSweep(): Promise<void> {
    if (this.idleSweepInFlight) {
      return;
    }
    this.idleSweepInFlight = true;
    try {
      // The supplier itself travels, so the sweep can ask again before each close.
      await this.sessionManager.sweepIdle(this.idlePolicy.idleMs, { attended: this.attendedSupplier });
    } catch (error) {
      this.logger.error('Idle sweep failed', { error });
    } finally {
      this.idleSweepInFlight = false;
    }
  }

  public async stop(): Promise<void> {
    if (this.idleSweepTimer) {
      clearInterval(this.idleSweepTimer);
      this.idleSweepTimer = undefined;
    }
    await this.sessionManager.closeAllSessions();
    // Tear down notification bookkeeping (issue #218): pending debounce
    // timers, the sinks and the SessionManager listeners must not outlive the
    // core (the test suite runs with a strict leak guard).
    this.notifications.dispose();
    this.sessionManager.removeListener('output-captured', this.handleOutputCaptured);
    this.sessionManager.removeListener('child-session-adopted', this.handleChildSessionAdopted);
    this.sessionManager.removeListener('session-removed', this.handleSessionRemoved);
    this.logger.info('Debug MCP Server stopped');
    // Last: detach this core's logger from the shared file transport (issue
    // #404; one core per process now, so this runs once, at shutdown).
    // After this line the logger no longer writes to the shared file.
    this.disposeLogger?.();
  }

  /**
   * Get adapter registry from session manager
   */
  public getAdapterRegistry() {
    return this.sessionManager.adapterRegistry;
  }
}
