/**
 * The contract every tool handler in src/server/handlers/ programs against.
 *
 * DebugMcpServer implements it and passes itself, so handlers read every
 * dependency (sessionManager, logger, fileChecker, ...) from the live server
 * at call time rather than from copies captured at construction — the
 * handler tests (tests/core/unit/server/handlers/*.test.ts) assign
 * ctx.lineReader, ctx.fileChecker and ctx.validateSession on an
 * already-constructed context and expect the handlers to see the swap.
 *
 * Type-only imports throughout; this module never imports src/server.ts.
 */
import type { ProtocolError } from '@modelcontextprotocol/server';
import type { DebugProtocol } from '@vscode/debugprotocol';
import type {
  Breakpoint,
  DebugLanguage,
  DebugSessionInfo,
  ExceptionBreakMode,
  FunctionBreakpoint,
  IAdapterRegistry,
  IEnvironment,
  IFileSystem,
  ILogger,
  Variable
} from '@debugmcp/shared';
import type { SessionManager } from '../session/session-manager.js';
import type { CloseSessionOutcome, DebugResult, LaunchResultData, StepResultData, WaitForStopResultData } from '../session/session-manager-core.js';
import type { LocalVariablesResult, StackTraceResult } from '../session/session-manager-data.js';
import type { VariableTruncationSummary } from '../session/variable-caps.js';
import type { SimpleFileChecker, FileExistenceResult } from '../utils/simple-file-checker.js';
import type { LineReader } from '../utils/line-reader.js';
import type { BuildStalenessChecker } from '../session/breakpoints/build-staleness.js';
import type { ValidationResultCache } from '../utils/language-availability.js';
import type { NotificationHub } from './notification-hub.js';
import type { LanguageMetadata } from './language-discovery.js';
import type { ToolArguments } from './tool-arguments.js';
import type { ToolResult } from './tool-result.js';
import type { IdlePolicy } from '../session/idle-policy.js';

/**
 * Request shape for DebugMcpServer.setBreakpoint (issue #271).
 */
export interface SetBreakpointRequest {
  sessionId: string;
  file: string;
  /** 1-based target line (required unless statement is given) */
  line?: number;
  /** Assert the target line's trimmed content before setting (assert/content modes) */
  expectedContent?: string;
  /** Content anchor: whole-line trimmed-equality match (content mode) */
  statement?: string;
  /** Disambiguates a multi-match statement to the closest occurrence */
  nearLine?: number;
  condition?: string;
  logMessage?: string;
  suspendPolicy?: 'all' | 'thread';
}

export interface ToolContext {
  // ---- live dependencies ----
  readonly sessionManager: SessionManager;
  readonly fileSystem: Pick<IFileSystem, 'readTail'>;
  /** The idle policy in force (issue #1025); `idleMs` 0 = off, which is the default. */
  readonly idlePolicy: IdlePolicy;
  readonly logger: ILogger;
  readonly fileChecker: SimpleFileChecker;
  readonly lineReader: LineReader;
  /** Is the file a breakpoint or stop names newer than the compiled file the debugger binds it through? (issue #938) */
  readonly buildStaleness: BuildStalenessChecker;
  readonly environment: IEnvironment;
  readonly validationCache: ValidationResultCache;
  /** The process-wide notification hub: resource list changes and coalesced output pings (issue #1025, step 2). */
  readonly notifications: NotificationHub;

  // ---- context services ----
  getAdapterRegistry(): IAdapterRegistry;
  getSessionName(sessionId: string): string;
  validateSession(sessionId: string): void;
  fileNotFoundError(label: string, originalPath: string, fileCheck: FileExistenceResult): ProtocolError;
  getSupportedLanguagesAsync(): Promise<string[]>;
  getLanguageMetadata(): Promise<LanguageMetadata[]>;

  // ---- breakpoint gating ----
  validateLogPointSupport(
    sessionId: string,
    logMessage?: string,
    condition?: string
  ): Promise<{ warning?: string; capabilityWarning?: string; policyNote?: string }>;
  validateBreakpointCondition(
    sessionId: string,
    condition?: string
  ): Promise<{ policyNote?: string }>;
  validateFunctionBreakpointSupport(sessionId: string): { warning?: string };

  // ---- public facade (unchanged signatures) ----
  createDebugSession(params: { language: DebugLanguage; name?: string; executablePath?: string; ownerKey?: string; }): Promise<DebugSessionInfo>;
  startDebugging(
    sessionId: string,
    scriptPath: string,
    args?: string[],
    dapLaunchArgs?: Partial<DebugProtocol.LaunchRequestArguments>,
    dryRunSpawn?: boolean,
    adapterLaunchConfig?: Record<string, unknown>,
    breakOnExceptions?: ExceptionBreakMode
  ): Promise<DebugResult<LaunchResultData>>;
  restartDebugging(sessionId: string): Promise<DebugResult<LaunchResultData>>;
  /** Close the session and its subtree; the outcome says what went with it (issue #1081). */
  closeDebugSession(sessionId: string): Promise<CloseSessionOutcome>;
  setFunctionBreakpoint(
    sessionId: string,
    functionName: string,
    condition?: string
  ): Promise<{ breakpoint: FunctionBreakpoint; warning?: string }>;
  setBreakpoint(req: SetBreakpointRequest): Promise<{ breakpoint: Breakpoint; warning?: string; contentAddressable?: boolean }>;
  listBreakpoints(sessionId: string, file?: string): Breakpoint[];
  removeBreakpoint(sessionId: string, breakpointId: string): Promise<{ removed?: Breakpoint | FunctionBreakpoint; warning?: string }>;
  removeBreakpointsByLocation(sessionId: string, file: string, line: number): Promise<{ removed: Breakpoint[]; warning?: string }>;
  clearBreakpoints(sessionId: string, file?: string): Promise<{ cleared: number; files: string[]; warning?: string }>;
  getVariables(sessionId: string, variablesReference: number, names?: string[]): Promise<Variable[]>;
  getVariablesDetailed(sessionId: string, variablesReference: number, names?: string[]): Promise<{
    variables: Variable[];
    truncation?: VariableTruncationSummary;
    /** The adapter refused the read (issue #1295): not an empty scope. */
    adapterError?: string;
  }>;
  getStackTrace(sessionId: string, includeInternals?: boolean, threadId?: number): Promise<StackTraceResult>;
  getScopes(sessionId: string, frameId: number): Promise<DebugProtocol.Scope[]>;
  /** Scopes plus the adapter's refusal, when it answered one (issue #1295): not a frame without scopes. */
  getScopesDetailed(sessionId: string, frameId: number): Promise<{ scopes: DebugProtocol.Scope[]; adapterError?: string }>;
  getLocalVariables(sessionId: string, includeSpecial?: boolean, names?: string[]): Promise<LocalVariablesResult>;
  continueExecution(sessionId: string): Promise<DebugResult>;
  stepOver(sessionId: string): Promise<DebugResult<StepResultData>>;
  stepInto(sessionId: string): Promise<DebugResult<StepResultData>>;
  stepOut(sessionId: string): Promise<DebugResult<StepResultData>>;
  waitForStop(sessionId: string, timeoutMs?: number, signal?: AbortSignal): Promise<DebugResult<WaitForStopResultData>>;
}

/**
 * What the transport knows about one tools/call beyond its arguments. `signal`
 * aborts when the client cancels the request or its connection closes; a
 * handler that blocks (wait_for_stop, issue #849) releases its wait on it.
 */
export interface ToolCallExtra {
  signal?: AbortSignal;
  /**
   * The caller's scope (issue #1025, step 2): the authenticated principal, or
   * undefined for the shared anonymous scope. `create_debug_session` stamps it
   * on the new session; the dispatch has already refused sessions outside it.
   */
  callerKey?: string;
}

/**
 * One MCP tool. `toolName` is the name the request carried, for handlers that
 * serve several tools (step_over / step_into / step_out).
 */
export type ToolHandler = (
  ctx: ToolContext,
  args: ToolArguments,
  toolName: string,
  extra?: ToolCallExtra
) => Promise<ToolResult>;
