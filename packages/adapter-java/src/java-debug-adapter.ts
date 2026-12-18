/**
 * Java Debug Adapter implementation using JDI bridge (JdiDapServer)
 *
 * JdiDapServer is a single-file Java program that implements a minimal DAP
 * server using JDI (com.sun.jdi.*) directly. It speaks DAP over TCP natively.
 * TCP connection management is handled by the external DAP proxy layer.
 */
import { EventEmitter } from 'events';
import { DebugProtocol } from '@vscode/debugprotocol';
import * as path from 'path';
import {
  IDebugAdapter,
  AdapterState,
  ValidationResult,
  ValidationError,
  ValidationWarning,
  DependencyInfo,
  AdapterConfig,
  AdapterCommand,
  GenericLaunchConfig,
  GenericAttachConfig,
  LanguageSpecificLaunchConfig,
  LanguageSpecificAttachConfig,
  DebugFeature,
  FeatureRequirement,
  AdapterCapabilities,
  AdapterError,
  AdapterErrorCode,
} from '@debugmcp/shared';
import { DebugLanguage, discoveryDirectories } from '@debugmcp/shared';
import { AdapterDependencies } from '@debugmcp/shared';
import { findJavaExecutable, findJavaWithVersion, getJavaSearchPaths } from './utils/java-utils.js';
import { resolveJdiBridgeClassDir, ensureJdiBridge, isJdiBridgeStale } from './utils/jdi-resolver.js';

/** How far above the program's (or the working) directory a source root is looked for: the stale-build check's own bound. */
const SOURCE_ROOT_ANCESTORS = 8;

/**
 * The directories the JDI bridge may find a class's source file under (issue
 * #1138), most specific first. The bridge reports a frame's file as JDI gives
 * it: a path relative to the source root (`com/acme/Tick.java`, or the bare
 * `PauseTest.java` in the default package). Only a line breakpoint set by
 * path told it where that root is, so every other stop (a pause, a function
 * breakpoint, an exception) answered with a name nothing could open, and no
 * `context`. These are the places the launch already knows:
 *
 *   what the caller named (`sourcePaths`, then `sourcePath`);
 *   the program's directory and its ancestors, when the program is a file;
 *   the working directory and its ancestors (the session defaults it to the
 *   script's directory, so a class named by `program: "com.acme.Tick"` is
 *   still found from its source root);
 *   the classpath's directories, where sources often sit beside classes.
 *
 * The bridge takes the first root the relative path exists under.
 *
 * Two lists come back. `all` is every root above. `direct` leaves out the
 * directories reached only by climbing: an ancestor is a candidate source
 * root because a package path (`com/acme/App.java`) under it is specific
 * enough to trust, and a bare `Util.java` is not: some unrelated file of
 * that name four directories up would be answered as the class's source.
 * The bridge looks a default-package class up under `direct` only.
 */
function sourceRootsFor(known: {
  program?: string;
  cwd?: string;
  classpath?: string;
  sourcePath?: string;
  sourcePaths?: unknown;
}): { all: string[]; direct: string[] } {
  const all: string[] = [];
  const direct: string[] = [];
  const add = (dir: string | undefined, climbed = false): void => {
    if (!dir) {
      return;
    }
    if (!all.includes(dir)) {
      all.push(dir);
    }
    if (!climbed && !direct.includes(dir)) {
      direct.push(dir);
    }
  };
  // The directory itself is one the launch named. Its ancestors are candidates only as far as
  // other accounts cannot add names to them (discovery-walk.ts in the shared package).
  const climb = (dir: string): void => {
    add(dir);
    let level = 0;
    for (const current of discoveryDirectories(dir, { limit: SOURCE_ROOT_ANCESTORS + 1 })) {
      if (level++ > 0) {
        add(current, true);
      }
    }
  };

  // A relative entry means what it means to the JVM being launched: relative
  // to its working directory. The bridge would otherwise resolve it against
  // its own, which is the server's. With no working directory known (an
  // attach) a root the caller named is kept as given, and a classpath entry
  // is skipped.
  const cwd = known.cwd && path.isAbsolute(known.cwd) ? known.cwd : undefined;
  const named = (entry: unknown): string | undefined => {
    if (typeof entry !== 'string' || entry === '') {
      return undefined;
    }
    return path.isAbsolute(entry) || !cwd ? entry : path.resolve(cwd, entry);
  };

  if (Array.isArray(known.sourcePaths)) {
    for (const entry of known.sourcePaths) {
      add(named(entry));
    }
  }
  for (const entry of (known.sourcePath ?? '').split(path.delimiter)) {
    add(named(entry));
  }
  if (known.program && path.isAbsolute(known.program)) {
    climb(path.dirname(known.program));
  }
  if (cwd) {
    climb(cwd);
  }
  for (const entry of (known.classpath ?? '').split(path.delimiter)) {
    // An archive holds no loose sources, and `lib/*` names archives.
    if (!entry || /\.(jar|zip)$/i.test(entry) || entry.endsWith('*')) {
      continue;
    }
    add(path.isAbsolute(entry) ? entry : cwd ? path.resolve(cwd, entry) : undefined);
  }
  return { all, direct };
}

/**
 * Java-specific launch configuration
 */
interface JavaLaunchConfig extends LanguageSpecificLaunchConfig {
  mainClass?: string;
  classpath?: string;
  sourcePath?: string;
  /** Directories the bridge resolves a stop's source file under (issue #1138). */
  sourceRoots?: string[];
  /** The ones a default-package class is looked up under: `sourceRoots` without the climbed ancestors. */
  defaultPackageRoots?: string[];
  vmArgs?: string;
  javaPath?: string;
  [key: string]: unknown;
}

/**
 * Java Debug Adapter implementation
 */
export class JavaDebugAdapter extends EventEmitter implements IDebugAdapter {
  readonly language = DebugLanguage.JAVA;
  readonly name = 'Java Debug Adapter (JDI)';

  // Keys that do something on the attach path: what the JDI bridge's attach
  // handler reads (JdiDapServer.handleAttach: host/hostName, port,
  // stopOnEntry) plus generic keys the attach machinery consumes. Unlisted
  // keys still reach the bridge (forwarded with a warning) — this list only
  // powers recognition + typo suggestions (#466). cwd/env are deliberately
  // absent: attach never spawns a process, so they are launch-only (#642).
  readonly supportedAttachKeys = [
    'host',
    'hostName',
    'port',
    'stopOnEntry',
    'timeout',
    'sourcePaths'
  ] as const;

  private state: AdapterState = AdapterState.UNINITIALIZED;
  private dependencies: AdapterDependencies;

  // State
  private currentThreadId: number | null = null;
  private connected = false;

  constructor(dependencies: AdapterDependencies) {
    super();
    this.dependencies = dependencies;
  }

  // ===== Lifecycle Management =====

  async initialize(): Promise<void> {
    this.transitionTo(AdapterState.INITIALIZING);

    try {
      const validation = await this.validateEnvironment();

      if (validation.warnings?.length) {
        for (const warning of validation.warnings) {
          this.dependencies.logger?.warn(`[JavaDebugAdapter] ${warning.message}`);
        }
      }

      if (!validation.valid) {
        this.transitionTo(AdapterState.ERROR);
        throw new AdapterError(
          validation.errors[0]?.message || 'Java environment validation failed',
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

    try {
      // Check the Java executable and its version with one `java -version`
      // (issue #969); the version is the found executable's, not PATH's.
      const { version: javaVersion } = await findJavaWithVersion();
      if (javaVersion) {
        const parts = javaVersion.split('.');
        const major = parseInt(parts[0], 10);
        const effectiveMajor = major === 1 ? parseInt(parts[1], 10) : major;

        if (effectiveMajor < 11) {
          warnings.push({
            code: 'JAVA_VERSION_OLD',
            message: `Java 11+ recommended for best results. Current version: ${javaVersion}`
          });
        }
      }

      // Check JDI bridge
      const bridgeDir = resolveJdiBridgeClassDir();
      if (!bridgeDir) {
        warnings.push({
          code: 'JDI_BRIDGE_NOT_COMPILED',
          message: 'JDI bridge not compiled. Run: pnpm --filter @debugmcp/adapter-java run build:adapter'
        });
      } else if (isJdiBridgeStale()) {
        warnings.push({
          code: 'JDI_BRIDGE_STALE',
          message: `JDI bridge source is newer than the compiled class at ${bridgeDir}; the launch will recompile it (javac required). Or run: pnpm --filter @debugmcp/adapter-java run build:adapter`
        });
      }

    } catch (error) {
      errors.push({
        code: 'JAVA_NOT_FOUND',
        message: error instanceof Error ? error.message : 'Java executable not found',
        recoverable: false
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
        name: 'JDK',
        version: '11+',
        required: true,
        installCommand: 'Download from https://adoptium.net/'
      }
    ];
  }

  // ===== Executable Management =====

  async resolveExecutablePath(preferredPath?: string): Promise<string> {
    return findJavaExecutable(preferredPath);
  }

  getDefaultExecutableName(): string {
    /* istanbul ignore next -- platform-specific executable name */
    return process.platform === 'win32' ? 'java.exe' : 'java';
  }

  getExecutableSearchPaths(): string[] {
    return getJavaSearchPaths();
  }

  // ===== Adapter Configuration =====

  buildAdapterCommand(config: AdapterConfig): AdapterCommand {
    // Find the compiled bridge, compiling on demand — also when the shipped
    // source is newer than the cached class (issue #646: a resolve-only path
    // served stale bridges silently).
    const bridge = ensureJdiBridge();
    const bridgeDir = bridge.dir;
    if (bridge.recompiled) {
      this.dependencies.logger?.info(`[JavaDebugAdapter] JDI bridge source was newer than the compiled class; recompiled into ${bridgeDir}`);
    } else if (bridge.stale) {
      this.dependencies.logger?.warn(
        `[JavaDebugAdapter] JDI bridge source is newer than the compiled class at ${bridgeDir} and could not be recompiled (${bridge.error ?? 'unknown reason'}); ` +
        'running the stale bridge. Run: pnpm --filter @debugmcp/adapter-java run build:adapter'
      );
    }

    if (!bridgeDir) {
      throw new AdapterError(
        'JDI bridge not compiled. Run: pnpm --filter @debugmcp/adapter-java run build:adapter',
        AdapterErrorCode.ENVIRONMENT_INVALID
      );
    }

    if (!config.adapterPort || config.adapterPort === 0) {
      throw new AdapterError(
        `Valid TCP port required for Java adapter. Port was: ${config.adapterPort}`,
        AdapterErrorCode.ENVIRONMENT_INVALID
      );
    }

    // Build java executable path from JAVA_HOME or default
    /* istanbul ignore next -- platform-specific executable name */
    const javaExe = process.platform === 'win32' ? 'java.exe' : 'java';
    const javaCmd = process.env.JAVA_HOME
      ? path.join(process.env.JAVA_HOME, 'bin', javaExe)
      : 'java';

    const env: Record<string, string> = { ...process.env as Record<string, string> };

    this.dependencies.logger?.info(`[JavaDebugAdapter] Using JDI bridge at: ${bridgeDir}`);
    this.dependencies.logger?.info(`[JavaDebugAdapter] Listening on port: ${config.adapterPort}`);

    // Owner PID is stamped onto the spawned debuggee JVM so a future startup
    // can detect leaked JVMs (owner dead) and reap them. MCP_DEBUGGER_MAIN_PID
    // is set by src/main.ts main(); fall back to ppid for tests that exercise
    // the adapter directly without the CLI bootstrap.
    const ownerPid = process.env.MCP_DEBUGGER_MAIN_PID ?? String(process.ppid);

    return {
      command: javaCmd,
      args: [
        '-cp', bridgeDir,
        'JdiDapServer',
        '--port', String(config.adapterPort),
        '--owner-pid', ownerPid,
      ],
      env
    };
  }

  getAdapterModuleName(): string {
    return 'jdi-bridge';
  }

  getAdapterInstallCommand(): string {
    return 'pnpm --filter @debugmcp/adapter-java run build:adapter';
  }

  // ===== Debug Configuration =====

  async transformLaunchConfig(config: GenericLaunchConfig): Promise<LanguageSpecificLaunchConfig> {
    const javaConfig: JavaLaunchConfig = {
      ...config,
      type: 'java',
      request: 'launch',
      stopOnEntry: config.stopOnEntry ?? true,
    };

    // If a .java source file is provided as 'program', determine mainClass
    const program = config.program;
    if (program) {
      if (program.endsWith('.java')) {
        javaConfig.mainClass = path.basename(program, '.java');
      } else {
        javaConfig.mainClass = program;
      }
    }

    // Pass through classpath if provided
    const classpath = (config as Record<string, unknown>).classpath as string | undefined;
    if (classpath) {
      javaConfig.classpath = classpath;
    }

    // Pass through sourcePath if provided
    const sourcePath = (config as Record<string, unknown>).sourcePath as string | undefined;
    if (sourcePath) {
      javaConfig.sourcePath = sourcePath;
    }

    if (config.cwd) {
      javaConfig.cwd = config.cwd;
    }

    // Where the bridge may find a class's source file (issue #1138).
    const sourceRoots = sourceRootsFor({
      program,
      cwd: config.cwd,
      classpath,
      sourcePath,
      sourcePaths: (config as Record<string, unknown>).sourcePaths
    });
    javaConfig.sourceRoots = sourceRoots.all;
    javaConfig.defaultPackageRoots = sourceRoots.direct;

    if (config.env) {
      javaConfig.env = config.env;
    }

    if (config.args) {
      javaConfig.args = config.args;
    }

    return javaConfig;
  }

  // ===== Attach Support =====

  supportsAttach(): boolean {
    return true;
  }

  transformAttachConfig(config: GenericAttachConfig): LanguageSpecificAttachConfig {
    const {
      request: _request,
      __attachMode: _attachMode,
      processId: _processId,
      processName: _processName,
      identifierType: _identifierType,
      host,
      port,
      ...rest
    } = config as Record<string, unknown>;
    void _request; void _attachMode; void _processId; void _processName;
    void _identifierType;

    // An attach knows no program and spawns nothing: the source roots are
    // the ones the caller named (issue #1138), none of them climbed to.
    const attachRoots = sourceRootsFor({ sourcePaths: rest.sourcePaths }).all;

    // Advanced passthrough (the JDI bridge ignores keys it doesn't read) with
    // the normalized attach shape on top (issues #450/#466).
    return {
      ...rest,
      type: 'java',
      request: 'attach',
      host: (host as string | undefined) || 'localhost',
      port: port as number | undefined,
      sourceRoots: attachRoots,
      defaultPackageRoots: attachRoots,
    } as LanguageSpecificAttachConfig;
  }

  // ===== DAP Protocol Operations =====

  async sendDapRequest<T extends DebugProtocol.Response>(
    _command: string,
    _args?: unknown
  ): Promise<T> {
    throw new Error('DAP request forwarding not implemented - handled by DAP client');
  }

  handleDapEvent(event: DebugProtocol.Event): void {
    switch (event.event) {
      case 'stopped':
        this.transitionTo(AdapterState.DEBUGGING);
        if (event.body?.threadId != null) {
          this.currentThreadId = event.body.threadId;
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
    // No-op: DAP responses handled by the proxy layer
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
    return `Java Debugging Setup:

1. Install JDK 11 or higher (JDK 21+ recommended):
   - All platforms: Download from https://adoptium.net/
   - macOS: brew install openjdk
   - Ubuntu: sudo apt install openjdk-17-jdk
   - Windows: Download from https://adoptium.net/

2. Compile the JDI bridge:
   cd packages/adapter-java
   pnpm run build:adapter

3. Verify installation:
   java -version
   # Should show JDK 11+

4. Ensure JAVA_HOME is set (optional but recommended):
   export JAVA_HOME=/path/to/jdk`;
  }

  getMissingExecutableError(): string {
    return `Java not found. Please ensure JDK 11+ is installed and available in PATH.

Download from: https://adoptium.net/

After installation:
- Add Java to your PATH
- Set JAVA_HOME environment variable
- Restart your terminal`;
  }

  // ===== Feature Support =====

  supportsFeature(feature: DebugFeature): boolean {
    const supportedFeatures = [
      DebugFeature.CONDITIONAL_BREAKPOINTS,
      DebugFeature.FUNCTION_BREAKPOINTS,
      DebugFeature.EXCEPTION_BREAKPOINTS,
      DebugFeature.EVALUATE_FOR_HOVERS,
      DebugFeature.TERMINATE_REQUEST,
    ];

    return supportedFeatures.includes(feature);
  }

  getFeatureRequirements(feature: DebugFeature): FeatureRequirement[] {
    const requirements: FeatureRequirement[] = [];

    switch (feature) {
      case DebugFeature.CONDITIONAL_BREAKPOINTS:
        requirements.push({
          type: 'dependency',
          description: 'JDK 21+ with JDI support',
          required: true
        });
        break;

      case DebugFeature.EXCEPTION_BREAKPOINTS:
        requirements.push({
          type: 'dependency',
          description: 'JDI exception request support',
          required: true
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
      supportsHitConditionalBreakpoints: false,
      supportsEvaluateForHovers: true,
      exceptionBreakpointFilters: [
        {
          filter: 'caught',
          label: 'Caught Exceptions',
          description: 'Break on caught exceptions',
          default: false,
          supportsCondition: false
        },
        {
          filter: 'uncaught',
          label: 'Uncaught Exceptions',
          description: 'Break on uncaught exceptions',
          default: true,
          supportsCondition: false
        }
      ],
      supportsStepBack: false,
      supportsSetVariable: false,
      supportsRestartFrame: false,
      supportsGotoTargetsRequest: false,
      supportsStepInTargetsRequest: false,
      supportsCompletionsRequest: false,
      supportsModulesRequest: false,
      supportsRestartRequest: false,
      supportsExceptionOptions: false,
      supportsValueFormattingOptions: false,
      supportsExceptionInfoRequest: true,
      supportTerminateDebuggee: true,
      supportSuspendDebuggee: false,
      supportsDelayedStackTraceLoading: false,
      supportsLoadedSourcesRequest: false,
      supportsLogPoints: false,
      supportsTerminateThreadsRequest: false,
      supportsSetExpression: false,
      supportsTerminateRequest: true,
      supportsDataBreakpoints: false,
      supportsReadMemoryRequest: false,
      supportsWriteMemoryRequest: false,
      supportsDisassembleRequest: false,
      supportsCancelRequest: false,
      supportsBreakpointLocationsRequest: false,
      supportsClipboardContext: false,
      supportsSteppingGranularity: false,
      supportsInstructionBreakpoints: false,
      supportsExceptionFilterOptions: false,
      supportsSingleThreadExecutionRequests: false
    };
  }
}
