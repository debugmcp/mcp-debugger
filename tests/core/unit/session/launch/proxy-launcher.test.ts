/**
 * The two pure-ish preparation steps of a proxy launch, tested on their own:
 * `prepareLaunchInputs` (everything computed before an adapter exists) and
 * `buildAdapterLaunchPlan` (the ProxyConfig assembled once the adapter has
 * transformed the configuration and the executable is resolved). What these
 * pin is the *shape* handed to the worker — which caller-supplied field wins
 * over which default — since a field silently dropped here is lost for the
 * whole launch (#235) and a wrong program/cwd starts the wrong thing.
 */
import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import path from 'path';
import { attachRequestFromArgs } from '../../../../../src/server/handlers/shared.js';
import { GoDebugAdapter } from '@debugmcp/adapter-go';
import { GoAdapterPolicy } from '../../../../../packages/shared/src/interfaces/adapter-policy-go.js';
import { JsDebugAdapterPolicy } from '../../../../../packages/shared/src/interfaces/adapter-policy-js.js';
import { JavascriptDebugAdapter } from '@debugmcp/adapter-javascript';
import {
  ProxyLauncher,
  type LaunchInputs,
  type ProxyLaunchRequest
} from '../../../../../src/session/launch/proxy-launcher.js';
import type { ProxyLaunchContext } from '../../../../../src/session/operations-context.js';
import type { CustomLaunchRequestArguments } from '../../../../../src/session/session-manager-core.js';
import type { ManagedSession } from '../../../../../src/session/session-store.js';
import { MockProxyManagerFactory } from '../../../../../src/factories/proxy-manager-factory.js';
import { LogMessageCheckers } from '../../../../../src/session/log-message-checkers.js';
import type { IProxyManager } from '../../../../../src/proxy/proxy-manager.js';
import {
  DebugLanguage,
  PythonAdapterPolicy,
  SessionLifecycleState,
  SessionState,
  type AdapterPolicy,
  type AttachFootprint,
  type Breakpoint,
  type ExceptionBreakMode,
  type FunctionBreakpoint,
  type IDebugAdapter,
  type LanguageSpecificLaunchConfig,
  type LogpointPolicy
} from '@debugmcp/shared';
import { FakeDebugAdapter } from '../../../../test-utils/fakes/fake-debug-adapter.js';
import { MockProxyManager } from '../../../../test-utils/mocks/mock-proxy-manager.js';
import {
  createMockFileSystem,
  createMockLogger,
  createMockEnvironment
} from '../../../../test-utils/helpers/test-dependencies.js';
import { createMockAdapterRegistry } from '../../../../test-utils/mocks/mock-adapter-registry.js';

const LOG_DIR_BASE = path.join('/tmp', 'logs');
const SCRIPT = path.join('/work', 'app', 'script.py');
const FAKE_EXE = path.join('/usr', 'bin', 'fake');

/**
 * The attach shape (`request`/`host`/`port`) and compiled-language `program`
 * are not in `CustomLaunchRequestArguments`; production passes them through
 * the same cast.
 */
function launchArgs(args: Record<string, unknown>): Partial<CustomLaunchRequestArguments> {
  return args as unknown as Partial<CustomLaunchRequestArguments>;
}

function makeSession(overrides: Partial<ManagedSession> = {}): ManagedSession {
  return {
    id: 'sess-1',
    name: 'Session 1',
    language: DebugLanguage.PYTHON,
    state: SessionState.CREATED,
    sessionLifecycle: SessionLifecycleState.CREATED,
    createdAt: new Date(),
    updatedAt: new Date(),
    breakpoints: new Map<string, Breakpoint>(),
    functionBreakpoints: new Map<string, FunctionBreakpoint>(),
    run: {},
    ...overrides
  } as unknown as ManagedSession;
}

interface Harness {
  launcher: ProxyLauncher;
  ctx: ProxyLaunchContext;
  policy: { getInitializationBehavior: Mock<AdapterPolicy['getInitializationBehavior']> };
}

/** What a full `start()` needs beyond the preparation steps: the adapter the registry hands out and the ProxyManager the factory builds. */
interface HarnessOptions {
  adapter?: IDebugAdapter;
  proxyManager?: IProxyManager;
}

function makeHarness(options: HarnessOptions = {}): Harness {
  const logger = createMockLogger();
  const fileSystem = createMockFileSystem();
  vi.mocked(fileSystem.ensureDir).mockResolvedValue(undefined);
  const policy = { getInitializationBehavior: vi.fn<AdapterPolicy['getInitializationBehavior']>(() => ({})) };
  const { adapter, proxyManager } = options;
  const adapterRegistry = adapter
    ? createMockAdapterRegistry({ createAdapter: async () => adapter })
    : createMockAdapterRegistry();
  const proxyManagerFactory = new MockProxyManagerFactory();
  if (proxyManager) {
    proxyManagerFactory.createFn = () => proxyManager;
  }
  const ctx: ProxyLaunchContext = {
    logger,
    fileSystem,
    adapterRegistry,
    proxyManagerFactory,
    logDirBase: LOG_DIR_BASE,
    defaultDapLaunchArgs: { stopOnEntry: false, justMyCode: true },
    updateSession: vi.fn(),
    selectPolicy: () => policy as unknown as AdapterPolicy,
    findFreePort: vi.fn(async () => 5678),
    setupProxyEventHandlers: vi.fn(),
    redactionEnabled: vi.fn(() => true),
    // No policy here asks a checker: a spawn would be a defect (issue #1334).
    logMessageCheckers: new LogMessageCheckers({
      logger,
      watch: () => () => undefined,
      runEnded: () => false,
      spawn: () => {
        throw new Error('no logpoint checker may start in these tests');
      }
    })
  };
  return { launcher: new ProxyLauncher(ctx), ctx, policy };
}

/** What an adapter hands over after an attach transform that left something in its target (issue #1261). */
function fakeFootprint(): AttachFootprint {
  return { field: 'inspector', atAttach: 'signalled', atEnd: vi.fn(async () => 'listening') };
}

describe('ProxyLauncher.prepareLaunchInputs', () => {
  let h: Harness;

  beforeEach(() => {
    h = makeHarness();
  });

  it('leaves ignored processId extras alone in direct port attaches (#1656)', async () => {
    const { PythonAdapterFactory } = await import('@debugmcp/adapter-python');
    vi.mocked(h.ctx.adapterRegistry.getFactoryMetadata).mockResolvedValue(new PythonAdapterFactory().getMetadata());
    const inputs = await h.launcher.prepareLaunchInputs(makeSession({ language: DebugLanguage.PYTHON }), {
      scriptPath: SCRIPT, dapLaunchArgs: launchArgs({ request: 'attach', port: 5678 }),
      adapterLaunchConfig: { processId: 'abc' }
    });
    expect(inputs.genericLaunchConfig.processId).toBe('abc');
  });

  it.each([
    { pid: '042' },
    { pid: 42, processId: '' },
    { pid: '042', processId: 42 }
  ])('resolves a start_debugging attach before transformation (#1656) %j', async adapterLaunchConfig => {
    const { CppAdapterFactory } = await import('@debugmcp/adapter-cpp');
    vi.mocked(h.ctx.adapterRegistry.getFactoryMetadata).mockResolvedValue(new CppAdapterFactory().getMetadata());
    const inputs = await h.launcher.prepareLaunchInputs(makeSession({ language: DebugLanguage.CPP }), {
      scriptPath: SCRIPT, dapLaunchArgs: launchArgs({ request: 'attach' }), adapterLaunchConfig
    });
    expect(inputs.genericLaunchConfig.processId).toBe(42);
  });

  it('lays out a launch: run log dir, adapter port, program/args/cwd, breakpoint snapshots, adapter config', async () => {
    const session = makeSession({
      breakpoints: new Map<string, Breakpoint>([
        [
          'bp-1',
          {
            id: 'bp-1',
            file: SCRIPT,
            line: 12,
            condition: 'x > 0',
            logMessage: 'x={x}',
            suspendPolicy: 'thread',
            verified: true
          }
        ]
      ]),
      functionBreakpoints: new Map<string, FunctionBreakpoint>([
        ['fbp-1', { id: 'fbp-1', functionName: 'main', condition: 'ready', verified: false }]
      ])
    });
    const request: ProxyLaunchRequest = {
      scriptPath: SCRIPT,
      scriptArgs: ['--flag'],
      dapLaunchArgs: { stopOnEntry: true }
    };

    const inputs = await h.launcher.prepareLaunchInputs(session, request);

    // One run directory per launch, created here. `start()` is what persists
    // it on the session; a dry run reuses this step and writes nothing (#812).
    expect(inputs.sessionLogDir.startsWith(path.join(LOG_DIR_BASE, 'sess-1', 'run-'))).toBe(true);
    expect(h.ctx.fileSystem.ensureDir).toHaveBeenCalledWith(inputs.sessionLogDir);
    expect(h.ctx.updateSession).not.toHaveBeenCalled();
    expect(inputs.adapterPort).toBe(5678);

    // Caller args layered over the defaults; the launch fields derived from the script.
    expect(inputs.effectiveLaunchArgs).toEqual({ stopOnEntry: true, justMyCode: true });
    expect(inputs.isAttachMode).toBe(false);
    expect(inputs.genericLaunchConfig).toEqual({
      stopOnEntry: true,
      justMyCode: true,
      program: SCRIPT,
      args: ['--flag'],
      cwd: path.dirname(SCRIPT)
    });
    expect(inputs.adapterExtraKeys).toEqual([]);

    // Every per-breakpoint field survives the snapshot (#235), ids included (#439).
    expect(inputs.initialBreakpoints).toEqual([
      {
        id: 'bp-1',
        file: SCRIPT,
        line: 12,
        condition: 'x > 0',
        logMessage: 'x={x}',
        suspendPolicy: 'thread'
      }
    ]);
    expect(inputs.initialFunctionBreakpoints).toEqual([{ name: 'main', condition: 'ready' }]);

    // The adapter is created from this; the executable is resolved later.
    expect(inputs.adapterConfig).toEqual({
      sessionId: 'sess-1',
      executablePath: '',
      adapterHost: '127.0.0.1',
      adapterPort: 5678,
      logDir: inputs.sessionLogDir,
      scriptPath: SCRIPT,
      scriptArgs: ['--flag'],
      launchConfig: inputs.genericLaunchConfig,
      attachMode: false
    });
  });

  // Issue #1036: a Go package directory as scriptPath. The default cwd was the
  // script's parent — right for a file, the parent directory for a directory,
  // where `go build` then runs under the parent's own go.mod and fails.
  it('defaults cwd to the script path itself when it is a directory (issue #1036)', async () => {
    vi.mocked(h.ctx.fileSystem.stat).mockResolvedValue(
      { isDirectory: () => true, isFile: () => false } as unknown as Awaited<ReturnType<typeof h.ctx.fileSystem.stat>>
    );
    const session = makeSession();

    const inputs = await h.launcher.prepareLaunchInputs(session, { scriptPath: SCRIPT });

    expect(h.ctx.fileSystem.stat).toHaveBeenCalledWith(SCRIPT);
    expect(inputs.genericLaunchConfig.cwd).toBe(SCRIPT);
    // A caller cwd still wins.
    const explicit = await h.launcher.prepareLaunchInputs(session, {
      scriptPath: SCRIPT,
      dapLaunchArgs: launchArgs({ cwd: '/elsewhere' })
    });
    expect(explicit.genericLaunchConfig.cwd).toBe('/elsewhere');
  });

  it('keeps the parent directory as cwd when the script path cannot be read (an attach placeholder, a missing file)', async () => {
    vi.mocked(h.ctx.fileSystem.stat).mockRejectedValue(new Error('ENOENT'));
    const inputs = await h.launcher.prepareLaunchInputs(makeSession(), { scriptPath: SCRIPT });
    expect(inputs.genericLaunchConfig.cwd).toBe(path.dirname(SCRIPT));
  });

  it('lets a caller-supplied program and cwd win over the script path (compiled languages)', async () => {
    const request: ProxyLaunchRequest = {
      scriptPath: SCRIPT,
      dapLaunchArgs: launchArgs({ program: path.join('/bin', 'app'), cwd: '/elsewhere' })
    };

    const inputs = await h.launcher.prepareLaunchInputs(makeSession(), request);

    expect(inputs.genericLaunchConfig.program).toBe(path.join('/bin', 'app'));
    expect(inputs.genericLaunchConfig.cwd).toBe('/elsewhere');
    expect(inputs.genericLaunchConfig.args).toBeUndefined();
  });

  // Issue #985 (M0): a `module`/`code` launch does not run scriptPath, so the
  // script's directory is the wrong cwd default (`python -m modpkg` from inside
  // `modpkg/` fails with "No module named modpkg"). The adapter's transform
  // derives the right one; `program` is still filled, because the stand-in
  // path is how the transform learns which file the launch is about.
  it("leaves cwd unset when the launch config names a target under the policy's launchTargetKeys (issue #985)", async () => {
    (h.policy as unknown as { launchTargetKeys: string[] }).launchTargetKeys = ['program', 'module', 'code'];

    const viaDapArgs = await h.launcher.prepareLaunchInputs(makeSession(), {
      scriptPath: SCRIPT,
      dapLaunchArgs: launchArgs({ module: 'modpkg' })
    });
    expect(viaDapArgs.genericLaunchConfig.program).toBe(SCRIPT);
    expect(viaDapArgs.genericLaunchConfig).not.toHaveProperty('cwd');

    const viaAdapterConfig = await h.launcher.prepareLaunchInputs(makeSession(), {
      scriptPath: SCRIPT,
      adapterLaunchConfig: { code: 'print(1)' }
    });
    expect(viaAdapterConfig.genericLaunchConfig).not.toHaveProperty('cwd');

    // A test-runner preset expands into a target of its own, with the cwd the
    // runner wants (pytest's rootdir), whatever target keys the policy declares.
    const viaPreset = await h.launcher.prepareLaunchInputs(makeSession(), {
      scriptPath: SCRIPT,
      adapterLaunchConfig: { testRunner: 'pytest', testTarget: 'test_x' }
    });
    expect(viaPreset.genericLaunchConfig.program).toBe(SCRIPT);
    expect(viaPreset.genericLaunchConfig).not.toHaveProperty('cwd');
  });

  it('keeps a caller cwd beside a module target, and derives one for a policy that declares no target keys', async () => {
    (h.policy as unknown as { launchTargetKeys: string[] }).launchTargetKeys = ['program', 'module', 'code'];
    const explicit = await h.launcher.prepareLaunchInputs(makeSession(), {
      scriptPath: SCRIPT,
      dapLaunchArgs: launchArgs({ module: 'modpkg', cwd: '/proj' })
    });
    expect(explicit.genericLaunchConfig.cwd).toBe('/proj');

    const plain = makeHarness();
    const derived = await plain.launcher.prepareLaunchInputs(makeSession(), {
      scriptPath: SCRIPT,
      dapLaunchArgs: launchArgs({ module: 'something' })
    });
    expect(derived.genericLaunchConfig.cwd).toBe(path.dirname(SCRIPT));
  });

  it('sets no program, args or cwd for an attach-shaped request', async () => {
    const request: ProxyLaunchRequest = {
      scriptPath: 'attach://remote',
      dapLaunchArgs: launchArgs({ request: 'attach', __attachMode: true, host: '127.0.0.1', port: 5005 })
    };

    const inputs = await h.launcher.prepareLaunchInputs(makeSession(), request);

    expect(inputs.isAttachMode).toBe(true);
    expect(inputs.genericLaunchConfig).not.toHaveProperty('program');
    expect(inputs.genericLaunchConfig).not.toHaveProperty('args');
    expect(inputs.genericLaunchConfig).not.toHaveProperty('cwd');
    expect(inputs.genericLaunchConfig).toMatchObject({ request: 'attach', host: '127.0.0.1', port: 5005 });
    expect(inputs.adapterConfig.attachMode).toBe(true);
  });

  it('merges adapter extras over the generic config and strips the reserved request/__attachMode keys with a warning', async () => {
    const request: ProxyLaunchRequest = {
      scriptPath: SCRIPT,
      adapterLaunchConfig: { request: 'attach', __attachMode: true, django: true, env: { A: '1' } }
    };

    const inputs = await h.launcher.prepareLaunchInputs(makeSession(), request);

    // The extras reach the adapter; the mode selectors never do (#336).
    expect(inputs.genericLaunchConfig).toMatchObject({ django: true, env: { A: '1' }, program: SCRIPT });
    expect(inputs.genericLaunchConfig.request).toBeUndefined();
    expect(inputs.genericLaunchConfig.__attachMode).toBeUndefined();
    expect(inputs.isAttachMode).toBe(false);
    // Recorded for the attach transform diff (#450).
    expect(inputs.adapterExtraKeys).toEqual(['django', 'env']);
    expect(h.ctx.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Ignoring reserved adapter-config key(s) for session sess-1: request, __attachMode')
    );
  });

  it('fails with the log-directory reason when the run directory cannot be created', async () => {
    vi.mocked(h.ctx.fileSystem.ensureDir).mockRejectedValueOnce(new Error('disk full'));

    await expect(
      h.launcher.prepareLaunchInputs(makeSession(), { scriptPath: SCRIPT })
    ).rejects.toThrow('Failed to create session log directory: disk full');
    expect(h.ctx.updateSession).not.toHaveBeenCalled();
    expect(h.ctx.findFreePort).not.toHaveBeenCalled();
  });
});

describe('ProxyLauncher.buildAdapterLaunchPlan', () => {
  let h: Harness;
  let session: ManagedSession;
  let adapter: FakeDebugAdapter;

  beforeEach(() => {
    h = makeHarness();
    session = makeSession();
    adapter = new FakeDebugAdapter();
  });

  async function inputsFor(request: ProxyLaunchRequest): Promise<LaunchInputs> {
    return h.launcher.prepareLaunchInputs(session, request);
  }

  it('assembles the ProxyConfig from the transformed launch config, filtering non-string args', async () => {
    Object.assign(h.ctx.logger, { level: 'debug' });
    const breakOnExceptions: ExceptionBreakMode = 'uncaught';
    const request: ProxyLaunchRequest = {
      scriptPath: SCRIPT,
      scriptArgs: ['--flag'],
      dapLaunchArgs: { stopOnEntry: true },
      breakOnExceptions
    };
    const inputs = await inputsFor(request);
    // prepareAdapterLaunch writes the resolved executable here before the
    // plan is built; the adapter command is built from that config.
    inputs.adapterConfig.executablePath = FAKE_EXE;
    const transformed: LanguageSpecificLaunchConfig = {
      program: path.join('/bin', 'app'),
      // A transform is adapter code; the plan filters non-strings defensively.
      args: ['a', 2, 'b'] as unknown as string[],
      stopOnEntry: false,
      justMyCode: false,
      extra: 'kept'
    };

    const plan = h.launcher.buildAdapterLaunchPlan(session, adapter, inputs, request, transformed, FAKE_EXE);

    // The caller said stopOnEntry, so the policy default is not consulted and
    // the transform's value stands.
    expect(h.policy.getInitializationBehavior).not.toHaveBeenCalled();
    expect(plan.launchConfig).toEqual(transformed);
    expect(adapter.buildAdapterCommand).toHaveBeenCalledWith(inputs.adapterConfig);
    expect(plan.proxyConfig).toEqual({
      sessionId: 'sess-1',
      language: DebugLanguage.PYTHON,
      executablePath: FAKE_EXE,
      adapterHost: '127.0.0.1',
      adapterPort: 5678,
      logDir: inputs.sessionLogDir,
      scriptPath: path.join('/bin', 'app'),
      scriptArgs: ['a', 'b'],
      stopOnEntry: false,
      justMyCode: false,
      initialBreakpoints: [],
      initialFunctionBreakpoints: [],
      debuggerOff: false,
      logLevel: 'debug',
      breakOnExceptions: 'uncaught',
      launchConfig: transformed,
      adapterCommand: {
        command: FAKE_EXE,
        args: ['fake-adapter.js', '--port', '5678'],
        env: {}
      },
      attachMode: false
    });
  });

  it('falls back to the script path, the caller args and the effective launch args when the transform supplies none', async () => {
    const request: ProxyLaunchRequest = {
      scriptPath: SCRIPT,
      scriptArgs: ['--flag'],
      dapLaunchArgs: { stopOnEntry: true, justMyCode: false }
    };
    const inputs = await inputsFor(request);

    const plan = h.launcher.buildAdapterLaunchPlan(session, adapter, inputs, request, {}, 'python');

    expect(plan.proxyConfig).toMatchObject({
      scriptPath: SCRIPT,
      scriptArgs: ['--flag'],
      stopOnEntry: true,
      justMyCode: false
    });
    expect(plan.proxyConfig.logLevel).toBeUndefined();
  });

  it('leaves scriptArgs undefined when neither the transform nor the caller supplied any', async () => {
    const request: ProxyLaunchRequest = { scriptPath: SCRIPT };
    const inputs = await inputsFor(request);

    const plan = h.launcher.buildAdapterLaunchPlan(session, adapter, inputs, request, { args: [] }, 'python');

    expect(plan.proxyConfig.scriptArgs).toBeUndefined();
  });

  it.each([
    ['launch', undefined, false],
    ['attach', undefined, true],
    ['attach', false, false]
  ] as const)('Go %s with stopOnEntry %s reaches the proxy as %s', async (operation, input, expected) => {
    const go = new GoDebugAdapter({ logger: createMockLogger() } as never);
    vi.spyOn(go, 'initialize').mockResolvedValue(undefined);
    vi.spyOn(go, 'resolveExecutablePath').mockResolvedValue(FAKE_EXE);
    const harness = makeHarness({ adapter: go });
    harness.policy.getInitializationBehavior.mockReturnValue(GoAdapterPolicy.getInitializationBehavior());
    const target = makeSession({ language: DebugLanguage.GO });
    const request = {
      scriptPath: operation === 'launch' ? SCRIPT : 'attach://pid',
      dapLaunchArgs: launchArgs(operation === 'launch' ? {} : {
        request: 'attach', ...attachRequestFromArgs({ processId: 123, stopOnEntry: input })
      })
    };
    const inputs = await harness.launcher.prepareLaunchInputs(target, request);
    const result = await harness.launcher.prepareAdapter(target, inputs, request);
    if (!result.ok) throw result.error;
    await result.lease.release();
    expect(result.plan.launchConfig).toMatchObject({ request: operation, stopOnEntry: expected });
    expect(result.plan.proxyConfig.stopOnEntry).toBe(expected);
    if (operation === 'attach') expect(result.record.attachTransformNotices).toEqual([expect.stringContaining('get_output')]);
  });

  it('a real Go attach names the keys it pins (mode, type) as ignored and forwards its own options (issue #1537)', async () => {
    const go = new GoDebugAdapter({ logger: createMockLogger() } as never);
    vi.spyOn(go, 'initialize').mockResolvedValue(undefined);
    vi.spyOn(go, 'resolveExecutablePath').mockResolvedValue(FAKE_EXE);
    const harness = makeHarness({ adapter: go });
    harness.policy.getInitializationBehavior.mockReturnValue(GoAdapterPolicy.getInitializationBehavior());
    const target = makeSession({ language: DebugLanguage.GO });
    const request: ProxyLaunchRequest = {
      scriptPath: 'attach://pid',
      dapLaunchArgs: launchArgs({ request: 'attach', __attachMode: true, ...attachRequestFromArgs({ processId: 123 }) }),
      adapterLaunchConfig: { processId: '123', mode: 'remote', type: 'x', stopOnEntry: false, backend: 'native' }
    };
    const inputs = await harness.launcher.prepareLaunchInputs(target, request);
    const result = await harness.launcher.prepareAdapter(target, inputs, request);
    if (!result.ok) throw result.error;
    try {
      expect(result.plan.launchConfig).toMatchObject({ mode: 'local', type: 'go', processId: 123, stopOnEntry: false, backend: 'native' });
      expect(result.record.attachKeyDiff).toEqual({ dropped: ['mode', 'type'], forwardedUnknown: [] });
    } finally {
      await result.lease.release();
    }
  });

  // No policy decides stopOnEntry (the former `defaultStopOnEntry` member):
  // the session core's default (false) is merged before the transform, and
  // the transform defaults a value the caller left out. These rows pin what
  // main sent while Go and JavaScript still declared `defaultStopOnEntry:
  // false`, through the real adapters and the real policies.
  it.each([
    ['go', undefined, false],
    ['go', true, true],
    ['go', false, false],
    ['javascript', undefined, false],
    ['javascript', true, true],
    ['javascript', false, false],
    // A non-boolean (a client that sends string-typed nested arguments) was
    // never "provided" to the policy override, which sent false.
    ['go', 'true', false],
    ['javascript', 'true', false]
  ] as const)('a %s launch with stopOnEntry %j reaches the proxy as %s, as before', async (language, input, expected) => {
    const fileSystem = createMockFileSystem();
    vi.mocked(fileSystem.existsSync).mockReturnValue(true);
    const adapter = language === 'go'
      ? new GoDebugAdapter({ logger: createMockLogger() } as never)
      : new JavascriptDebugAdapter({ fileSystem, logger: createMockLogger(), environment: createMockEnvironment() });
    if (adapter instanceof GoDebugAdapter) {
      vi.spyOn(adapter, 'initialize').mockResolvedValue(undefined);
      vi.spyOn(adapter, 'resolveExecutablePath').mockResolvedValue(FAKE_EXE);
    }
    const harness = makeHarness({ adapter });
    harness.policy.getInitializationBehavior.mockReturnValue(
      (language === 'go' ? GoAdapterPolicy : JsDebugAdapterPolicy).getInitializationBehavior()
    );
    const target = makeSession({ language: language === 'go' ? DebugLanguage.GO : DebugLanguage.JAVASCRIPT });
    const request: ProxyLaunchRequest = {
      scriptPath: language === 'go' ? path.join('/work', 'app', 'main.go') : path.join('/work', 'app', 'main.js'),
      // What the start_debugging handler sends: the key spelled, its value the caller's.
      dapLaunchArgs: launchArgs({ stopOnEntry: input })
    };
    const inputs = await harness.launcher.prepareLaunchInputs(target, request);
    const result = await harness.launcher.prepareAdapter(target, inputs, request);
    if (!result.ok) throw result.error;
    try {
      expect(result.plan.launchConfig.stopOnEntry).toBe(expected);
      expect(result.plan.proxyConfig.stopOnEntry).toBe(expected);
    } finally {
      await result.lease.release();
    }
  });

  it('refuses, for every way into an attach, an adapterConfig address that disagrees with the top-level one (issue #1537)', async () => {
    const harness = makeHarness();
    const target = makeSession({ language: DebugLanguage.CPP });
    const request: ProxyLaunchRequest = {
      scriptPath: 'attach://pid',
      dapLaunchArgs: launchArgs({ request: 'attach', __attachMode: true, processId: 1234 }),
      adapterLaunchConfig: { processId: 9999 }
    };
    await expect(harness.launcher.prepareLaunchInputs(target, request)).rejects.toThrow(/processId 1234 and adapterConfig\.processId 9999/);
    // A launch's adapterLaunchConfig is not an address.
    const launch: ProxyLaunchRequest = { scriptPath: SCRIPT, dapLaunchArgs: launchArgs({ port: 1 }), adapterLaunchConfig: { port: 2 } };
    await expect(harness.launcher.prepareLaunchInputs(target, launch)).resolves.toBeDefined();
  });

  it('a JavaScript attach with no stopOnEntry leaves the key the caller left out (every attach reader reads absent as no entry stop)', async () => {
    const adapter = new JavascriptDebugAdapter({ fileSystem: createMockFileSystem(), logger: createMockLogger(), environment: createMockEnvironment() });
    const harness = makeHarness({ adapter });
    harness.policy.getInitializationBehavior.mockReturnValue(JsDebugAdapterPolicy.getInitializationBehavior());
    const target = makeSession({ language: DebugLanguage.JAVASCRIPT });
    const request: ProxyLaunchRequest = {
      scriptPath: 'attach://remote',
      dapLaunchArgs: launchArgs({ request: 'attach', __attachMode: true, ...attachRequestFromArgs({ port: 9229 }) })
    };
    const inputs = await harness.launcher.prepareLaunchInputs(target, request);
    const result = await harness.launcher.prepareAdapter(target, inputs, request);
    if (!result.ok) throw result.error;
    try {
      expect(result.plan.launchConfig.request).toBe('attach');
      expect(result.plan.launchConfig.stopOnEntry).toBeUndefined();
      expect(result.plan.proxyConfig.stopOnEntry).toBeUndefined();
    } finally {
      await result.lease.release();
    }
  });

  it('builds no adapter command for a direct-connect attach', async () => {
    adapter.withAttachSupport({ directConnect: true });
    const request: ProxyLaunchRequest = {
      scriptPath: 'attach://remote',
      dapLaunchArgs: launchArgs({ request: 'attach', __attachMode: true, port: 12345 })
    };
    const inputs = await inputsFor(request);

    const plan = h.launcher.buildAdapterLaunchPlan(session, adapter, inputs, request, { port: 12345 }, 'ruby');

    expect(adapter.buildAdapterCommand).not.toHaveBeenCalled();
    expect(plan.proxyConfig.adapterCommand).toBeUndefined();
    expect(plan.proxyConfig.attachMode).toBe(true);
    expect(plan.proxyConfig.executablePath).toBe('ruby');
  });
});

describe('ProxyLauncher.prepareAdapter', () => {
  const VERDICT = { compatible: false, toolchain: 'msvc', behavior: 'error', message: 'MSVC PDB detected' };

  it('passes cwd provenance outside the config and preserves the default for an adapter with no opinion', async () => {
    const adapter = new FakeDebugAdapter({ resolveExecutablePath: async () => FAKE_EXE });
    const h = makeHarness({ adapter });
    const session = makeSession();
    const suppliedCwd = path.resolve('/custom');
    const configuredCwd = path.resolve('/configured');
    const cases: { request: ProxyLaunchRequest; cwdProvided: boolean; cwd: string; configured?: string }[] = [
      { request: { scriptPath: SCRIPT }, cwdProvided: false, cwd: path.dirname(SCRIPT) },
      { request: { scriptPath: SCRIPT, dapLaunchArgs: launchArgs({ cwd: '' }) }, cwdProvided: false, cwd: path.dirname(SCRIPT) },
      { request: { scriptPath: SCRIPT, dapLaunchArgs: launchArgs({ cwd: null }) }, cwdProvided: false, cwd: path.dirname(SCRIPT) },
      { request: { scriptPath: SCRIPT, dapLaunchArgs: launchArgs({ cwd: suppliedCwd }) }, cwdProvided: true, cwd: suppliedCwd },
      { request: { scriptPath: SCRIPT, adapterLaunchConfig: { cwd: suppliedCwd } }, cwdProvided: true, cwd: suppliedCwd },
      { request: { scriptPath: SCRIPT }, cwdProvided: true, cwd: configuredCwd, configured: configuredCwd }
    ];
    for (const { request, cwdProvided, cwd, configured } of cases) {
      Object.assign(h.ctx.defaultDapLaunchArgs, launchArgs({ cwd: configured }));
      const inputs = await h.launcher.prepareLaunchInputs(session, request);
      const outcome = await h.launcher.prepareAdapter(session, inputs, request);
      expect(adapter.transformLaunchConfig).toHaveBeenLastCalledWith(inputs.genericLaunchConfig, { cwdProvided });
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) throw outcome.error;
      try {
        expect(outcome.plan.launchConfig.cwd).toBe(cwd);
        expect(outcome.plan.launchConfig).toEqual(inputs.genericLaunchConfig);
        expect(outcome.plan.launchConfig).not.toHaveProperty('cwdProvided');
        expect(inputs.adapterConfig.launchConfig).not.toHaveProperty('cwdProvided');
      } finally {
        await outcome.lease.release();
      }
    }
  });

  it.each([
    ['omitted', 'dapLaunchArgs', undefined],
    ['empty', 'dapLaunchArgs', ''],
    ['null', 'dapLaunchArgs', null],
    ['number', 'dapLaunchArgs', 42],
    ['empty', 'adapterLaunchConfig', ''],
    ['null', 'adapterLaunchConfig', null],
    ['number', 'adapterLaunchConfig', 42]
  ] as const)('the real JavaScript transform produces one runner notice for %s %s.cwd', async (_name, source, cwd) => {
    const fileSystem = createMockFileSystem();
    vi.mocked(fileSystem.existsSync).mockReturnValue(true);
    const adapter = new JavascriptDebugAdapter({ fileSystem, logger: createMockLogger(), environment: createMockEnvironment() });
    const h = makeHarness({ adapter });
    const root = path.resolve('/project');
    const program = path.join(root, 'node_modules', 'pkg', 'run.js');
    const request: ProxyLaunchRequest = {
      scriptPath: path.join(root, 'root.js'),
      [source]: { program, ...(cwd === undefined ? {} : { cwd }) }
    };
    const session = makeSession({ language: DebugLanguage.JAVASCRIPT });
    const inputs = await h.launcher.prepareLaunchInputs(session, request);
    const outcome = await h.launcher.prepareAdapter(session, inputs, request);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) throw outcome.error;
    try {
      expect(outcome.plan.launchConfig.cwd).toBe(root);
      const notices = outcome.record.launchConfigNotices.filter(n => n.includes('Working directory defaulted'));
      expect(notices).toHaveLength(1);
      const keyNotices = outcome.record.launchConfigNotices.filter(n => !n.includes('Working directory defaulted'));
      expect(keyNotices).toEqual(source === 'adapterLaunchConfig' && (cwd === null || typeof cwd === 'number')
        ? [`${source}.cwd: expected a string; using the default`]
        : []);
      expect(notices[0]).toContain(`Working directory defaulted to ${root},`);
      expect(notices[0]).toContain('adapterLaunchConfig.cwd');
      expect(notices[0]).toContain('dapLaunchArgs.cwd');
    } finally {
      await outcome.lease.release();
    }
  });

  it.each(['node_modules/pkg/run.js', '../node_modules/pkg/run.js'])('records the original target of a relative JavaScript runner: %s', async program => {
    const fileSystem = createMockFileSystem();
    vi.mocked(fileSystem.existsSync).mockReturnValue(true);
    const adapter = new JavascriptDebugAdapter({ fileSystem, logger: createMockLogger(), environment: createMockEnvironment() });
    const h = makeHarness({ adapter });
    const scriptDir = path.resolve('/project/scripts');
    const session = makeSession({ language: DebugLanguage.JAVASCRIPT });
    const request: ProxyLaunchRequest = { scriptPath: path.join(scriptDir, 'root.js'), dapLaunchArgs: launchArgs({ program }) };
    const inputs = await h.launcher.prepareLaunchInputs(session, request);
    const outcome = await h.launcher.prepareAdapter(session, inputs, request);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) throw outcome.error;
    try {
      const absoluteProgram = path.resolve(scriptDir, program);
      expect(outcome.plan.launchConfig.program).toBe(absoluteProgram);
      expect(outcome.record.transformedLaunch?.program).toBe(absoluteProgram);
      expect(outcome.record.transformedLaunch?.launchConfig.program).toBe(absoluteProgram);
      expect(path.isAbsolute(outcome.plan.launchConfig.cwd as string)).toBe(true);
    } finally {
      await outcome.lease.release();
    }
  });

  it('prepares the adapter side without writing to the session, and hands back the lease still held (#812)', async () => {
    const adapter = Object.assign(new FakeDebugAdapter({ resolveExecutablePath: async () => FAKE_EXE }), {
      supportedLaunchKeys: ['program']
    });
    const h = makeHarness({ adapter });
    const session = makeSession({
      run: {
        launchConfigNotices: ['note from the last real launch'],
        transformedLaunch: { program: path.join('/old', 'app'), launchConfig: {} }
      }
    });
    const request: ProxyLaunchRequest = { scriptPath: SCRIPT, adapterLaunchConfig: { typo: 1 } };
    const inputs = await h.launcher.prepareLaunchInputs(session, request);

    const outcome = await h.launcher.prepareAdapter(session, inputs, request);

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) throw outcome.error;
    expect(outcome.record.launchConfigNotices).toEqual(['adapterLaunchConfig.typo: forwarded to the adapter but unrecognized']);
    expect(outcome.record.transformedLaunch?.program).toBe(SCRIPT);
    expect(outcome.plan.proxyConfig).toMatchObject({ executablePath: FAKE_EXE });
    expect(outcome.lease.getState()).toBe('held');
    // The session is exactly as it was: the record is the caller's to commit, or to answer with.
    expect(h.ctx.updateSession).not.toHaveBeenCalled();
    expect(h.ctx.setupProxyEventHandlers).not.toHaveBeenCalled();
    expect(session.run.launchConfigNotices).toEqual(['note from the last real launch']);
    expect(session.run.transformedLaunch?.program).toBe(path.join('/old', 'app'));
    expect(session.proxyManager).toBeUndefined();
    expect(adapter.dispose).not.toHaveBeenCalled();

    await outcome.lease.release();
    expect(adapter.dispose).toHaveBeenCalledTimes(1);
  });

  it('answers a thrown transform with the same error object and the notices it still drained, the lease released', async () => {
    const boom = new Error('Cannot read envFile (EACCES)');
    const adapter = Object.assign(new FakeDebugAdapter({ resolveExecutablePath: async () => FAKE_EXE }), {
      supportedLaunchKeys: ['program', 'outFiles'],
      consumeLaunchConfigDiagnostics: vi.fn(() => [{ key: 'outFiles', message: 'expected an array of strings; using the default' }])
    });
    adapter.transformLaunchConfig.mockRejectedValueOnce(boom);
    const h = makeHarness({ adapter });
    const session = makeSession();
    const request: ProxyLaunchRequest = { scriptPath: SCRIPT, adapterLaunchConfig: { outFiles: 'bad' } };
    const inputs = await h.launcher.prepareLaunchInputs(session, request);

    const outcome = await h.launcher.prepareAdapter(session, inputs, request);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error('expected the preparation to fail');
    expect(outcome.error).toBe(boom);
    expect(outcome.record.launchConfigNotices).toEqual(['adapterLaunchConfig.outFiles: expected an array of strings; using the default']);
    expect(outcome.record.transformedLaunch).toBeUndefined();
    expect(adapter.dispose).toHaveBeenCalledTimes(1);
    expect(h.ctx.updateSession).not.toHaveBeenCalled();
    expect(session.run.launchConfigNotices).toBeUndefined();
  });

  it('turns an incompatible toolchain verdict into the MSVC sentinel before resolving the executable, writing nothing', async () => {
    const adapter = new FakeDebugAdapter({ resolveExecutablePath: async () => FAKE_EXE }).withExtras({
      consumeLastToolchainValidation: vi.fn(() => VERDICT)
    });
    const h = makeHarness({ adapter });
    const session = makeSession();
    const request: ProxyLaunchRequest = { scriptPath: SCRIPT };
    const inputs = await h.launcher.prepareLaunchInputs(session, request);

    const outcome = await h.launcher.prepareAdapter(session, inputs, request);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error('expected the preparation to fail');
    expect((outcome.error as Error).message).toBe('MSVC_TOOLCHAIN_DETECTED');
    expect((outcome.error as { toolchainValidation?: unknown }).toolchainValidation).toEqual(VERDICT);
    expect(outcome.record.toolchainValidation).toEqual(VERDICT);
    expect(adapter.resolveExecutablePath).not.toHaveBeenCalled();
    expect(adapter.dispose).toHaveBeenCalledTimes(1);
    expect(h.ctx.updateSession).not.toHaveBeenCalled();
  });

  it('answers a registry that cannot create the adapter as a failed preparation too', async () => {
    const h = makeHarness();
    vi.mocked(h.ctx.adapterRegistry.create).mockRejectedValueOnce(new Error('Maximum adapter instances (10) reached'));
    const session = makeSession();
    const request: ProxyLaunchRequest = { scriptPath: SCRIPT };
    const inputs = await h.launcher.prepareLaunchInputs(session, request);

    const outcome = await h.launcher.prepareAdapter(session, inputs, request);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error('expected the preparation to fail');
    expect((outcome.error as Error).message).toContain('Maximum adapter instances');
    expect(outcome.record).toEqual({ launchConfigNotices: [] });
  });
});

describe('ProxyLauncher.start', () => {
  it('persists the run directory before the adapter is acquired, so a failed preparation points at this run\'s logs (#812)', async () => {
    const h = makeHarness();
    let logDirWrittenBeforeCreate = false;
    vi.mocked(h.ctx.adapterRegistry.create).mockImplementationOnce(async () => {
      logDirWrittenBeforeCreate = vi.mocked(h.ctx.updateSession).mock.calls
        .some(([, patch]) => Object.prototype.hasOwnProperty.call(patch, 'logDir'));
      throw new Error('no adapter for you');
    });

    await expect(h.launcher.start(makeSession(), { scriptPath: SCRIPT })).rejects.toThrow('no adapter for you');
    expect(logDirWrittenBeforeCreate).toBe(true);
  });

  it('releases the lease when committing the record throws, as when the session was closed during a long compile', async () => {
    const adapter = new FakeDebugAdapter({ resolveExecutablePath: async () => FAKE_EXE });
    const proxyManager = new MockProxyManager();
    const h = makeHarness({ adapter, proxyManager });
    // start() touches the session's row through the store twice: at its top,
    // where the run's toolchain verdict is cleared, and at the commit, which
    // throws once the session is gone.
    let touches = 0;
    vi.mocked(h.ctx.updateSession).mockImplementation((_id, patch) => {
      if (Object.keys(patch).length === 0 && ++touches === 2) {
        throw new Error('Session not found: sess-1');
      }
    });

    await expect(h.launcher.start(makeSession(), { scriptPath: SCRIPT })).rejects.toThrow('Session not found');

    // The registry slot comes back (#557): nothing was transferred, so the lease disposes.
    expect(adapter.dispose).toHaveBeenCalledTimes(1);
    expect(proxyManager.startCalls).toHaveLength(0);
  });

  it('commits the launch notices before the proxy handlers are installed, which seed them into the output buffer', async () => {
    const adapter = Object.assign(new FakeDebugAdapter({ resolveExecutablePath: async () => FAKE_EXE }), {
      supportedLaunchKeys: ['program']
    });
    const h = makeHarness({ adapter, proxyManager: new MockProxyManager() });
    const session = makeSession();
    let noticesAtHandlerSetup: string[] | undefined;
    vi.mocked(h.ctx.setupProxyEventHandlers).mockImplementation((s) => {
      noticesAtHandlerSetup = [...(s.run.launchConfigNotices ?? [])];
    });

    await h.launcher.start(session, { scriptPath: SCRIPT, adapterLaunchConfig: { typo: 1 } });

    expect(noticesAtHandlerSetup).toEqual(['adapterLaunchConfig.typo: forwarded to the adapter but unrecognized']);
    expect(h.ctx.updateSession).toHaveBeenCalledWith('sess-1', { logDir: expect.stringContaining('run-') });
  });

  it.each([
    [undefined, true], [false, true], [true, false]
  ])('uses DAP stopOnEntry=%s with adapter override=%s consistently', async (dapStop, adapterStop) => {
    const adapter = new FakeDebugAdapter({ resolveExecutablePath: async () => FAKE_EXE });
    const proxyManager = new MockProxyManager();
    const h = makeHarness({ adapter, proxyManager });
    const config = await h.launcher.start(makeSession(), {
      scriptPath: SCRIPT, dapLaunchArgs: { stopOnEntry: dapStop }, adapterLaunchConfig: { stopOnEntry: adapterStop }
    });
    expect(config.stopOnEntry).toBe(adapterStop);
    expect(proxyManager.startCalls[0].stopOnEntry).toBe(adapterStop);
    expect(h.ctx.setupProxyEventHandlers).toHaveBeenCalledWith(expect.anything(), proxyManager,
      expect.objectContaining({ stopOnEntry: adapterStop }));
  });

  it('retains caller provenance and diagnostics across a failed transform, then clears them on attach', async () => {
    const adapter = Object.assign(new FakeDebugAdapter({ resolveExecutablePath: async () => FAKE_EXE }), {
      supportedLaunchKeys: ['program', 'outFiles'],
      consumeLaunchConfigDiagnostics: vi.fn(() => [{ key: 'outFiles', message: 'expected an array of strings; using the default' }])
    });
    adapter.transformLaunchConfig.mockRejectedValueOnce(new Error('Cannot read envFile (EACCES)'));
    const proxyManager = new MockProxyManager();
    const h = makeHarness({ adapter, proxyManager });
    const session = makeSession();
    await expect(h.launcher.start(session, { scriptPath: SCRIPT,
      dapLaunchArgs: launchArgs({ outFiles: 'from-dap' }), adapterLaunchConfig: { outFiles: 'from-adapter' }
    })).rejects.toThrow('Cannot read envFile');
    expect(session.run.launchConfigNotices).toEqual(['adapterLaunchConfig.outFiles: expected an array of strings; using the default']);
    adapter.withAttachSupport();
    await h.launcher.start(session, { scriptPath: 'attach://pid', dapLaunchArgs: launchArgs({ request: 'attach' }) });
    expect(session.run.launchConfigNotices).toEqual([]);
  });

  it('records the adapter attach-transform notes on the session, redacted and logged, and leaves launchConfigNotices empty (issue #908)', async () => {
    const token = `ghp_${'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'}`;
    const adapter = new FakeDebugAdapter({ resolveExecutablePath: async () => FAKE_EXE });
    adapter.withAttachSupport();
    Object.assign(adapter, {
      consumeLaunchConfigDiagnostics: vi.fn(() => [
        { key: 'port', message: 'attaching to ws://127.0.0.1:8181/ws — needs --disable-service-auth-codes' },
        { key: 'env', message: `${token} ignored` },
        { key: 'sources', scope: 'launch' as const, message: 'attach without "sources": the C view only' }
      ])
    });
    const h = makeHarness({ adapter, proxyManager: new MockProxyManager() });
    const session = makeSession();

    await h.launcher.start(session, { scriptPath: 'attach://pid', dapLaunchArgs: launchArgs({ request: 'attach' }) });

    expect(session.run.attachTransformNotices).toHaveLength(3);
    expect(session.run.attachTransformNotices?.[0]).toBe('port: attaching to ws://127.0.0.1:8181/ws — needs --disable-service-auth-codes');
    expect(session.run.attachTransformNotices?.[1]).toMatch(/^env: /);
    expect(session.run.attachTransformNotices?.[1]).not.toContain(token);
    expect(session.run.attachTransformNotices?.[2]).toBe('attach without "sources": the C view only');
    expect(session.run.launchConfigNotices).toEqual([]);
    expect(h.ctx.logger.warn).toHaveBeenCalledWith(expect.stringContaining('attach: port: attaching to ws://127.0.0.1:8181/ws'));
  });

  it('keeps a throwing attach transform notes stored and logged, and the next start resets them (issue #908)', async () => {
    const adapter = new FakeDebugAdapter({ resolveExecutablePath: async () => FAKE_EXE });
    adapter.withAttachSupport();
    adapter.transformAttachConfig!.mockRejectedValueOnce(new Error('Dart attach needs adapterConfig.vmServiceUri'));
    Object.assign(adapter, {
      consumeLaunchConfigDiagnostics: vi.fn()
        .mockReturnValueOnce([{ key: 'deviceId', message: 'ignored: only Flutter runners use deviceId (this attach uses dart)' }])
        .mockReturnValue([])
    });
    const h = makeHarness({ adapter, proxyManager: new MockProxyManager() });
    const session = makeSession();

    await expect(h.launcher.start(session, { scriptPath: 'attach://pid', dapLaunchArgs: launchArgs({ request: 'attach' }) }))
      .rejects.toThrow('Dart attach needs');
    expect(session.run.attachTransformNotices).toEqual(['deviceId: ignored: only Flutter runners use deviceId (this attach uses dart)']);
    expect(h.ctx.logger.warn).toHaveBeenCalledWith(expect.stringContaining('attach: deviceId: ignored'));

    await h.launcher.start(session, { scriptPath: 'attach://pid', dapLaunchArgs: launchArgs({ request: 'attach' }) });
    expect(session.run.attachTransformNotices).toBeUndefined();
  });

  it('reports caller-only drops and forwarded typos from either bag with the winning provenance', async () => {
    const adapter = Object.assign(new FakeDebugAdapter({ resolveExecutablePath: async () => FAKE_EXE }), {
      supportedLaunchKeys: ['program', 'outFiles', 'sourceMapPathOverrides', 'envFile'],
      consumedLaunchKeys: ['envFile']
    });
    adapter.transformLaunchConfig.mockImplementation(async config => {
      const { dropped: _dropped, envFile: _envFile, ...rest } = config as Record<string, unknown>;
      return rest;
    });
    const session = makeSession();
    const h = makeHarness({ adapter, proxyManager: new MockProxyManager() });
    await h.launcher.start(session, { scriptPath: SCRIPT,
      dapLaunchArgs: launchArgs({ dropped: 'secret', sourceMapPathOverides: {} }),
      adapterLaunchConfig: { envFile: 'app.env', request: 'attach' }
    });
    expect(session.run.launchConfigNotices).toEqual([
      'dapLaunchArgs.dropped: ignored by the launch transform',
      'dapLaunchArgs.sourceMapPathOverides: forwarded to the adapter but unrecognized (did you mean sourceMapPathOverrides?)',
      'adapterLaunchConfig.request: ignored; reserved for the launch/attach operation'
    ]);
  });

  it('redacts caller keys in launch notices unless redaction is disabled', async () => {
    const token = `ghp_${'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'}`;
    const adapter = Object.assign(new FakeDebugAdapter({ resolveExecutablePath: async () => FAKE_EXE }), {
      supportedLaunchKeys: ['program']
    });
    const h = makeHarness({ adapter, proxyManager: new MockProxyManager() });
    const session = makeSession();
    await h.launcher.start(session, { scriptPath: SCRIPT, dapLaunchArgs: launchArgs({}), adapterLaunchConfig: { [token]: true } });
    expect(session.run.launchConfigNotices).toEqual([
      'adapterLaunchConfig.<redacted:github-pat>: forwarded to the adapter but unrecognized'
    ]);
    expect(JSON.stringify(vi.mocked(h.ctx.logger.warn).mock.calls)).not.toContain(token);

    vi.mocked(h.ctx.redactionEnabled).mockReturnValue(false);
    await h.launcher.start(session, { scriptPath: SCRIPT, dapLaunchArgs: launchArgs({}), adapterLaunchConfig: { [token]: true } });
    expect(session.run.launchConfigNotices).toEqual([`adapterLaunchConfig.${token}: forwarded to the adapter but unrecognized`]);
  });

  describe('what an attach left in its target (issue #1261)', () => {
    function adapterWith(footprint: AttachFootprint | undefined): FakeDebugAdapter & { consumeAttachFootprint: Mock } {
      const adapter = new FakeDebugAdapter({ resolveExecutablePath: async () => FAKE_EXE });
      adapter.withAttachSupport();
      return Object.assign(adapter, { consumeAttachFootprint: vi.fn(() => footprint) });
    }
    const attachRequest = { scriptPath: 'attach://pid', dapLaunchArgs: launchArgs({ request: 'attach', __attachMode: true }) };

    it('drains it from the adapter right after the transform and keeps it on the run, observing nothing', async () => {
      const footprint = fakeFootprint();
      const adapter = adapterWith(footprint);
      const h = makeHarness({ adapter, proxyManager: new MockProxyManager() });
      const session = makeSession();

      await h.launcher.start(session, attachRequest);

      expect(adapter.consumeAttachFootprint).toHaveBeenCalledTimes(1);
      expect(session.run.attachFootprint).toBe(footprint);
      expect(footprint.atEnd).not.toHaveBeenCalled();
    });

    it('keeps it on the run when a step after the transform fails, so the failed attach still says it', async () => {
      const footprint = fakeFootprint();
      const adapter = adapterWith(footprint);
      vi.mocked(adapter.resolveExecutablePath).mockRejectedValueOnce(new Error('js-debug is missing from this install'));
      const h = makeHarness({ adapter, proxyManager: new MockProxyManager() });
      const session = makeSession();

      await expect(h.launcher.start(session, attachRequest)).rejects.toThrow('js-debug is missing from this install');

      expect(session.run.attachFootprint).toBe(footprint);
    });

    it('writes it to the run before the store write that throws once a close removed the session mid-prepare', async () => {
      const footprint = fakeFootprint();
      const h = makeHarness({ adapter: adapterWith(footprint), proxyManager: new MockProxyManager() });
      let touches = 0;
      vi.mocked(h.ctx.updateSession).mockImplementation((_id, patch) => {
        if (Object.keys(patch).length === 0 && ++touches === 2) {
          throw new Error('Session not found: sess-1');
        }
      });
      const session = makeSession();

      await expect(h.launcher.start(session, attachRequest)).rejects.toThrow('Session not found');

      expect(session.run.attachFootprint).toBe(footprint);
    });

    it('an earlier run\'s is not this run\'s: a launch, or an attach that left nothing, clears it', async () => {
      const launch = makeSession({ run: { attachFootprint: fakeFootprint() } } as Partial<ManagedSession>);
      const launchAdapter = Object.assign(new FakeDebugAdapter({ resolveExecutablePath: async () => FAKE_EXE }), {
        consumeAttachFootprint: vi.fn(() => fakeFootprint())
      });
      await makeHarness({ adapter: launchAdapter, proxyManager: new MockProxyManager() }).launcher.start(launch, { scriptPath: SCRIPT });
      expect(launchAdapter.consumeAttachFootprint).not.toHaveBeenCalled();
      expect(launch.run.attachFootprint).toBeUndefined();

      const attach = makeSession({ run: { attachFootprint: fakeFootprint() } } as Partial<ManagedSession>);
      await makeHarness({ adapter: adapterWith(undefined), proxyManager: new MockProxyManager() }).launcher.start(attach, attachRequest);
      expect(attach.run.attachFootprint).toBeUndefined();
    });

    it('a start that fails before the adapter is reached leaves no earlier footprint behind', async () => {
      const session = makeSession({ run: { attachFootprint: fakeFootprint() } } as Partial<ManagedSession>);
      const h = makeHarness({ adapter: adapterWith(fakeFootprint()), proxyManager: new MockProxyManager() });
      vi.mocked(h.ctx.updateSession).mockImplementationOnce(() => { throw new Error('Session not found: sess-1'); });

      await expect(h.launcher.start(session, attachRequest)).rejects.toThrow('Session not found');

      expect(session.run.attachFootprint).toBeUndefined();
    });
  });

  it('awaits an async transformAttachConfig and forwards its result as the attach config', async () => {
    const adapter = new FakeDebugAdapter({ resolveExecutablePath: async () => FAKE_EXE }).withAttachSupport({
      transform: async (config) => ({ ...config, regenerated: true })
    });
    const proxyManager = new MockProxyManager();
    const h = makeHarness({ adapter, proxyManager });

    const attachConfig = await h.launcher.start(makeSession(), {
      scriptPath: 'attach://pid',
      dapLaunchArgs: launchArgs({ request: 'attach', __attachMode: true, pid: 4242 })
    });

    expect(attachConfig).toMatchObject({ request: 'attach', pid: 4242, regenerated: true });
    expect(proxyManager.startCalls[0]).toMatchObject({ attachMode: true });
  });

  it('fails the attach with the transform\'s own message when an async transformAttachConfig rejects', async () => {
    const adapter = new FakeDebugAdapter({ resolveExecutablePath: async () => FAKE_EXE }).withAttachSupport({
      transform: async () => {
        throw new Error('manifest regeneration exploded');
      }
    });
    const proxyManager = new MockProxyManager();
    const h = makeHarness({ adapter, proxyManager });

    await expect(
      h.launcher.start(makeSession(), {
        scriptPath: 'attach://pid',
        dapLaunchArgs: launchArgs({ request: 'attach', __attachMode: true, pid: 4242 })
      })
    ).rejects.toThrow('manifest regeneration exploded');
    expect(proxyManager.startCalls).toHaveLength(0);
    expect(h.ctx.logger.warn).toHaveBeenCalledWith(expect.stringContaining('transformAttachConfig failed'));
  });

  it('records the transformed launch on the session: the program the engine runs, not the script asked for (issue #950)', async () => {
    const BIN = path.join('/work', 'app', 'bin', 'app');
    const adapter = new FakeDebugAdapter({ resolveExecutablePath: async () => FAKE_EXE });
    adapter.transformLaunchConfig.mockImplementation(async config => ({ ...config, program: BIN, mode: 'exec' }));
    const h = makeHarness({ adapter, proxyManager: new MockProxyManager() });
    const session = makeSession();

    await h.launcher.start(session, { scriptPath: SCRIPT });

    expect(session.run.transformedLaunch).toEqual({
      program: BIN,
      launchConfig: expect.objectContaining({ program: BIN, mode: 'exec' })
    });
  });

  it('resolves a relative transformed program against the launch cwd, and records the config without env or envFile (issue #950)', async () => {
    const adapter = new FakeDebugAdapter({ resolveExecutablePath: async () => FAKE_EXE });
    adapter.transformLaunchConfig.mockImplementation(async config => ({
      ...config,
      program: path.join('bin', 'Debug', 'app.dll'),
      env: { SECRET_TOKEN: 'ghp_x' },
      envFile: path.join('/work', 'app', '.env')
    }));
    const h = makeHarness({ adapter, proxyManager: new MockProxyManager() });
    const session = makeSession();

    await h.launcher.start(session, { scriptPath: SCRIPT });

    // The session layer defaulted cwd to the script's directory; the engine resolves the program against it, and so does the record.
    expect(session.run.transformedLaunch?.program).toBe(path.resolve(path.dirname(SCRIPT), 'bin', 'Debug', 'app.dll'));
    expect(session.run.transformedLaunch?.launchConfig).toMatchObject({ cwd: path.dirname(SCRIPT) });
    expect(session.run.transformedLaunch?.launchConfig).not.toHaveProperty('env');
    expect(session.run.transformedLaunch?.launchConfig).not.toHaveProperty('envFile');
    expect(JSON.stringify(session.run.transformedLaunch)).not.toContain('ghp_x');
  });

  it('clears the recorded launch when the transform fails, and on an attach (issue #950)', async () => {
    const adapter = new FakeDebugAdapter({ resolveExecutablePath: async () => FAKE_EXE });
    const h = makeHarness({ adapter, proxyManager: new MockProxyManager() });
    const session = makeSession();
    await h.launcher.start(session, { scriptPath: SCRIPT });
    expect(session.run.transformedLaunch?.program).toBe(SCRIPT);

    adapter.transformLaunchConfig.mockRejectedValueOnce(new Error('compile failed'));
    await expect(h.launcher.start(session, { scriptPath: SCRIPT })).rejects.toThrow('compile failed');
    expect(session.run.transformedLaunch).toBeUndefined();

    await h.launcher.start(session, { scriptPath: SCRIPT });
    expect(session.run.transformedLaunch?.program).toBe(SCRIPT);
    adapter.withAttachSupport();
    await h.launcher.start(session, { scriptPath: 'attach://pid', dapLaunchArgs: launchArgs({ request: 'attach' }) });
    expect(session.run.transformedLaunch).toBeUndefined();
  });

  it('builds the adapter command from the resolved executable and hands the plan to the ProxyManager', async () => {
    const adapter = new FakeDebugAdapter({ resolveExecutablePath: async () => FAKE_EXE });
    const proxyManager = new MockProxyManager();
    const h = makeHarness({ adapter, proxyManager });
    const session = makeSession();

    const launchConfig = await h.launcher.start(session, { scriptPath: SCRIPT, scriptArgs: ['--flag'] });

    // The resolved path is written into the adapter config BEFORE the command
    // is built from it — the step a direct buildAdapterLaunchPlan call skips.
    expect(adapter.buildAdapterCommand).toHaveBeenCalledWith(
      expect.objectContaining({ executablePath: FAKE_EXE })
    );
    expect(proxyManager.startCalls).toHaveLength(1);
    expect(proxyManager.startCalls[0]).toMatchObject({
      sessionId: 'sess-1',
      executablePath: FAKE_EXE,
      scriptPath: SCRIPT,
      scriptArgs: ['--flag'],
      adapterCommand: { command: FAKE_EXE, args: ['fake-adapter.js', '--port', '5678'] },
      attachMode: false
    });
    // Handle assigned and handlers wired before start(), as the core relies on.
    expect(session.proxyManager).toBe(proxyManager);
    expect(h.ctx.setupProxyEventHandlers).toHaveBeenCalledWith(
      session,
      proxyManager,
      expect.objectContaining({ justMyCode: true })
    );
    expect(launchConfig).toMatchObject({ program: SCRIPT, args: ['--flag'], cwd: path.dirname(SCRIPT) });
    // Ownership moved to the ProxyManager: the lease's release is a no-op.
    expect(adapter.dispose).not.toHaveBeenCalled();
  });
});

describe("ProxyLauncher.start: the run's logpoint check (issue #1334)", () => {
  const REWRITE = { status: 'rewritten' as const, wire: "{f'{x!r}'}", groups: ['x!r'], percentDoubled: false, note: 'rewritten' };

  function logpoint(id: string, line: number, extra: Partial<Breakpoint> = {}): Breakpoint {
    return { id, file: SCRIPT, line, logMessage: '{x!r}', verified: false, ...extra };
  }

  /** The harness with a policy that spawns its adapter and checks logpoints the way `check` says. */
  function checkingHarness(check: NonNullable<LogpointPolicy['validate']>) {
    const adapter = new FakeDebugAdapter({ resolveExecutablePath: async () => FAKE_EXE }).withAttachSupport();
    const proxyManager = new MockProxyManager();
    const h = makeHarness({ adapter, proxyManager });
    const policy = {
      getInitializationBehavior: () => ({}),
      getAdapterSpawnConfig: (payload: { adapterCommand?: { command: string; args: string[] } }) => ({
        mode: 'spawn', command: payload.adapterCommand?.command ?? FAKE_EXE, args: [], host: '127.0.0.1', port: 5678, logDir: LOG_DIR_BASE
      }),
      logpoints: { ...PythonAdapterPolicy.logpoints, validate: vi.fn(check) }
    };
    h.ctx.selectPolicy = () => policy as unknown as AdapterPolicy;
    return { h, proxyManager, policy };
  }

  it("clears the previous run's wire first, checks once the interpreter is resolved, and hands the worker the set the check left", async () => {
    const stale = logpoint('bp-1', 4, { wireLogMessage: 'STALE', logMessageVerdict: { ...REWRITE, wire: 'STALE' } });
    const plain = { id: 'bp-2', file: SCRIPT, line: 5, verified: false } as Breakpoint;
    const session = makeSession({ breakpoints: new Map([[stale.id, stale], [plain.id, plain]]) });
    const seen: Array<{ wireAtCall: string | undefined; launchConfig: unknown }> = [];
    const { h, proxyManager, policy } = checkingHarness(async (_message, _condition, checker) => {
      seen.push({ wireAtCall: stale.wireLogMessage, launchConfig: checker?.launchConfig });
      return REWRITE;
    });

    await h.launcher.start(session, { scriptPath: SCRIPT });

    expect(policy.logpoints.validate).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([{ wireAtCall: undefined, launchConfig: expect.objectContaining({ program: SCRIPT }) }]);
    // The worker's set carries the wire in logMessage; the store keeps the caller's text.
    expect(proxyManager.startCalls[0].initialBreakpoints).toEqual([
      expect.objectContaining({ id: 'bp-1', line: 4, logMessage: "{f'{x!r}'}" }),
      expect.objectContaining({ id: 'bp-2', line: 5, logMessage: undefined })
    ]);
    expect(stale.logMessage).toBe('{x!r}');
    expect(stale.wireLogMessage).toBe("{f'{x!r}'}");
    expect(h.ctx.logMessageCheckers.currentGeneration(session.id)).toBeDefined();
  });

  it('puts a breakpoint stored while the check ran into the worker set: the set is read after the check', async () => {
    const first = logpoint('bp-1', 4);
    const session = makeSession({ breakpoints: new Map([[first.id, first]]) });
    const { h, proxyManager } = checkingHarness(async () => {
      session.breakpoints.set('bp-late', { id: 'bp-late', file: SCRIPT, line: 9, verified: false });
      return { status: 'runs' };
    });

    await h.launcher.start(session, { scriptPath: SCRIPT });

    expect(proxyManager.startCalls[0].initialBreakpoints?.map((bp) => bp.id)).toEqual(['bp-1', 'bp-late']);
  });

  it('gives an attach no runtime to ask: the policy hears why, and the message goes as written', async () => {
    const bp = logpoint('bp-1', 4, { wireLogMessage: 'STALE' });
    const session = makeSession({ breakpoints: new Map([[bp.id, bp]]) });
    const replies: unknown[] = [];
    const { h, proxyManager } = checkingHarness(async (_message, _condition, checker) => {
      const reply = await checker!.ask({ key: 'k', args: [] }, {});
      replies.push(reply);
      return { status: 'unchecked', note: `Not checked (${reply.ok ? '' : reply.cause}); sent as written.` };
    });

    await h.launcher.start(session, { scriptPath: 'attach://pid', dapLaunchArgs: launchArgs({ request: 'attach', __attachMode: true, pid: 4242 }) });

    expect(replies).toEqual([{ ok: false, cause: 'the program runs in a process this server did not start' }]);
    expect(proxyManager.startCalls[0].initialBreakpoints?.[0].logMessage).toBe('{x!r}');
    expect(bp.wireLogMessage).toBeUndefined();
    expect(bp.logMessageVerdict).toEqual({ status: 'unchecked', note: 'Not checked (the program runs in a process this server did not start); sent as written.' });
  });

  it('a policy that throws or rejects leaves the message as written, unchecked, and the launch goes on', async () => {
    const bp = logpoint('bp-1', 4);
    const session = makeSession({ breakpoints: new Map([[bp.id, bp]]) });
    const { h, proxyManager } = checkingHarness(async () => {
      throw new Error('checker exploded');
    });

    await h.launcher.start(session, { scriptPath: SCRIPT });

    expect(proxyManager.startCalls[0].initialBreakpoints?.[0].logMessage).toBe('{x!r}');
    expect(bp.logMessageVerdict).toEqual({ status: 'unchecked', note: 'Not checked (the check failed: checker exploded); sent as written.' });
  });

  it('begins no run when the session was closed while the launch was prepared: nothing starts, nothing is left', async () => {
    const adapter = new FakeDebugAdapter({ resolveExecutablePath: async () => FAKE_EXE });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    adapter.transformLaunchConfig.mockImplementation(async (config) => {
      await gate;
      return config as LanguageSpecificLaunchConfig;
    });
    const h = makeHarness({ adapter, proxyManager: new MockProxyManager() });
    let gone = false;
    const spawnChecker = vi.fn(() => {
      throw new Error('no checker may start for a closed session');
    });
    const checkers = new LogMessageCheckers({ logger: h.ctx.logger, watch: () => () => undefined, runEnded: () => gone, spawn: spawnChecker });
    Object.assign(h.ctx, { logMessageCheckers: checkers });
    const checkersSeen: unknown[] = [];
    h.ctx.selectPolicy = () => ({
      getInitializationBehavior: () => ({}),
      getAdapterSpawnConfig: () => ({ mode: 'spawn', command: FAKE_EXE, args: [], host: '127.0.0.1', port: 5678, logDir: LOG_DIR_BASE }),
      logpoints: {
        ...PythonAdapterPolicy.logpoints,
        validate: async (_message: string, _condition?: string, checker?: { ask: (...a: unknown[]) => Promise<unknown> }) => {
          checkersSeen.push(checker);
          if (checker) await checker.ask({ key: 'k', args: [] }, {});
          return undefined;
        }
      }
    }) as unknown as AdapterPolicy;
    // The commit's store write throws once the close has removed the session.
    let touches = 0;
    vi.mocked(h.ctx.updateSession).mockImplementation((_id, patch) => {
      if (Object.keys(patch).length === 0 && ++touches === 2) {
        throw new Error('Session not found: sess-1');
      }
    });
    const bp = logpoint('bp-1', 4);
    const session = makeSession({ breakpoints: new Map([[bp.id, bp]]) });

    const starting = h.launcher.start(session, { scriptPath: SCRIPT });
    await vi.waitFor(() => expect(adapter.transformLaunchConfig).toHaveBeenCalled());
    gone = true;
    await checkers.closeSession(session.id);
    release();

    await expect(starting).rejects.toThrow('Session not found');
    expect(spawnChecker).not.toHaveBeenCalled();
    expect(checkersSeen).toEqual([]);
    expect(checkers.currentGeneration(session.id)).toBeUndefined();
  });

  it("starts no run from a dry run's preparation", async () => {
    const bp = logpoint('bp-1', 4);
    const session = makeSession({ breakpoints: new Map([[bp.id, bp]]) });
    const { h, policy } = checkingHarness(async () => REWRITE);
    const request: ProxyLaunchRequest = { scriptPath: SCRIPT };

    const inputs = await h.launcher.prepareLaunchInputs(session, request);
    const outcome = await h.launcher.prepareAdapter(session, inputs, request);
    if (outcome.ok) await outcome.lease.release();

    expect(policy.logpoints.validate).not.toHaveBeenCalled();
    expect(h.ctx.logMessageCheckers.currentGeneration(session.id)).toBeUndefined();
  });
});
