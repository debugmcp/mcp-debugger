/**
 * Python Debug Adapter implementation
 * 
 * Provides Python-specific debugging functionality using debugpy.
 * Encapsulates all Python-specific logic including executable discovery,
 * environment validation, and debugpy integration.
 * 
 * @since 2.0.0
 */
import { EventEmitter } from 'events';
import { spawn } from 'child_process';
import { DebugProtocol } from '@vscode/debugprotocol';
import * as path from 'path';
import { 
  IDebugAdapter,
  AdapterState,
  ValidationResult,
  ValidationError,
  ValidationWarning,
  DependencyInfo,
  AdapterCommand,
  AdapterConfig,
  GenericLaunchConfig,
  LanguageSpecificLaunchConfig,
  GenericAttachConfig,
  LanguageSpecificAttachConfig,
  DebugFeature,
  FeatureRequirement,
  AdapterCapabilities,
  AdapterError,
  AdapterErrorCode,
  AdapterEvents,
  LaunchConfigDiagnostic
} from '@debugmcp/shared';
import { DebugLanguage, PythonAdapterPolicy, launchTargetKeysOf, namesLaunchTarget } from '@debugmcp/shared';
import { AdapterDependencies } from '@debugmcp/shared';
import { isSharedDrop, knownDir, pathDirectories, resolveCommand, sanitizeStderrTail } from '@debugmcp/shared';
import { directoryAbovePackage } from './utils/package-root.js';
import { findPythonExecutable, getPythonVersion } from './utils/python-utils.js';
import { expandPytestLaunch, PYTHON_TEST_RUNNERS } from './test-runners.js';

/**
 * debugpy's launch targets other than `program`, read off the policy that
 * declares them so the two cannot drift (issue #985): the connection manager
 * leaves `program` out for these, and the transform here drops the stand-in.
 */
const PYTHON_NON_PROGRAM_TARGETS = launchTargetKeysOf(PythonAdapterPolicy).filter(key => key !== 'program');

/** How each target is spelled on a python command line, for the launch notice. */
const LAUNCH_TARGET_FLAGS: Record<string, string> = { module: 'python -m', code: 'python -c' };

/**
 * The `clientOS` an attach sends by default (issue #1304): the operating
 * system of the machine this server runs on, which is the DAP client, spelled
 * as pydevd compares it. `pydevd_file_utils.set_ide_os` asserts `WINDOWS` or
 * `UNIX` and maps PyCharm's `WIN`; debugpy 1.8 upper-cases the key first
 * (`pydevd_json_debug_options.py`), so `windows`, `unix` and `win` pass in any
 * case, an empty string skips `set_ide_os` and so leaves pydevd's current
 * client-system setting unchanged, and any other value fails the attach in
 * the target. That setting starts as the TARGET's own system (`_ide_os =
 * "WINDOWS" if IS_WINDOWS else "UNIX"`) and is kept between attaches to the
 * same process, so without a value the target's own system is assumed unless
 * an earlier attach set another. The value decides which separator pydevd
 * expects in the client's paths, `localRoot` included, and writes in the paths
 * it translates back. When a Linux target took a Windows client for Linux, roots without
 * a trailing separator went wrong: `C:\…\app\service.py` matched `localRoot`
 * `C:\…\app`, but the rest of the path kept its `\` (`/srv/app\service.py`,
 * no such file on the target, so "Breakpoint in file that does not exist."),
 * and a stop reached through the target's path came back as
 * `C:\…\app/service.py`. Roots that both ended in a separator already
 * translated. A launch needs none of this: its debuggee runs on this machine.
 */
function hostClientOS(): 'WINDOWS' | 'UNIX' {
  return process.platform === 'win32' ? 'WINDOWS' : 'UNIX';
}

/** A key the caller passed: present with a value other than null or undefined. */
function isPassed(value: unknown): boolean {
  return value !== undefined && value !== null;
}

/**
 * Cache entry for Python executable paths
 */
interface PythonPathCacheEntry {
  path: string;
  timestamp: number;
  version?: string;
  hasDebugpy?: boolean;
}

/**
 * Python-specific launch configuration
 */
interface PythonLaunchConfig extends LanguageSpecificLaunchConfig {
  module?: string;              // For -m module execution (issue #985: replaces `program`)
  code?: string | string[];     // For -c code execution (replaces `program` too)
  pythonArgs?: string[];        // Additional Python arguments
  console?: 'integratedTerminal' | 'internalConsole' | 'externalTerminal';
  django?: boolean;             // Django debugging support
  flask?: boolean;              // Flask debugging support
  jinja?: boolean;             // Jinja template debugging
  redirectOutput?: boolean;     // Redirect output to debug console
  showReturnValue?: boolean;    // Show function return values
  subProcess?: boolean;         // debugpy's sub-process debugging: on by default, each Python child a child session (issue #1081)
  [key: string]: unknown;       // Required by LanguageSpecificLaunchConfig
}

/**
 * Python-specific attach configuration (debugpy client-connect shape)
 */
interface PythonAttachConfig extends LanguageSpecificAttachConfig {
  type: 'python';
  request: 'attach';
  name: string;
  connect: { host: string; port: number };
  justMyCode: boolean;
  cwd?: string;
  env?: Record<string, string>;
  pathMappings?: Array<{ localRoot: string; remoteRoot: string }>;
  /** The style of the paths this client sends: this machine's unless the caller named one (issue #1304). */
  clientOS?: unknown;
}

/**
 * Python Debug Adapter implementation
 */
export class PythonDebugAdapter extends EventEmitter implements IDebugAdapter {
  readonly language = DebugLanguage.PYTHON;
  readonly name = 'Python Debug Adapter';
  
  // debugpy attach schema https://github.com/microsoft/debugpy/wiki/Debug-configuration-settings
  // plus the generic keys transformAttachConfig special-cases. Unlisted keys
  // still reach debugpy (forwarded with a warning) — this list only powers
  // recognition + typo suggestions (#466).
  readonly supportedAttachKeys = [
    'host',
    'port',
    'justMyCode',
    'pathMappings',
    'redirectOutput',
    'showReturnValue',
    'subProcess',
    'clientOS',
    'django',
    'jinja',
    'stopOnEntry',
    'cwd',
    'env',
    'logToFile',
    'steppingResumesAllThreads',
    'rules'
  ] as const;

  private state: AdapterState = AdapterState.UNINITIALIZED;
  private dependencies: AdapterDependencies;
  
  // Caching
  private pythonPathCache = new Map<string, PythonPathCacheEntry>();
  private readonly cacheTimeout = 60000; // 1 minute
  
  // State
  private currentThreadId: number | null = null;
  private connected = false;
  /** The last launch transform's notes, drained by the session layer (`consumeLaunchConfigDiagnostics`). */
  private launchDiagnostics: LaunchConfigDiagnostic[] = [];
  /** The test-runner preset keys the transform turns into a pytest module launch (issue #985). */
  readonly consumedLaunchKeys = ['testRunner', 'testTarget'] as const;
  
  constructor(dependencies: AdapterDependencies) {
    super();
    this.dependencies = dependencies;
  }
  
  // ===== Lifecycle Management =====
  
  async initialize(): Promise<void> {
    if (process.env.CI === 'true') {
      console.error('[PythonDebugAdapter] Starting initialize()');
    }
    this.transitionTo(AdapterState.INITIALIZING);

    try {
      // Validate environment
      if (process.env.CI === 'true') {
        console.error('[PythonDebugAdapter] Calling validateEnvironment()');
      }
      const validation = await this.validateEnvironment();
      if (!validation.valid) {
        if (process.env.CI === 'true') {
          console.error('[PythonDebugAdapter] Validation failed:', validation.errors);
        }
        this.transitionTo(AdapterState.ERROR);
        throw new AdapterError(
          validation.errors[0]?.message || 'Python environment validation failed',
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
    this.pythonPathCache.clear();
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
  
  async validateEnvironment(executablePath?: string): Promise<ValidationResult> {
    const errors: ValidationError[] = [];
    const warnings: ValidationWarning[] = [];

    try {
      // Check Python executable. Validate the interpreter the user actually configured
      // (e.g. a virtualenv python) rather than an auto-detected system one — see issue #106.
      if (process.env.CI === 'true') {
        console.error('[PythonDebugAdapter] Resolving Python executable path...');
      }
      const pythonPath = await this.resolveExecutablePath(executablePath);
      if (process.env.CI === 'true') {
        console.error('[PythonDebugAdapter] Resolved Python path:', pythonPath);
      }
      
      // Check Python version
      const version = await this.checkPythonVersion(pythonPath);
      if (version) {
        const [major, minor] = version.split('.').map(Number);
        if (major < 3 || (major === 3 && minor < 7)) {
          errors.push({
            code: 'PYTHON_VERSION_TOO_OLD',
            message: `Python 3.7 or higher required. Current version: ${version}`,
            recoverable: false
          });
        }
      } else {
        warnings.push({
          code: 'PYTHON_VERSION_CHECK_FAILED',
          message: 'Could not determine Python version'
        });
      }
      
      // Check debugpy installation. When the user configured an explicit interpreter we fail
      // fast with a clear, correct error for that interpreter. When the interpreter was merely
      // auto-detected (no executablePath given), debugpy may still live in the user's virtualenv,
      // so we downgrade to a warning and re-check at launch time — consistent with the factory's
      // #16 fix and avoids blocking virtualenv users (issue #106).
      const hasDebugpy = await this.checkDebugpyInstalled(pythonPath);
      if (!hasDebugpy) {
        if (executablePath) {
          errors.push({
            code: 'DEBUGPY_NOT_INSTALLED',
            message: `debugpy not installed for ${pythonPath}. Run: ${pythonPath} -m pip install debugpy`,
            recoverable: true
          });
        } else {
          warnings.push({
            code: 'DEBUGPY_NOT_INSTALLED',
            message: 'debugpy not found in the auto-detected Python. If using a virtualenv, ' +
              'pass its interpreter as executablePath; otherwise run: pip install debugpy'
          });
        }
      }
      
      // Check if in virtual environment
      const isVenv = await this.detectVirtualEnv(pythonPath);
      if (isVenv) {
        this.dependencies.logger?.info('[PythonDebugAdapter] Virtual environment detected');
      }
      
    } catch (error) {
      if (process.env.CI === 'true') {
        console.error('[PythonDebugAdapter] validateEnvironment catch block error:', error);
      }
      errors.push({
        code: 'PYTHON_NOT_FOUND',
        message: error instanceof Error ? error.message : 'Python executable not found',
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
        name: 'Python',
        version: '3.7+',
        required: true,
        installCommand: 'Download from https://python.org'
      },
      {
        name: 'debugpy',
        version: 'latest',
        required: true,
        installCommand: 'pip install debugpy'
      }
    ];
  }
  
  // ===== Executable Management =====
  
  async resolveExecutablePath(preferredPath?: string): Promise<string> {
    // Check cache first
    const cacheKey = preferredPath || 'default';
    const cached = this.pythonPathCache.get(cacheKey);
    
    if (cached && Date.now() - cached.timestamp < this.cacheTimeout) {
      this.dependencies.logger?.debug(`[PythonDebugAdapter] Using cached Python path: ${cached.path}`);
      return cached.path;
    }
    
    // Find Python executable
    const pythonPath = await findPythonExecutable(
      preferredPath,
      this.dependencies.logger
    );
    
    // Cache the result
    this.pythonPathCache.set(cacheKey, {
      path: pythonPath,
      timestamp: Date.now()
    });
    
    return pythonPath;
  }
  
  getDefaultExecutableName(): string {
    switch (process.platform) {
      case 'win32':
        return 'py';
      default:
        return 'python3';
    }
  }
  
  getExecutableSearchPaths(): string[] {
    const paths: string[] = [];
    
    // Add common Python installation paths
    if (process.platform === 'win32') {
      // Under Program Files and the user's own profile; not the old `C:\PythonNN` at the root of the drive.
      paths.push(
        'C:\\Program Files\\Python313',
        'C:\\Program Files\\Python312',
        'C:\\Program Files\\Python311',
        'C:\\Program Files\\Python310',
        'C:\\Program Files\\Python39',
        'C:\\Program Files\\Python38',
        'C:\\Program Files\\Python37',
        ...knownDir(process.env.LOCALAPPDATA, 'Programs', 'Python', 'Python313'),
        ...knownDir(process.env.LOCALAPPDATA, 'Programs', 'Python', 'Python312'),
        ...knownDir(process.env.LOCALAPPDATA, 'Programs', 'Python', 'Python311'),
        ...knownDir(process.env.LOCALAPPDATA, 'Programs', 'Python', 'Python310'),
        ...knownDir(process.env.LOCALAPPDATA, 'Programs', 'Python', 'Python39'),
        ...knownDir(process.env.LOCALAPPDATA, 'Programs', 'Python', 'Python38'),
        ...knownDir(process.env.LOCALAPPDATA, 'Programs', 'Python', 'Python37')
      );
    } else if (process.platform === 'darwin') {
      paths.push(
        '/usr/local/bin',
        '/opt/homebrew/bin',
        '/usr/bin'
      );
    } else {
      paths.push(
        '/usr/bin',
        '/usr/local/bin',
        '/opt/python/bin'
      );
    }
    
    // Add PATH directories
    // PATH's absolute entries: a relative or empty one is the working directory.
    paths.push(...pathDirectories());
    
    return paths;
  }
  
  // ===== Adapter Configuration =====
  
  /**
   * The adapter runs under the session's interpreter as resolved, python.exe
   * included. On Windows it used to be swapped for a sibling pythonw.exe
   * (#215, when the adapter was spawned detached and its console-subsystem
   * launcher got a visible console). debugpy's launch `python` defaults to
   * the adapter's own interpreter, so the launcher and the debuggee ran
   * windowless too, and a debuggee child that inherited a standard handle
   * (pytest-xdist's execnet workers under a venv) died inside `subprocess`
   * with `WinError 6` (issue #993). Since #931 the proxy spawns the adapter
   * with windowsHide (CREATE_NO_WINDOW): a hidden console that the launcher
   * and the debuggee inherit — measured at zero visible console windows per
   * session with the #219 watcher — so the swap bought nothing and cost the
   * debuggee its handles.
   */
  buildAdapterCommand(config: AdapterConfig): AdapterCommand {
    return {
      command: config.executablePath,
      args: [
        '-m', 'debugpy.adapter',
        '--host', config.adapterHost,
        '--port', config.adapterPort.toString()
      ],
      env: {
        // DEBUGPY_LOG_DIR is not set here. debugpy also turns its debug log on
        // inside the debugged program when it is set, which doubled the cost of
        // a logpoint hit (#1264). An operator who wants debugpy's logs sets it in
        // the server's environment, and it passes through with process.env.
        ...process.env,
        PYTHONUNBUFFERED: '1'   // Ensure unbuffered output
      }
    };
  }

  getAdapterModuleName(): string {
    return 'debugpy.adapter';
  }
  
  getAdapterInstallCommand(): string {
    return 'pip install debugpy';
  }
  
  // ===== Debug Configuration =====
  
  async transformLaunchConfig(config: GenericLaunchConfig): Promise<LanguageSpecificLaunchConfig> {
    this.launchDiagnostics = [];
    const requestedConsole = (config as PythonLaunchConfig).console;
    const requestedSubProcess = (config as PythonLaunchConfig).subProcess;
    const pythonConfig: PythonLaunchConfig = {
      ...config,
      type: 'python',
      request: 'launch',
      name: 'Python: Current File',
      // Honor a user-supplied console mode (#215); default to internalConsole
      // since this server is headless and cannot service runInTerminal requests.
      console: requestedConsole ?? 'internalConsole',
      redirectOutput: true,
      showReturnValue: true,
      justMyCode: config.justMyCode ?? true,
      stopOnEntry: config.stopOnEntry ?? false,
      // debugpy reports every Python child the program starts when this is on
      // (its own default too), and the server adopts each report as a child
      // debug session that stops on this session's breakpoints, reported by
      // this session's wait_for_stop (the session tree, issue #1081). On by
      // default, sent explicitly so the delivered child configuration and the
      // logs show it; an explicit false opts this launch out and its children
      // run undebugged, as they did before the tree.
      subProcess: requestedSubProcess ?? true
    };
    if (requestedSubProcess === false) {
      this.launchDiagnostics.push({
        key: 'subProcess',
        message: 'forwarded — the Python children this program starts run undebugged: a breakpoint only a child reaches will not hit; omit the key to debug them as child sessions (issue #1081)'
      });
    }

    // A test-runner preset (issue #985 M1) becomes a module launch of the
    // runner; the module handling below then takes over.
    if (pythonConfig.testRunner !== undefined && pythonConfig.testRunner !== null) {
      await this.applyTestRunnerPreset(pythonConfig);
    }

    // debugpy runs exactly one of `program`, `module` and `code` ('"program",
    // "module", and "code" are mutually exclusive'), and the session layer
    // fills `program` from scriptPath before this transform runs. A module or
    // code target is what the caller asked to run, so `program` goes — the
    // stand-in path it carried says which file the launch is about, which the
    // cwd default below needs (issue #985). Both keys get a note; the session
    // layer shows the `program` one only when the caller passed that key.
    const target = PYTHON_NON_PROGRAM_TARGETS.find(key => namesLaunchTarget(pythonConfig, [key]));
    if (!target) {
      return pythonConfig;
    }
    const flag = LAUNCH_TARGET_FLAGS[target] ?? target;
    this.launchDiagnostics.push(
      { key: target, message: `launched as a ${target} (${flag}); program is not sent — debugpy takes one target: program, module or code` },
      { key: 'program', message: `not sent: ${target} names what runs (debugpy takes one target: program, module or code)` }
    );
    const { program: standIn, ...withoutProgram } = pythonConfig;
    // `python -m` resolves the module from cwd, and the launcher leaves cwd
    // unset for a target launch: the script's directory — its default for a
    // program launch — is inside the package, where `python -m modpkg` fails
    // with "No module named modpkg". Default to the directory above the
    // top-most package the stand-in file is in; a caller's cwd wins.
    if (withoutProgram.cwd === undefined && typeof standIn === 'string' && standIn.length > 0) {
      const standInDir = path.dirname(standIn);
      const cwd = directoryAbovePackage(standInDir, (file) => this.dependencies.fileSystem.existsSync(file));
      if (cwd !== undefined) {
        withoutProgram.cwd = cwd;
        this.launchDiagnostics.push({
          key: 'cwd',
          scope: 'launch',
          message: `cwd: ${cwd} — the directory above the top-most package containing scriptPath, where python -m resolves the module from; pass cwd to run from elsewhere`
        });
      } else {
        // The directory above the package is one other accounts can add files to, and
        // python -m puts the working directory first on its module path. Left unset, the
        // launch would run wherever the debug adapter was started, so the script's own
        // directory is named: the import then fails by name instead of reading that place.
        withoutProgram.cwd = standInDir;
        this.launchDiagnostics.push({
          key: 'cwd',
          scope: 'launch',
          message: `cwd: not set to the directory above the top-most package containing scriptPath, because other accounts can add files to that directory and python -m imports from the working directory first; the launch runs from scriptPath's own directory, ${standInDir}${isSharedDrop(standInDir) ? ', which other accounts can add files to as well' : ''}. Pass cwd to choose where it runs`
        });
      }
    }
    return withoutProgram as LanguageSpecificLaunchConfig;
  }

  /**
   * `testRunner: "pytest"` (issue #985 M1): the stand-in `program` is the
   * test file; the launch becomes `python -m pytest <node id> -x …` from the
   * pytest rootdir, with `testRunner`/`testTarget` consumed. The core's gate
   * refused an undeclared runner before the session changed state; this is
   * the adapter's own word on the same fact, for callers that reach the
   * transform another way.
   */
  private async applyTestRunnerPreset(config: PythonLaunchConfig): Promise<void> {
    const runner = config.testRunner;
    if (typeof runner !== 'string' || !(PYTHON_TEST_RUNNERS as readonly string[]).includes(runner)) {
      throw new AdapterError(
        `testRunner '${String(runner)}' is not a Python test-runner preset; this adapter takes: ${PYTHON_TEST_RUNNERS.join(', ')}`,
        AdapterErrorCode.UNSUPPORTED_OPERATION
      );
    }
    const file = typeof config.program === 'string' && config.program.length > 0 ? config.program : undefined;
    if (file === undefined) {
      throw new AdapterError(
        'testRunner needs scriptPath to name the test file to run',
        AdapterErrorCode.UNSUPPORTED_OPERATION
      );
    }
    let expansion: Awaited<ReturnType<typeof expandPytestLaunch>>;
    try {
      expansion = await expandPytestLaunch({
        file,
        testTarget: config.testTarget,
        args: config.args,
        cwd: config.cwd,
        existsSync: candidate => this.dependencies.fileSystem.existsSync(candidate),
        readFile: candidate => this.dependencies.fileSystem.readFile(candidate, 'utf-8')
      });
    } catch (error) {
      throw new AdapterError(error instanceof Error ? error.message : String(error), AdapterErrorCode.UNSUPPORTED_OPERATION);
    }
    delete config.testRunner;
    delete config.testTarget;
    config.module = expansion.module;
    config.args = expansion.args;
    config.cwd = expansion.cwd;
    // A launch-scoped label, not the caller's `testRunner` key: the session
    // layer would otherwise render it as `adapterLaunchConfig.testRunner: …`.
    this.launchDiagnostics.push({
      key: 'preset',
      scope: 'launch',
      message: `testRunner: ${runner} → python -m pytest ${expansion.args.join(' ')} (cwd ${expansion.cwd}: ${expansion.cwdReason})`
    });
  }

  consumeLaunchConfigDiagnostics(): readonly LaunchConfigDiagnostic[] {
    const out = this.launchDiagnostics;
    this.launchDiagnostics = [];
    return out;
  }
  
  supportsAttach(): boolean {
    return true;
  }

  supportsDetach(): boolean {
    return true;
  }

  usesDirectConnectForAttach(): boolean {
    return true;
  }

  transformAttachConfig(config: GenericAttachConfig): PythonAttachConfig {
    const host = config.host || '127.0.0.1';
    const port = config.port;

    if (typeof port !== 'number') {
      if (config.processId !== undefined || config.processName !== undefined) {
        throw new AdapterError(
          'Python attach does not support attaching by process ID or name. ' +
          'Start the target with: python -m debugpy --listen 127.0.0.1:<port> script.py and attach to that port',
          AdapterErrorCode.ENVIRONMENT_INVALID
        );
      }
      throw new AdapterError(
        'Python attach requires the port of a listening debugpy endpoint ' +
        '(python -m debugpy --listen 127.0.0.1:<port> script.py)',
        AdapterErrorCode.ENVIRONMENT_INVALID
      );
    }

    const {
      request: _request,
      __attachMode: _attachMode,
      host: _host,
      port: _port,
      // debugpy rejects configs carrying both `connect` and top-level
      // host/port ("mutually exclusive"), so those must not leak through.
      console: _console,
      processId: _processId,
      processName: _processName,
      identifierType: _identifierType,
      timeout: _timeout,
      sourcePaths: _sourcePaths,
      // ptvsd-era sugar; debugpy's native shape is pathMappings. Stripping
      // (rather than forwarding or converting) keeps one canonical lever —
      // the session layer reports adapterConfig keys dropped here (#450).
      localRoot: _localRoot,
      remoteRoot: _remoteRoot,
      justMyCode,
      stopOnEntry,
      cwd,
      env,
      subProcess,
      clientOS,
      ...rest
    } = config as Record<string, unknown>;
    void _request; void _attachMode; void _host; void _port; void _console;
    void _processId; void _processName; void _identifierType; void _timeout;
    void _sourcePaths; void _localRoot; void _remoteRoot;

    // Advanced passthrough (pathMappings, subProcess, django, …) with the
    // normalized debugpy client-connect shape on top (issue #450).
    const attachConfig: PythonAttachConfig = {
      ...rest,
      type: 'python',
      request: 'attach',
      name: 'Python: Attach',
      // The adapter policy's spawn config reads connect.* too.
      connect: { host, port },
      justMyCode: (justMyCode as boolean | undefined) ?? true,
      // Same default as the launch transform, for the record only: a target
      // started with `python -m debugpy --listen` decides sub-process
      // debugging itself at listen time (on unless `--configure-subProcess
      // false` / `debugpy.configure(subProcess=False)`), and its children
      // report on this connection whatever this request says — measured in
      // tests/adapters/python/integration/python-subprocess-attach.test.ts
      // (the session tree, issue #1081). An explicit false is forwarded with
      // a note, since it changes nothing.
      subProcess: (subProcess as boolean | undefined) ?? true
    };

    // The adapter adds clientOS only when the caller passed none of clientOS,
    // debugOptions and options, pydevd's client options (issue #1304); a
    // clientOS the caller passed is forwarded as given.
    if (isPassed(clientOS)) {
      attachConfig.clientOS = clientOS;
    } else if (!isPassed(rest.debugOptions) && !isPassed(rest.options)) {
      attachConfig.clientOS = hostClientOS();
    }
    if (subProcess === false) {
      this.launchDiagnostics.push({
        key: 'subProcess',
        message: 'forwarded, but a target started with python -m debugpy --listen decides sub-process debugging itself: its Python children are reported and become child sessions unless the target was started with --configure-subProcess false (or called debugpy.configure(subProcess=False)) (issue #1081)'
      });
    }

    if (stopOnEntry !== undefined) {
      attachConfig.stopOnEntry = stopOnEntry as boolean;
    }

    if (cwd) {
      attachConfig.cwd = cwd as string;
    }

    if (env) {
      attachConfig.env = env as Record<string, string>;
    }

    return attachConfig;
  }

  // ===== DAP Protocol Operations =====
  
  async sendDapRequest<T extends DebugProtocol.Response>(
    command: string, 
    args?: unknown
  ): Promise<T> {
    // This will be handled by ProxyManager
    // Adapter just needs to validate the request is appropriate for Python
    
    // Validate Python-specific commands
    if (command === 'setExceptionBreakpoints' && args) {
      const exceptionArgs = args as DebugProtocol.SetExceptionBreakpointsArguments;
      // Ensure Python exception filters are valid
      const validFilters = ['raised', 'uncaught', 'userUnhandled'];
      const invalidFilters = exceptionArgs.filters?.filter(f => !validFilters.includes(f));
      if (invalidFilters?.length) {
        throw new AdapterError(
          `Invalid Python exception filters: ${invalidFilters.join(', ')}`,
          AdapterErrorCode.INVALID_RESPONSE
        );
      }
    }
    
    // ProxyManager will handle actual communication
    return {} as T;
  }
  
  handleDapEvent(event: DebugProtocol.Event): void {
    // Update thread ID on stopped events
    if (event.event === 'stopped' && event.body?.threadId) {
      this.currentThreadId = event.body.threadId;
    }
    
    type AdapterEventName = Extract<keyof AdapterEvents, string | symbol>;
    this.emit(event.event as AdapterEventName, event.body);
  }
  
  handleDapResponse(_response: DebugProtocol.Response): void {
    // Python adapter doesn't need special response handling
  }
  
  // ===== Connection Management =====
  
  async connect(host: string, port: number): Promise<void> {
    // Connection is handled by ProxyManager
    // Mark adapter as connected
    this.dependencies.logger?.debug(`[PythonDebugAdapter] Connect request to ${host}:${port}`);
    
    this.connected = true;
    this.transitionTo(AdapterState.CONNECTED);
    this.emit('connected');
  }
  
  async disconnect(): Promise<void> {
    this.connected = false;
    this.currentThreadId = null;
    this.transitionTo(AdapterState.DISCONNECTED);
    this.emit('disconnected');
  }
  
  isConnected(): boolean {
    return this.connected;
  }
  
  // ===== Error Handling =====
  
  getInstallationInstructions(): string {
    return `Python Debugging Setup:

1. Install Python 3.7 or higher:
   - Windows: Download from https://python.org
   - macOS: brew install python3
   - Linux: sudo apt install python3 python3-pip

2. Install debugpy:
   pip install debugpy

3. Verify installation:
   python -m debugpy --version

For virtual environments:
   python -m venv myenv
   source myenv/bin/activate  # On Windows: myenv\\Scripts\\activate
   pip install debugpy`;
  }
  
  getMissingExecutableError(): string {
    return `Python not found. Please ensure Python 3.7+ is installed and available in PATH.
    
Windows users: Try 'py' command or install from https://python.org
macOS users: Try 'brew install python3'
Linux users: Try 'sudo apt install python3'

You can also specify the Python path explicitly in your debug configuration.`;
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
      DebugFeature.EXCEPTION_OPTIONS,
      DebugFeature.EXCEPTION_INFO_REQUEST
    ];
    
    return supportedFeatures.includes(feature);
  }
  
  getFeatureRequirements(feature: DebugFeature): FeatureRequirement[] {
    const requirements: FeatureRequirement[] = [];
    
    switch (feature) {
      case DebugFeature.CONDITIONAL_BREAKPOINTS:
        requirements.push({
          type: 'dependency',
          description: 'debugpy 1.0+',
          required: true
        });
        break;
        
      case DebugFeature.LOG_POINTS:
        requirements.push({
          type: 'version',
          description: 'debugpy 1.5+',
          required: true
        });
        break;
        
      case DebugFeature.EXCEPTION_INFO_REQUEST:
        requirements.push({
          type: 'version',
          description: 'Python 3.7+',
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
      supportsHitConditionalBreakpoints: true,
      supportsEvaluateForHovers: true,
      exceptionBreakpointFilters: [
        {
          filter: 'raised',
          label: 'Raised Exceptions',
          description: 'Break on all raised exceptions',
          default: false,
          supportsCondition: true
        },
        {
          filter: 'uncaught',
          label: 'Uncaught Exceptions',
          description: 'Break on uncaught exceptions',
          default: true,
          supportsCondition: true
        },
        {
          filter: 'userUnhandled',
          label: 'User Unhandled Exceptions',
          description: 'Break on exceptions not handled by user code',
          default: false,
          supportsCondition: true
        }
      ],
      supportsStepBack: false,
      supportsSetVariable: true,
      supportsRestartFrame: false,
      supportsGotoTargetsRequest: false,
      supportsStepInTargetsRequest: true,
      supportsCompletionsRequest: true,
      completionTriggerCharacters: ['.', '['],
      supportsModulesRequest: true,
      supportsRestartRequest: false,
      supportsExceptionOptions: true,
      supportsValueFormattingOptions: true,
      supportsExceptionInfoRequest: true,
      supportTerminateDebuggee: true,
      supportSuspendDebuggee: false,
      supportsDelayedStackTraceLoading: true,
      supportsLoadedSourcesRequest: true,
      supportsLogPoints: true,
      supportsTerminateThreadsRequest: false,
      supportsSetExpression: false,
      supportsTerminateRequest: true,
      supportsDataBreakpoints: false,
      supportsReadMemoryRequest: false,
      supportsWriteMemoryRequest: false,
      supportsDisassembleRequest: false,
      supportsCancelRequest: false,
      supportsBreakpointLocationsRequest: true,
      supportsClipboardContext: false,
      supportsSteppingGranularity: false,
      supportsInstructionBreakpoints: false,
      supportsExceptionFilterOptions: true,
      supportsSingleThreadExecutionRequests: false
    };
  }
  
  // ===== Python-specific helper methods =====
  
  /**
   * Check Python version
   */
  private async checkPythonVersion(pythonPath: string): Promise<string | null> {
    // Check cache — try resolved path first, then 'default' key
    const cached = this.pythonPathCache.get(pythonPath) || this.pythonPathCache.get('default');
    if (cached?.version) {
      return cached.version;
    }

    const version = await getPythonVersion(pythonPath);

    // Update cache — store explicitly under the pythonPath key to avoid key mismatch
    if (version) {
      this.pythonPathCache.set(pythonPath, { ...(cached ?? {}), version, path: pythonPath, timestamp: Date.now() });
    }

    return version;
  }

  /**
   * Check if debugpy is installed
   */
  private async checkDebugpyInstalled(pythonPath: string): Promise<boolean> {
    // Check cache — try resolved path first, then 'default' key
    const cached = this.pythonPathCache.get(pythonPath) || this.pythonPathCache.get('default');
    if (cached?.hasDebugpy !== undefined) {
      return cached.hasDebugpy;
    }
    
    return new Promise((resolve) => {
      const child = spawn(resolveCommand(pythonPath), ['-c', 'import debugpy; print(debugpy.__version__)'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });
      
      let output = '';
      child.stdout?.on('data', (data) => { output += data.toString(); });
      
      child.on('error', () => resolve(false));
      child.on('exit', (code) => {
        const hasDebugpy = code === 0 && output.trim().length > 0;

        // Update cache — store explicitly under the pythonPath key to avoid key mismatch
        this.pythonPathCache.set(pythonPath, { ...(cached ?? {}), hasDebugpy, path: pythonPath, timestamp: Date.now() });

        if (hasDebugpy) {
          this.dependencies.logger?.info(`[PythonDebugAdapter] debugpy version: ${sanitizeStderrTail(output)}`);
        }

        resolve(hasDebugpy);
      });
    });
  }
  
  /**
   * Detect if Python is in a virtual environment
   */
  private async detectVirtualEnv(pythonPath: string): Promise<boolean> {
    return new Promise((resolve) => {
      const child = spawn(resolveCommand(pythonPath), ['-c', 'import sys; print(hasattr(sys, "real_prefix") or (hasattr(sys, "base_prefix") and sys.base_prefix != sys.prefix))'], {
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true
      });
      
      let output = '';
      child.stdout?.on('data', (data) => { output += data.toString(); });
      
      child.on('error', () => resolve(false));
      child.on('exit', () => {
        resolve(output.trim().toLowerCase() === 'true');
      });
    });
  }
}
