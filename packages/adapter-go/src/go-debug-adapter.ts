/**
 * Go Debug Adapter implementation
 * 
 * Provides Go-specific debugging functionality using Delve (dlv).
 * Delve natively supports DAP (Debug Adapter Protocol) via `dlv dap` command.
 * 
 * @since 0.1.0
 */
import { EventEmitter } from 'events';
import * as fs from 'node:fs/promises';
import { DebugProtocol } from '@vscode/debugprotocol';
import { 
  IDebugAdapter,
  AdapterState,
  ValidationResult,
  ValidationError,
  ValidationWarning,
  DependencyInfo,
  AdapterConfig,
  AdapterCommand,
  GenericAttachConfig,
  LanguageSpecificAttachConfig,
  LaunchConfigDiagnostic,
  GenericLaunchConfig,
  LanguageSpecificLaunchConfig,
  DebugFeature,
  FeatureRequirement,
  AdapterCapabilities,
  AdapterError,
  AdapterErrorCode,
} from '@debugmcp/shared';
import { DebugLanguage } from '@debugmcp/shared';
import { AdapterDependencies } from '@debugmcp/shared';
import {
  findGoExecutable,
  findDelveExecutable,
  getGoVersion,
  getDelveVersion,
  checkDelveDapSupport,
  getGoSearchPaths
} from './utils/go-utils.js';

/**
 * Cache entry for Go/Delve executable paths
 */
interface GoPathCacheEntry {
  path: string;
  timestamp: number;
  version?: string;
}

/**
 * Go-specific launch configuration
 */
interface GoLaunchConfig extends LanguageSpecificLaunchConfig {
  mode?: 'debug' | 'test' | 'exec' | 'replay' | 'core';
  program?: string;
  buildFlags?: string | string[];
  output?: string;
  dlvCwd?: string;
  backend?: string;
  stackTraceDepth?: number;
  showGlobalVariables?: boolean;
  showRegisters?: boolean;
  hideSystemGoroutines?: boolean;
  goroutineFilters?: string[];
  substitutePath?: Array<{ from: string; to: string }>;
  outputMode?: 'local' | 'remote';
  [key: string]: unknown;
}

/**
 * Go Debug Adapter implementation using Delve DAP
 */
export class GoDebugAdapter extends EventEmitter implements IDebugAdapter {
  readonly language = DebugLanguage.GO;
  readonly name = 'Go Debug Adapter (Delve)';
  
  private state: AdapterState = AdapterState.UNINITIALIZED;
  private dependencies: AdapterDependencies;
  
  // Caching
  private goPathCache = new Map<string, GoPathCacheEntry>();
  private delvePathCache = new Map<string, GoPathCacheEntry>();
  private readonly cacheTimeout = 60000; // 1 minute
  
  // State
  private currentThreadId: number | null = null;
  private connected = false;
  
  constructor(dependencies: AdapterDependencies) {
    super();
    this.dependencies = dependencies;
  }
  
  // ===== Lifecycle Management =====
  
  async initialize(): Promise<void> {
    if (process.env.CI === 'true') {
      console.error('[GoDebugAdapter] Starting initialize()');
    }
    this.transitionTo(AdapterState.INITIALIZING);

    try {
      if (process.env.CI === 'true') {
        console.error('[GoDebugAdapter] Calling validateEnvironment()');
      }
      const validation = await this.validateEnvironment();
      if (!validation.valid) {
        if (process.env.CI === 'true') {
          console.error('[GoDebugAdapter] Validation failed:', validation.errors);
        }
        this.transitionTo(AdapterState.ERROR);
        throw new AdapterError(
          validation.errors[0]?.message || 'Go environment validation failed',
          AdapterErrorCode.ENVIRONMENT_INVALID
        );
      }
      
      this.transitionTo(AdapterState.READY);
      this.emit('initialized');
    } catch (error) {
      this.transitionTo(AdapterState.ERROR);
      throw error;
    }
  }
  
  async dispose(): Promise<void> {
    this.goPathCache.clear();
    this.delvePathCache.clear();
    this.currentThreadId = null;
    this.connected = false;
    this.state = AdapterState.UNINITIALIZED;
    this.emit('disposed');
  }
  
  // ===== State Management =====
  
  getState(): AdapterState {
    return this.state;
  }
  
  isReady(): boolean {
    return this.state === AdapterState.READY || 
           this.state === AdapterState.CONNECTED || 
           this.state === AdapterState.DEBUGGING;
  }
  
  getCurrentThreadId(): number | null {
    return this.currentThreadId;
  }
  
  private transitionTo(newState: AdapterState): void {
    const oldState = this.state;
    this.state = newState;
    this.emit('stateChanged', oldState, newState);
  }
  
  // ===== Environment Validation =====
  
  async validateEnvironment(): Promise<ValidationResult> {
    const errors: ValidationError[] = [];
    const warnings: ValidationWarning[] = [];

    // Check Go executable and version
    try {
      const goPath = await findGoExecutable();
      if (process.env.CI === 'true') {
        console.error('[GoDebugAdapter] Resolved Go path:', goPath);
      }
      const goVersion = await this.checkGoVersion(goPath);
      if (goVersion) {
        const [major, minor] = goVersion.split('.').map(s => parseInt(s, 10));
        // Delve requires Go 1.18+ for full compatibility
        if (major < 1 || (major === 1 && minor < 18)) {
          errors.push({
            code: 'GO_VERSION_TOO_OLD',
            message: `Go 1.18 or higher required. Current version: ${goVersion}`,
            recoverable: false
          });
        }
      } else {
        warnings.push({
          code: 'GO_VERSION_CHECK_FAILED',
          message: 'Could not determine Go version'
        });
      }
    } catch (error) {
      if (process.env.CI === 'true') {
        console.error('[GoDebugAdapter] Go executable not found:', error);
      }
      errors.push({
        code: 'GO_NOT_FOUND',
        message: error instanceof Error ? error.message : 'Go executable not found',
        recoverable: false
      });
    }

    // Check Delve installation
    try {
      const dlvPath = await findDelveExecutable(undefined, this.dependencies.logger);
      if (process.env.CI === 'true') {
        console.error('[GoDebugAdapter] Resolved Delve path:', dlvPath);
      }
      const dapCheck = await checkDelveDapSupport(dlvPath);
      if (!dapCheck.supported) {
        const stderrHint = dapCheck.stderr ? ` (stderr: ${dapCheck.stderr})` : '';
        errors.push({
          code: 'DELVE_DAP_NOT_SUPPORTED',
          message: `Delve does not support DAP. Update with: go install github.com/go-delve/delve/cmd/dlv@latest${stderrHint}`,
          recoverable: true
        });
      }
    } catch {
      errors.push({
        code: 'DELVE_NOT_INSTALLED',
        message: 'Delve (dlv) not installed. Install with: go install github.com/go-delve/delve/cmd/dlv@latest',
        recoverable: true
      });
    }
    
    return {
      valid: errors.length === 0,
      errors,
      warnings
    };
  }
  
  getRequiredDependencies(): DependencyInfo[] {
    return [
      {
        name: 'Go',
        version: '1.18+',
        required: true,
        installCommand: 'Download from https://go.dev/dl/'
      },
      {
        name: 'Delve (dlv)',
        version: 'latest',
        required: true,
        installCommand: 'go install github.com/go-delve/delve/cmd/dlv@latest'
      }
    ];
  }
  
  // ===== Executable Management =====
  
  async resolveExecutablePath(preferredPath?: string): Promise<string> {
    // For Go debugging, we need the Delve (dlv) executable, not go.
    // The adapter uses `dlv dap` to start the debug adapter.
    const cacheKey = preferredPath || 'default';
    const cached = this.delvePathCache.get(cacheKey);
    
    if (cached && Date.now() - cached.timestamp < this.cacheTimeout) {
      this.dependencies.logger?.debug?.(`[GoDebugAdapter] Using cached Delve path: ${cached.path}`);
      return cached.path;
    }
    
    const dlvPath = await findDelveExecutable(preferredPath, this.dependencies.logger);
    
    // Cache the result
    this.delvePathCache.set(cacheKey, {
      path: dlvPath,
      timestamp: Date.now()
    });
    
    return dlvPath;
  }
  
  getDefaultExecutableName(): string {
    return process.platform === 'win32' ? 'dlv.exe' : 'dlv';
  }
  
  getExecutableSearchPaths(): string[] {
    return getGoSearchPaths();
  }
  
  // ===== Adapter Configuration =====
  
  buildAdapterCommand(config: AdapterConfig): AdapterCommand {
    // Delve DAP mode: dlv dap --listen=host:port
    const args: string[] = [
      'dap',
      `--listen=${config.adapterHost}:${config.adapterPort}`
    ];
    
    // Add log output if in debug mode
    if (process.env.DEBUG) {
      args.push('--log');
      args.push('--log-output=dap');
    }
    
    return {
      // Use the resolved executablePath if provided, otherwise fall back to 'dlv'
      command: config.executablePath || 'dlv',
      args,
      env: process.env as Record<string, string>
    };
  }
  
  getAdapterModuleName(): string {
    return 'dlv';
  }
  
  getAdapterInstallCommand(): string {
    return 'go install github.com/go-delve/delve/cmd/dlv@latest';
  }
  
  // ===== Debug Configuration =====

  async transformLaunchConfig(config: GenericLaunchConfig): Promise<GoLaunchConfig> {
    // Inference rule: a .go source file, or a package directory (issue
    // #1036), means dlv should compile-and-run (mode 'debug'); anything else
    // (a pre-built binary) means dlv should run it directly (mode 'exec').
    // dlv exits with no useful error when given a binary in 'debug' mode,
    // and 'exec' can never run a directory ("not an executable file"), so
    // this auto-detection is required for usable UX. An explicit
    // user-supplied mode always wins (e.g. 'test', 'replay', 'core').
    const rawConfig = config as Record<string, unknown>;
    const userMode = rawConfig.mode as GoLaunchConfig['mode'] | undefined;
    const program = rawConfig.program;
    const mode = userMode ?? await inferLaunchMode(program);

    const goConfig: GoLaunchConfig = {
      ...config,
      type: 'go',
      request: 'launch',
      mode,
      // Default stopOnEntry to false: Delve returns "unknown goroutine" when
      // stack traces are requested immediately after stopping on entry. A
      // non-boolean (string-typed nested arguments) is not a choice either:
      // false, as the policy default that used to follow this sent it.
      stopOnEntry: typeof config.stopOnEntry === 'boolean' ? config.stopOnEntry : false,
    };
    
    // Transform common config to Go-specific
    if (config.cwd) {
      goConfig.dlvCwd = config.cwd;
    }
    
    if (config.env) {
      goConfig.env = config.env;
    }
    
    if (config.args) {
      goConfig.args = config.args;
    }
    
    // Default settings for better debugging experience
    goConfig.stackTraceDepth = 50;
    goConfig.showGlobalVariables = false;
    goConfig.hideSystemGoroutines = true;

    // Delve's default outputMode 'local' writes the target's stdout/stderr to
    // the dlv process's own stdio, which never reaches get_output; 'remote'
    // forwards it as DAP output events (issue #225).
    goConfig.outputMode = (rawConfig.outputMode as GoLaunchConfig['outputMode']) ?? 'remote';

    return goConfig;
  }
  
  /** Delve attach options forwarded as given; everything else in the attach is pinned. */
  private static readonly DELVE_ATTACH_OPTIONS = [
    'substitutePath', 'stackTraceDepth', 'showGlobalVariables',
    'hideSystemGoroutines', 'goroutineFilters', 'backend'
  ] as const;

  readonly supportedAttachKeys = ['processId', 'stopOnEntry', ...GoDebugAdapter.DELVE_ATTACH_OPTIONS] as const;

  private attachNotices: LaunchConfigDiagnostic[] = [];

  supportsAttach(): boolean { return true; }
  supportsDetach(): boolean { return true; }

  consumeLaunchConfigDiagnostics(): LaunchConfigDiagnostic[] {
    return this.attachNotices.splice(0);
  }

  transformAttachConfig(config: GenericAttachConfig): LanguageSpecificAttachConfig {
    this.attachNotices = [];
    const processId = goProcessId(config.processId);
    if (processId === undefined) {
      throw new AdapterError(
        `Go attach requires processId as a whole number from 1 to ${MAX_PROCESS_ID} (a number, or a string of decimal digits); received ${describeValue(config.processId)}.`,
        AdapterErrorCode.UNSUPPORTED_OPERATION
      );
    }
    // Delve's attach stops the target; stopOnEntry false resumes it after
    // configurationDone. Only a boolean is a choice.
    const stopOnEntry = typeof config.stopOnEntry === 'boolean' ? config.stopOnEntry : true;
    if (config.stopOnEntry !== undefined && typeof config.stopOnEntry !== 'boolean') {
      this.attachNotices.push({
        scope: 'launch',
        key: 'stopOnEntry',
        message: `stopOnEntry: expected a boolean, received ${describeValue(config.stopOnEntry)}; using the attach default (true)`
      });
    }

    const attach: LanguageSpecificAttachConfig = {
      type: 'go',
      request: 'attach',
      mode: 'local',
      processId,
      stopOnEntry,
      stackTraceDepth: 50,
      showGlobalVariables: false,
      hideSystemGoroutines: true
    };
    for (const key of GoDebugAdapter.DELVE_ATTACH_OPTIONS) {
      if (Object.hasOwn(config, key) && config[key] !== undefined) attach[key] = config[key];
    }
    this.attachNotices.push({
      scope: 'launch',
      key: 'output',
      message: "The attached program's stdout and stderr stay on their original streams, so get_output shows only Delve's console messages."
    });
    return attach;
  }

  // ===== DAP Protocol Operations =====
  
  async sendDapRequest<T extends DebugProtocol.Response>(
    _command: string,
    _args?: unknown
  ): Promise<T> {
    throw new Error('DAP request forwarding not implemented - handled by DAP client');
  }
  
  handleDapEvent(event: DebugProtocol.Event): void {
    // Map DAP events to adapter state
    switch (event.event) {
      case 'stopped':
        this.transitionTo(AdapterState.DEBUGGING);
        const stoppedEvent = event as DebugProtocol.StoppedEvent;
        if (stoppedEvent.body?.threadId) {
          this.currentThreadId = stoppedEvent.body.threadId;
        }
        this.emit('stopped', event);
        break;
        
      case 'continued':
        this.transitionTo(AdapterState.DEBUGGING);
        this.emit('continued', event);
        break;
        
      case 'terminated':
        this.transitionTo(AdapterState.DISCONNECTED);
        this.emit('terminated', event);
        break;
        
      case 'exited':
        this.emit('exited', event);
        break;
        
      case 'thread':
        this.emit('thread', event);
        break;
        
      case 'output':
        this.emit('output', event);
        break;
        
      case 'breakpoint':
        this.emit('breakpoint', event);
        break;
    }
  }
  
  handleDapResponse(_response: DebugProtocol.Response): void {
    // No-op: responses handled by ProxyManager
  }
  
  // ===== Connection Management =====
  
  async connect(_host: string, _port: number): Promise<void> {
    this.connected = true;
    this.transitionTo(AdapterState.CONNECTED);
    this.emit('connected');
  }
  
  async disconnect(): Promise<void> {
    this.connected = false;
    this.transitionTo(AdapterState.DISCONNECTED);
    this.emit('disconnected');
  }
  
  isConnected(): boolean {
    return this.connected;
  }
  
  // ===== Error Handling =====
  
  getInstallationInstructions(): string {
    return `Go Debugging Setup:

1. Install Go 1.18 or higher:
   - All platforms: Download from https://go.dev/dl/
   - macOS: brew install go
   - Linux: Use your package manager or download from go.dev

2. Install Delve debugger:
   go install github.com/go-delve/delve/cmd/dlv@latest

3. Verify installation:
   go version
   dlv version

4. Ensure GOPATH/bin is in your PATH:
   - Linux/macOS: export PATH="$PATH:$(go env GOPATH)/bin"
   - Windows: Add %USERPROFILE%\\go\\bin to PATH

For CGO programs (C bindings):
   - macOS: xcode-select --install
   - Linux: Install gcc and libc-dev`;
  }
  
  getMissingExecutableError(): string {
    return `Go not found. Please ensure Go 1.18+ is installed and available in PATH.

Download from: https://go.dev/dl/

After installation, you may need to:
- Add Go to your PATH
- Restart your terminal/IDE
- Set GOROOT if using a custom installation location

You can also specify the Go path explicitly in your debug configuration.`;
  }
  
  // ===== Feature Support =====
  
  supportsFeature(feature: DebugFeature): boolean {
    const supportedFeatures = [
      DebugFeature.CONDITIONAL_BREAKPOINTS,
      DebugFeature.FUNCTION_BREAKPOINTS,
      DebugFeature.EXCEPTION_BREAKPOINTS,
      DebugFeature.VARIABLE_PAGING,
      DebugFeature.EVALUATE_FOR_HOVERS,
      DebugFeature.SET_VARIABLE,
      DebugFeature.LOG_POINTS,
      DebugFeature.TERMINATE_REQUEST,
      DebugFeature.LOADED_SOURCES_REQUEST,
      DebugFeature.STEP_IN_TARGETS_REQUEST
    ];
    
    return supportedFeatures.includes(feature);
  }
  
  getFeatureRequirements(feature: DebugFeature): FeatureRequirement[] {
    const requirements: FeatureRequirement[] = [];
    
    switch (feature) {
      case DebugFeature.CONDITIONAL_BREAKPOINTS:
        requirements.push({
          type: 'dependency',
          description: 'Delve 1.6+',
          required: true
        });
        break;
        
      case DebugFeature.LOG_POINTS:
        requirements.push({
          type: 'version',
          description: 'Delve 1.7+',
          required: true
        });
        break;
        
      case DebugFeature.STEP_BACK:
        requirements.push({
          type: 'configuration',
          description: 'Requires rr (record/replay) support',
          required: false
        });
        break;
    }
    
    return requirements;
  }
  
  getCapabilities(): AdapterCapabilities {
    return {
      supportsConfigurationDoneRequest: true,
      supportsFunctionBreakpoints: true,
      supportsConditionalBreakpoints: true,
      supportsHitConditionalBreakpoints: true,
      supportsEvaluateForHovers: true,
      exceptionBreakpointFilters: [
        {
          filter: 'unrecovered-panic',
          label: 'Unrecovered Panic',
          description: 'Break on unrecovered panics',
          default: true,
          supportsCondition: false
        },
        {
          filter: 'runtime-fatal-throw',
          label: 'Runtime Fatal Throw',
          description: 'Break on fatal runtime errors',
          default: true,
          supportsCondition: false
        }
      ],
      supportsStepBack: false, // Requires rr
      supportsSetVariable: true,
      supportsRestartFrame: false,
      supportsGotoTargetsRequest: false,
      supportsStepInTargetsRequest: true,
      supportsCompletionsRequest: true,
      completionTriggerCharacters: ['.'],
      supportsModulesRequest: false,
      supportsRestartRequest: false,
      supportsExceptionOptions: false,
      supportsValueFormattingOptions: true,
      supportsExceptionInfoRequest: true,
      supportTerminateDebuggee: true,
      supportSuspendDebuggee: true,
      supportsDelayedStackTraceLoading: true,
      supportsLoadedSourcesRequest: true,
      supportsLogPoints: true,
      supportsTerminateThreadsRequest: false,
      supportsSetExpression: false,
      supportsTerminateRequest: true,
      supportsDataBreakpoints: false,
      supportsReadMemoryRequest: true,
      supportsWriteMemoryRequest: false,
      supportsDisassembleRequest: true,
      supportsCancelRequest: false,
      supportsBreakpointLocationsRequest: true,
      supportsClipboardContext: false,
      supportsSteppingGranularity: true,
      supportsInstructionBreakpoints: false,
      supportsExceptionFilterOptions: false,
      supportsSingleThreadExecutionRequests: true
    };
  }
  
  // ===== Go-specific helper methods =====
  
  /**
   * Check Go version
   */
  private async checkGoVersion(goPath: string): Promise<string | null> {
    const cached = this.goPathCache.get(goPath);
    if (cached?.version && (Date.now() - (cached.timestamp || 0) < this.cacheTimeout)) {
      return cached.version;
    }

    const version = await getGoVersion(goPath);

    if (version) {
      this.goPathCache.set(goPath, { path: goPath, version, timestamp: Date.now() });
    }

    return version;
  }
  
  /**
   * Check Delve version
   */
  async checkDelveVersion(dlvPath: string): Promise<string | null> {
    const cached = this.delvePathCache.get(dlvPath);
    if (cached?.version && (Date.now() - (cached.timestamp || 0) < this.cacheTimeout)) {
      return cached.version;
    }

    const version = await getDelveVersion(dlvPath);

    if (version) {
      this.delvePathCache.set(dlvPath, { path: dlvPath, version, timestamp: Date.now() });
    }
    
    return version;
  }
}

/**
 * The dlv mode a program path implies when the caller names none (issue
 * #1036): a `.go` source or a package directory that exists is a
 * compile-and-run target (`debug`); anything else — a prebuilt binary, or a
 * path that cannot be read — runs as it is (`exec`).
 */
/** The largest PID a 32-bit pid_t holds: a larger number reaches ptrace truncated to another process. */
const MAX_PROCESS_ID = 2147483647;

/**
 * A PID from an attach request: a safe-integer number, or a string of
 * decimal digits, from 1 to MAX_PROCESS_ID. Anything else is refused rather
 * than coerced (Number() reads true as 1, '0x10' as 16, '1e2' as 100).
 */
function goProcessId(value: unknown): number | undefined {
  const parsed = typeof value === 'number'
    ? value
    : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : undefined;
  return parsed !== undefined && Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= MAX_PROCESS_ID
    ? parsed
    : undefined;
}

function describeValue(value: unknown): string {
  if (value === undefined) return 'nothing';
  if (typeof value === 'number') return String(value);
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

async function inferLaunchMode(program: unknown): Promise<GoLaunchConfig['mode']> {
  if (typeof program !== 'string') {
    return 'exec';
  }
  if (program.toLowerCase().endsWith('.go')) {
    return 'debug';
  }
  const isDirectory = await fs.stat(program).then(stat => stat.isDirectory()).catch(() => false);
  return isDirectory ? 'debug' : 'exec';
}
