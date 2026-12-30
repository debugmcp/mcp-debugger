/**
 * Dart / Flutter debug adapter (issue #790).
 *
 * The debugger is the SDK's own DAP server — `dart debug_adapter [--test]` for Dart programs and
 * package:test files, `flutter debug-adapter [--test]` for Flutter apps and their tests — reached
 * through the TCP-to-stdio bridge in `bridge/`, because the proxy connects to adapters over TCP
 * and those servers speak stdio only. Nothing is vendored: the SDKs are found on the machine
 * (`utils/sdk-locator.ts`) and invoked the way their own launchers do (`utils/flutter-invocation.ts`).
 *
 * Measured behaviour the transforms encode (docs/dart/spike-notes.md):
 * - `--pause_isolates_on_exit=false` as a user VM flag removes the adapter's transient exit stop;
 * - the Flutter adapter has no `deviceId`; the device travels as `toolArgs: ['-d', id]`;
 * - `--profile`/`--release` turn the debugger off, so `flutterMode` is passed through with a note;
 * - Dart attaches by VM-service URI or service-info file only; a PID cannot be translated;
 * - a `ws://host:port/ws` URI only works for a VM started with `--disable-service-auth-codes`;
 * - the test adapters refuse attach.
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DebugProtocol } from '@vscode/debugprotocol';
import {
  AdapterError,
  AdapterErrorCode,
  AdapterState,
  DebugFeature,
  DebugLanguage,
  resolveCommand
} from '@debugmcp/shared';
import type {
  AdapterCapabilities,
  AdapterCommand,
  AdapterConfig,
  AdapterDependencies,
  DependencyInfo,
  FeatureRequirement,
  GenericAttachConfig,
  GenericLaunchConfig,
  IDebugAdapter,
  LanguageSpecificAttachConfig,
  LanguageSpecificLaunchConfig,
  LaunchConfigDiagnostic,
  LaunchTransformContext,
  ValidationError,
  ValidationResult,
  ValidationWarning,
} from '@debugmcp/shared';
import { DART_ATTACH_FORMS_HINT } from './attach-hints.js';
import { detectRunner, isDartRunner, isTestRunner, toolchainProjectRoot, type DartRunner, type RunnerDetection } from './runner.js';
import { locateToolchain, realLocatorIo, type DartToolchain } from './utils/sdk-locator.js';
import { dapCommandFor, flutterWarmCacheFiles } from './utils/flutter-invocation.js';
import { resolveBridgePath } from './utils/bridge-path.js';
import { chooseWebHostname } from './utils/web-hostname.js';

/** Seams for tests: the machine-facing lookups and the process this adapter runs in. */
export interface DartAdapterHooks {
  platform?: NodeJS.Platform;
  nodeExe?: string;
  bridgePath?: string;
  locate?: (projectRoot?: string) => DartToolchain;
}

/** Launch keys the SDK adapters read, forwarded as-is. */
const FORWARDED_LAUNCH_KEYS = [
  'toolArgs', 'vmAdditionalArgs', 'vmServicePort', 'debugSdkLibraries', 'debugExternalPackageLibraries',
  'evaluateGettersInDebugViews', 'evaluateToStringInDebugViews', 'showGettersInDebugViews', 'additionalProjectPaths',
  'customTool', 'customToolReplacesArgs', 'sendLogsToClient', 'sendCustomProgressEvents', 'allowAnsiColorOutput', 'noDebug',
] as const;

const FLUTTER_ONLY_KEYS = ['deviceId', 'flutterMode'] as const;
const FLUTTER_MODES = new Set(['debug', 'profile', 'release']);

/** `flutter devices` ids of the host desktops, where `flutter attach` cannot discover an app (measured, issue #882). */
const DESKTOP_DEVICE_IDS = new Set(['windows', 'macos', 'linux']);
/** The web devices: dwds attaches by URI, there is no device log to discover an app from. */
const WEB_DEVICE_IDS = new Set(['chrome', 'edge', 'web-server']);
/**
 * An iOS simulator as `flutter devices` lists it: its CoreSimulator UDID (an 8-4-4-4-12 UUID).
 * Android emulators are `emulator-NNNN` and device serials carry no such shape (issue #1020).
 */
const IOS_SIMULATOR_UDID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class DartDebugAdapter extends EventEmitter implements IDebugAdapter {
  readonly language = DebugLanguage.DART;
  readonly name = 'Dart/Flutter Debug Adapter (SDK DAP)';

  readonly supportedLaunchKeys = ['program', 'args', 'cwd', 'env', 'stopOnEntry', 'runner', ...FLUTTER_ONLY_KEYS, ...FORWARDED_LAUNCH_KEYS] as const;
  readonly consumedLaunchKeys = ['runner', ...FLUTTER_ONLY_KEYS] as const;
  readonly supportedAttachKeys = [
    'vmServiceUri', 'vmServiceInfoFile', 'cwd', 'host', 'port', 'runner', 'deviceId', 'toolArgs',
    'debugSdkLibraries', 'debugExternalPackageLibraries', 'evaluateGettersInDebugViews', 'evaluateToStringInDebugViews',
    'showGettersInDebugViews', 'additionalProjectPaths', 'sendLogsToClient',
  ] as const;
  readonly consumedAttachKeys = ['host', 'port', 'runner', 'deviceId'] as const;

  /** The runner the last launch/attach transform chose; `buildAdapterCommand` spawns for it. */
  lastRunner?: RunnerDetection;

  private state: AdapterState = AdapterState.UNINITIALIZED;
  private currentThreadId: number | null = null;
  private connected = false;
  private lastToolchain?: DartToolchain;
  private lastCwd?: string;
  private diagnostics: LaunchConfigDiagnostic[] = [];
  private readonly toolchains = new Map<string, DartToolchain>();
  private readonly hooks: Required<Pick<DartAdapterHooks, 'platform' | 'nodeExe' | 'locate'>> & Pick<DartAdapterHooks, 'bridgePath'>;

  constructor(private readonly dependencies: AdapterDependencies, hooks: DartAdapterHooks = {}) {
    super();
    this.hooks = {
      platform: hooks.platform ?? process.platform,
      nodeExe: hooks.nodeExe ?? process.execPath,
      bridgePath: hooks.bridgePath,
      locate: hooks.locate ?? ((projectRoot) => this.locateWithRealIo(projectRoot)),
    };
  }

  // ===== Lifecycle =====

  async initialize(): Promise<void> {
    this.transitionTo(AdapterState.INITIALIZING);
    const validation = await this.validateEnvironment();
    if (!validation.valid) {
      this.transitionTo(AdapterState.ERROR);
      throw new AdapterError(validation.errors[0]?.message ?? 'Dart environment validation failed', AdapterErrorCode.ENVIRONMENT_INVALID);
    }
    this.transitionTo(AdapterState.READY);
    this.emit('initialized');
  }

  async dispose(): Promise<void> {
    this.currentThreadId = null;
    this.connected = false;
    this.lastToolchain = undefined;
    this.lastCwd = undefined;
    this.lastRunner = undefined;
    this.toolchains.clear();
    this.state = AdapterState.UNINITIALIZED;
    this.emit('disposed');
  }

  getState(): AdapterState { return this.state; }
  isReady(): boolean { return this.state === AdapterState.READY || this.state === AdapterState.CONNECTED || this.state === AdapterState.DEBUGGING; }
  getCurrentThreadId(): number | null { return this.currentThreadId; }

  private transitionTo(next: AdapterState): void {
    const prev = this.state;
    this.state = next;
    this.emit('stateChanged', prev, next);
  }

  // ===== Environment =====

  async validateEnvironment(_executablePath?: string): Promise<ValidationResult> {
    const errors: ValidationError[] = [];
    const warnings: ValidationWarning[] = [];
    const tc = this.toolchain();
    for (const w of tc.warnings) warnings.push({ code: 'DART_SDK_ENV', message: w });
    if (!tc.dartExe) {
      errors.push({
        code: 'DART_SDK_NOT_FOUND',
        message: 'No Dart SDK found. Install Dart (https://dart.dev/get-dart) or Flutter (https://docs.flutter.dev/get-started), put `dart`/`flutter` on PATH, or set DART_SDK / FLUTTER_ROOT.',
        recoverable: false,
      });
    }
    return { valid: errors.length === 0, errors, warnings };
  }

  getRequiredDependencies(): DependencyInfo[] {
    return [
      { name: 'Dart SDK', version: '3.0+', required: true, installCommand: 'https://dart.dev/get-dart (or set DART_SDK)' },
      { name: 'Flutter SDK', version: '3.0+', required: false, installCommand: 'https://docs.flutter.dev/get-started (or set FLUTTER_ROOT)' },
    ];
  }

  async resolveExecutablePath(preferredPath?: string): Promise<string> {
    if (preferredPath) return preferredPath;
    const dart = this.toolchain().dartExe;
    if (!dart) throw new AdapterError(this.getMissingExecutableError(), AdapterErrorCode.ENVIRONMENT_INVALID);
    return dart;
  }

  getDefaultExecutableName(): string { return 'dart'; }

  getExecutableSearchPaths(): string[] {
    const tc = this.toolchain();
    return [tc.dartSdkRoot, tc.flutterRoot].filter((p): p is string => !!p);
  }

  // ===== Adapter command =====

  buildAdapterCommand(config: AdapterConfig): AdapterCommand {
    const launch = config.launchConfig as Record<string, unknown>;
    const detection = this.lastRunner ?? detectRunner({ program: typeof launch.program === 'string' ? launch.program : undefined, cwd: typeof launch.cwd === 'string' ? launch.cwd : undefined, explicit: launch.runner });
    const tc = this.lastToolchain ?? this.toolchain(detection.projectRoot);
    const dap = dapCommandFor(detection.runner, {
      platform: this.hooks.platform,
      dartExe: tc.dartExe,
      flutterRoot: tc.flutterRoot,
      flutterToolArgs: this.dependencies.environment.get('FLUTTER_TOOL_ARGS'),
    });
    const bridge = this.hooks.bridgePath ?? resolveBridgePath(path.dirname(fileURLToPath(import.meta.url)), (p) => fs.existsSync(p));
    // The core passes the original config here, before the transform's cwd override.
    const cwd = this.lastRunner ? this.lastCwd : (typeof launch.cwd === 'string' ? launch.cwd : undefined);
    const args = [bridge, '--port', String(config.adapterPort), '--host', config.adapterHost, ...(cwd ? ['--cwd', cwd] : []), '--', resolveCommand(dap.command), ...dap.args];
    const inherited = this.dependencies.environment.getAll() as Record<string, string | undefined>;
    const env: Record<string, string> = { ...(inherited as Record<string, string>), ...dap.env };
    // The SDK adapter writes the VM's service-info file under the system temp dir and watches
    // for it. The container image bind-mounts /tmp from the host for its logs, and a host bind
    // mount under Docker Desktop delivers no inotify events (measured: the launch answered and
    // then nothing ever arrived). A container-local temp dir restores the handshake.
    if (this.hooks.platform !== 'win32' && inherited.MCP_CONTAINER === 'true' && !inherited.TMPDIR) {
      env.TMPDIR = '/var/tmp';
    }
    this.dependencies.logger?.info?.(`[DartDebugAdapter] ${detection.runner} via ${dap.command} ${dap.args.join(' ')} behind the stdio bridge on ${config.adapterHost}:${config.adapterPort}`);
    return { command: this.hooks.nodeExe, args, env };
  }

  getAdapterModuleName(): string { return 'dart debug_adapter'; }
  getAdapterInstallCommand(): string { return 'Install the Dart SDK (https://dart.dev/get-dart); the debug adapter ships with it'; }

  // ===== Launch =====

  async transformLaunchConfig(config: GenericLaunchConfig, context?: LaunchTransformContext): Promise<LanguageSpecificLaunchConfig> {
    this.diagnostics = [];
    const input = config as Record<string, unknown>;
    const detection = detectRunner({ program: config.program, cwd: config.cwd, explicit: input.runner });
    const tc = this.toolchain(toolchainProjectRoot(detection.projectRoot, config.cwd));
    // Fail here, with the SDK hint, rather than at spawn time.
    dapCommandFor(detection.runner, { platform: this.hooks.platform, dartExe: tc.dartExe, flutterRoot: tc.flutterRoot });
    // The Windows bypass runs Flutter's tool snapshot directly, so a cold cache (a fresh or
    // just-upgraded checkout) has to be caught here with the warm-up command, not as an opaque
    // adapter exit.
    if (isFlutter(detection.runner) && this.hooks.platform === 'win32' && tc.flutterRoot) {
      const missing = flutterWarmCacheFiles(tc.flutterRoot, 'win32').filter((f) => !this.dependencies.fileSystem.existsSync(f));
      if (missing.length > 0) {
        throw new AdapterError(
          `The Flutter tool cache at ${tc.flutterRoot} is not built (missing ${missing[0]}). Run \`flutter --version\` once so the tool snapshot exists, then launch again.`,
          AdapterErrorCode.ENVIRONMENT_INVALID,
        );
      }
    }
    this.lastRunner = detection;
    this.lastToolchain = tc;
    this.note('runner', `runner: ${detection.runner} (${detection.reason})`, 'launch');

    const { runner: _runner, deviceId, flutterMode, console: _console, ...rest } = input;
    const out: Record<string, unknown> = { ...rest, request: 'launch' };
    // The core fills in the program directory, but test runners resolve packages from cwd.
    const cwdProvided = context?.cwdProvided ?? Boolean(config.cwd);
    if (!cwdProvided && isTestRunner(detection.runner) && detection.projectRoot) {
      if (config.program && !path.isAbsolute(config.program)) {
        out.program = path.resolve(config.cwd ?? '', config.program);
      }
      out.cwd = detection.projectRoot;
    }
    this.lastCwd = typeof out.cwd === 'string' ? out.cwd : undefined;
    if (out.evaluateToStringInDebugViews === undefined) out.evaluateToStringInDebugViews = true;

    if (isFlutter(detection.runner)) {
      const toolArgs: string[] = [];
      if (typeof deviceId === 'string' && deviceId) toolArgs.push('-d', deviceId);
      else if (deviceId !== undefined) this.note('deviceId', 'ignored: expected a device id string (see `flutter devices`)');
      if (typeof flutterMode === 'string' && flutterMode !== 'debug') {
        if (FLUTTER_MODES.has(flutterMode)) {
          toolArgs.push(`--${flutterMode}`);
          this.note('flutterMode', `running in ${flutterMode} mode: the Flutter tool turns the debugger off, so breakpoints and variables are unavailable`);
        } else {
          this.note('flutterMode', 'ignored: expected debug, profile or release');
        }
      }
      const existing = Array.isArray(out.toolArgs) ? (out.toolArgs as unknown[]).map(String) : [];
      if (detection.runner === 'flutter') {
        const web = chooseWebHostname(existing, config.cwd);
        toolArgs.push(...web.args);
        if (web.note) this.note('webHostname', web.note, 'launch');
      }
      if (toolArgs.length || existing.length) out.toolArgs = [...toolArgs, ...existing];
      if (out.vmAdditionalArgs !== undefined) this.note('vmAdditionalArgs', 'forwarded, but the Flutter adapter does not read it; use toolArgs for `flutter run` options');
    } else {
      for (const key of FLUTTER_ONLY_KEYS) {
        if (input[key] !== undefined) this.note(key, `ignored: only Flutter runners use ${key} (this launch uses ${detection.runner})`);
      }
      const vmArgs = Array.isArray(out.vmAdditionalArgs) ? (out.vmAdditionalArgs as unknown[]).map(String) : [];
      if (!vmArgs.some((a) => /pause[_-]isolates[_-]on[_-]exit/.test(a))) vmArgs.push('--pause_isolates_on_exit=false');
      out.vmAdditionalArgs = vmArgs;
    }
    return out as LanguageSpecificLaunchConfig;
  }

  consumeLaunchConfigDiagnostics(): readonly LaunchConfigDiagnostic[] {
    const out = this.diagnostics;
    this.diagnostics = [];
    return out;
  }

  // ===== Attach =====

  supportsAttach(): boolean { return true; }
  supportsDetach(): boolean { return true; }

  async transformAttachConfig(config: GenericAttachConfig): Promise<LanguageSpecificAttachConfig> {
    this.diagnostics = [];
    const input = config as Record<string, unknown>;
    const {
      request: _request, __attachMode: _mode, identifierType: _idType, processId, processName, host, port, timeout: _timeout,
      sourcePaths: _sourcePaths, justMyCode: _jmc, stopOnEntry: _soe, runner, deviceId, ...rest
    } = input;

    if (processId !== undefined || processName !== undefined) {
      throw new AdapterError(`Dart attaches by VM-service URI, not by process id. ${DART_ATTACH_FORMS_HINT}.`, AdapterErrorCode.ENVIRONMENT_INVALID);
    }
    if (runner !== undefined && !isDartRunner(runner)) {
      throw new AdapterError(`Unknown Dart runner ${JSON.stringify(runner)}`, AdapterErrorCode.ENVIRONMENT_INVALID);
    }
    const cwd = typeof rest.cwd === 'string' ? rest.cwd : undefined;
    const detection = detectRunner({ cwd, explicit: runner });
    if (detection.runner.endsWith('-test')) {
      throw new AdapterError(`The ${detection.runner} runner does not support attach: the SDK test adapters only launch`, AdapterErrorCode.ENVIRONMENT_INVALID);
    }
    this.lastRunner = detection;
    this.lastCwd = cwd;
    this.lastToolchain = this.toolchain(toolchainProjectRoot(detection.projectRoot, cwd));

    // `request: 'attach'` stays: the proxy worker reads it off the transformed config to pick
    // the attach handshake and detach-on-close semantics; the SDK adapter ignores the key.
    const out: Record<string, unknown> = { ...rest, request: 'attach' };
    // Absent is absent: a null or empty URI / info-file key is dropped rather than forwarded, the
    // way the core's addressing gate reads it (issue #903) — a `vmServiceUri: null` must not slip
    // past the refusals below into the SDK adapter.
    for (const key of ['vmServiceUri', 'vmServiceInfoFile'] as const) {
      if (out[key] === null || out[key] === '') {
        delete out[key];
      }
    }
    if (out.vmServiceUri === undefined && out.vmServiceInfoFile === undefined && port !== undefined) {
      // A bare port means this host, as on every other adapter (issue #903).
      const vmHost = host || '127.0.0.1';
      out.vmServiceUri = `ws://${String(vmHost)}:${String(port)}/ws`;
      this.note('port', `attaching to ws://${String(vmHost)}:${String(port)}/ws — a host:port only works for a VM started with --disable-service-auth-codes; otherwise pass the full vmServiceUri with its token`);
    }
    const flutterRunner = isFlutter(detection.runner);
    let device: string | undefined;
    if (deviceId !== undefined) {
      if (typeof deviceId !== 'string' || deviceId === '') {
        this.note('deviceId', `expected a device id string (see \`flutter devices\`), got ${JSON.stringify(deviceId)}; ignored`);
      } else if (!flutterRunner) {
        this.note('deviceId', `ignored: only Flutter runners use deviceId (this attach uses ${detection.runner})`);
      } else {
        device = deviceId;
        const existing = Array.isArray(out.toolArgs) ? (out.toolArgs as unknown[]).map(String) : [];
        out.toolArgs = ['-d', device, ...existing];
      }
    }
    if (out.vmServiceUri === undefined && out.vmServiceInfoFile === undefined) {
      const noDiscovery = device
        ? DESKTOP_DEVICE_IDS.has(device) ? 'desktop' : WEB_DEVICE_IDS.has(device) ? 'web' : IOS_SIMULATOR_UDID.test(device) ? 'iOS simulator' : undefined
        : undefined;
      if (device && noDiscovery === undefined) {
        // A Flutter app on a device needs no URI: `flutter attach -d <id>` finds the app's VM
        // service on the device (Android: the logcat line) and forwards it itself. The host-side
        // URI `flutter run --machine` reports is its own DDS and never connects this way (issue #882).
        this.note('deviceId', `no vmServiceUri: flutter attach -d ${device} discovers the running app's VM service on the device and forwards it itself (measured on Android; a physical iOS device is unmeasured — if the attach waits for a connection that never comes, pass the app.debugPort URI; issues #882, #1020)`);
      } else if (device) {
        // Measured on the desktop and on an iOS simulator: the tool waits for a connection that
        // never comes and the attach fails at the thread-verification deadline (the simulator has
        // no logcat-style discovery; its app.debugPort URI is a plain loopback socket and works,
        // issue #1020); the web devices attach by URI only (dwds).
        throw new AdapterError(
          `flutter attach cannot discover an app on the ${device} ${noDiscovery} target: pass adapterConfig.vmServiceUri `
          + '(the app.debugPort event of `flutter run --machine`, or the dart.debuggerUris answer of this server).',
          AdapterErrorCode.ENVIRONMENT_INVALID,
        );
      } else if (deviceId !== undefined && !flutterRunner) {
        // The caller followed the device recipe but the runner came out as dart (no Flutter
        // project at cwd, no explicit runner): say that, not "named none of them".
        throw new AdapterError(
          `deviceId addresses a Flutter attach, but this attach uses the ${detection.runner} runner (no Flutter project at cwd): `
          + 'pass runner: "flutter" or a cwd inside the Flutter project, or adapterConfig.vmServiceUri for a Dart VM.',
          AdapterErrorCode.ENVIRONMENT_INVALID,
        );
      } else {
        // Nothing to attach to is refused here, by name (issue #903): sent on, the
        // SDK adapter would fail with its own words about a missing URI.
        throw new AdapterError(
          `Dart attach needs adapterConfig.vmServiceUri or adapterConfig.vmServiceInfoFile (or host and port, for a VM started with `
          + '--disable-service-auth-codes; or, for a Flutter app running on an Android device or emulator, adapterConfig.deviceId '
          + 'alone); the request named none of them.',
          AdapterErrorCode.ENVIRONMENT_INVALID,
        );
      }
    }
    return out;
  }

  // ===== DAP plumbing (the proxy does the actual communication) =====

  async sendDapRequest<T extends DebugProtocol.Response>(_command: string, _args?: unknown): Promise<T> {
    return {} as T;
  }

  handleDapEvent(event: DebugProtocol.Event): void {
    if (event.event === 'stopped' && typeof event.body?.threadId === 'number') this.currentThreadId = event.body.threadId;
    this.emit(event.event, event.body);
  }

  handleDapResponse(_response: DebugProtocol.Response): void { /* nothing adapter-specific */ }

  async connect(host: string, port: number): Promise<void> {
    this.dependencies.logger?.debug?.(`[DartDebugAdapter] connect ${host}:${port}`);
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

  isConnected(): boolean { return this.connected; }

  // ===== Errors =====

  getInstallationInstructions(): string {
    return `Dart/Flutter debugging uses the debug adapter that ships with the SDK:

1. Install the Dart SDK (https://dart.dev/get-dart) or the Flutter SDK (https://docs.flutter.dev/get-started/install),
   which bundles Dart.
2. Put \`dart\` (and \`flutter\`) on PATH, or set DART_SDK / FLUTTER_ROOT to the install directory.
3. For Flutter, run \`flutter doctor\` once so the tool cache is built.`;
  }

  getMissingExecutableError(): string {
    return 'Dart SDK not found. Install Dart or Flutter and put `dart` on PATH, or set DART_SDK / FLUTTER_ROOT.';
  }

  // ===== Features =====

  supportsFeature(feature: DebugFeature): boolean {
    return [
      DebugFeature.CONDITIONAL_BREAKPOINTS, DebugFeature.EXCEPTION_BREAKPOINTS, DebugFeature.LOG_POINTS,
      DebugFeature.EVALUATE_FOR_HOVERS, DebugFeature.TERMINATE_REQUEST, DebugFeature.DELAYED_STACK_TRACE_LOADING,
    ].includes(feature);
  }

  getFeatureRequirements(_feature: DebugFeature): FeatureRequirement[] { return []; }

  getCapabilities(): AdapterCapabilities {
    return {
      supportsConfigurationDoneRequest: true,
      supportsConditionalBreakpoints: true,
      supportsHitConditionalBreakpoints: false,
      supportsFunctionBreakpoints: false,
      supportsLogPoints: true,
      supportsEvaluateForHovers: true,
      supportsValueFormattingOptions: true,
      supportsDelayedStackTraceLoading: true,
      supportsRestartFrame: true,
      supportsRestartRequest: false,
      supportsTerminateRequest: true,
      supportsExceptionInfoRequest: false,
      supportsSetVariable: false,
      supportsCompletionsRequest: false,
      supportsClipboardContext: true,
      supportTerminateDebuggee: false,
      exceptionBreakpointFilters: [
        { filter: 'All', label: 'All Exceptions', default: false },
        { filter: 'Unhandled', label: 'Uncaught Exceptions', default: true },
      ],
    };
  }

  // ===== Internals =====

  private note(key: string, message: string, scope?: 'launch'): void {
    this.diagnostics.push(scope ? { key, message, scope } : { key, message });
  }

  /**
   * One discovery walk per project root per adapter instance: validate, resolve, search paths and
   * the launch transform all ask, and the walk is three `which` lookups plus a score of
   * `existsSync` probes. Forgotten on dispose.
   */
  private toolchain(projectRoot?: string): DartToolchain {
    const key = projectRoot ?? '';
    let tc = this.toolchains.get(key);
    if (!tc) {
      tc = this.hooks.locate(projectRoot);
      this.toolchains.set(key, tc);
    }
    return tc;
  }

  private locateWithRealIo(projectRoot?: string): DartToolchain {
    const env = this.dependencies.environment.getAll() as Record<string, string | undefined>;
    return locateToolchain(realLocatorIo({
      platform: this.hooks.platform,
      env,
      exists: (p) => this.dependencies.fileSystem.existsSync(p),
      projectRoot,
    }));
  }
}

function isFlutter(runner: DartRunner): boolean {
  return runner === 'flutter' || runner === 'flutter-test';
}
