/**
 * Attach-mode behavior of SessionManagerOperations (issue #331):
 * - direct-connect attach skips local executable resolution
 * - attach on a language declaring modes.attach 'none' fails fast, no state mutation
 * - spawn-mode attach still resolves the local toolchain
 * - launch toolchain failures on attach-capable adapters carry an attach hint
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import { SessionManagerOperations } from '../../../../src/session/session-manager-operations.js';
import type { SessionManagerDependencies } from '../../../../src/session/session-manager-core.js';
import { SessionStore, type ManagedSession } from '../../../../src/session/session-store.js';
import { scriptedStops } from '../../../test-utils/helpers/numbered-stop.js';
import { MockProxyManagerFactory } from '../../../../src/factories/proxy-manager-factory.js';
import type { IProxyManager } from '../../../../src/proxy/proxy-manager.js';
import { DebugLanguage, ENGINE_THREADS_UNLISTED_FIELD, JsDebugAdapterPolicy, SessionLifecycleState, SessionState, type AttachFootprint } from '@debugmcp/shared';
import { ErrorMessages } from '../../../../src/utils/error-messages.js';
import { DebugSessionCreationError } from '../../../../src/errors/debug-errors.js';
import { DapResponseError } from '../../../../src/proxy/dap-response-error.js';
import {
  createMockEnvironment,
  createMockLogger,
  createMockNetworkManager
} from '../../../test-utils/helpers/test-dependencies.js';
import { createMockFileSystem } from '../../../test-utils/helpers/test-utils.js';
import { createMockAdapterRegistry } from '../../../test-utils/mocks/mock-adapter-registry.js';
import {
  createPartialSessionStore,
  type PartialSessionStoreMock,
  type ProxyManagerMocks
} from '../../../test-utils/mocks/session-doubles.js';
import {
  FakeDebugAdapter,
  type DefinedAttachMembers
} from '../../../test-utils/fakes/fake-debug-adapter.js';
import { internals } from '../../../test-utils/helpers/operations-internals.js';
import type {
  AdapterMetadata,
  ExceptionBreakMode,
  GenericAttachConfig,
  LanguageSpecificAttachConfig,
  LanguageSpecificLaunchConfig
} from '@debugmcp/shared';
import { setSessionStateForTest } from '../../../test-utils/helpers/session-state.js';
import { PythonAdapterFactory, PythonDebugAdapter } from '@debugmcp/adapter-python';
import { GoAdapterFactory, GoDebugAdapter } from '@debugmcp/adapter-go';
import { DotnetAdapterFactory, DotnetDebugAdapter } from '@debugmcp/adapter-dotnet';
import { CppAdapterFactory, CppDebugAdapter } from '@debugmcp/adapter-cpp';
import { CobolAdapterFactory, CobolDebugAdapter } from '@debugmcp/adapter-cobol';
import { JavaAdapterFactory, JavaDebugAdapter } from '@debugmcp/adapter-java';
import { JavascriptAdapterFactory, JavascriptDebugAdapter } from '@debugmcp/adapter-javascript';
import { DartAdapterFactory, DartDebugAdapter } from '@debugmcp/adapter-dart';
import { runFactsOf } from '../../../../src/session/run-facts.js';
import { isForeignAttach } from '../../../../src/server/handlers/shared.js';
import { createMockAdapterDependencies } from '../../../test-utils/helpers/adapter-dependencies.js';

class TestableSessionManagerOperations extends SessionManagerOperations {
  protected attachVerifyIntervalMs = 5;
  protected attachPauseStopTimeoutMs = 10;
  protected async handleAutoContinue(_sessionId: string): Promise<void> {
    // no-op for tests
  }
}

/**
 * Factory metadata as the attach gate reads it: only `modes.attach` is consulted
 * (attach-controller.ts), so the five required strings are neutral filler.
 */
function metadataWithModes(modes: AdapterMetadata['modes']): AdapterMetadata {
  return {
    language: 'test',
    displayName: 'Test Adapter',
    version: '0.0.0',
    author: 'test',
    description: 'test',
    modes
  };
}

/**
 * The adapter shape most of these tests want: Ruby-flavoured, attach-capable and
 * direct-connect, so the launcher skips executable resolution and builds no adapter
 * command. Built on the conformant fake, so every member is the one `IDebugAdapter`
 * declares -- the hand-rolled literals this replaces were only ever checked by the
 * `any`-typed registry mock they were handed to.
 */
function makeDirectConnectRubyAdapter(
  overrides: {
    transform?: (cfg: GenericAttachConfig) => LanguageSpecificAttachConfig;
    supportedAttachKeys?: readonly string[];
    resolveExecutablePath?: (preferredPath?: string) => Promise<string>;
  } = {}
): FakeDebugAdapter & DefinedAttachMembers {
  return new FakeDebugAdapter({
    language: DebugLanguage.RUBY,
    getDefaultExecutableName: () => 'ruby',
    resolveExecutablePath: overrides.resolveExecutablePath
  }).withAttachSupport({
    directConnect: true,
    transform: overrides.transform,
    supportedAttachKeys: overrides.supportedAttachKeys
  });
}

describe('SessionManagerOperations attach modes', () => {
  let operations: SessionManagerOperations;
  let mockSessionStore: PartialSessionStoreMock;
  // Never installed on a ManagedSession here, so just the stubs (see session-doubles.ts).
  let mockProxyManager: ProxyManagerMocks & { setCurrentThreadId: Mock<IProxyManager['setCurrentThreadId']> };
  let mockDependencies: SessionManagerDependencies;
  let mockSession: ManagedSession;
  /** The attach scan's own unwinds (levels: 32), apart from the landing read the attach answer makes through the resolver (#904). */
  const anchorUnwinds = () => mockProxyManager.sendDapRequest.mock.calls.filter(
    ([command, args]) => command === 'stackTrace' && (args as { levels?: number }).levels === 32
  );

  beforeEach(() => {
    mockProxyManager = {
      isRunning: vi.fn().mockReturnValue(true),
      getCurrentThreadId: vi.fn().mockReturnValue(1),
      getPreDetachResume: vi.fn().mockReturnValue(undefined),
      getDetachResult: vi.fn().mockReturnValue(undefined),
      setCurrentThreadId: vi.fn(),
      sendDapRequest: vi.fn().mockImplementation(async (command: string) =>
        command === 'threads' ? { body: { threads: [{ id: 1, name: 'main' }] } } : {}
      ),
      stop: vi.fn(),
      once: vi.fn(),
      off: vi.fn(),
      removeListener: vi.fn(),
      on: vi.fn(),
      start: vi.fn().mockResolvedValue(undefined)
    };
    mockProxyManager.on.mockImplementation(() => mockProxyManager);
    mockProxyManager.off.mockImplementation(() => mockProxyManager);
    mockProxyManager.once.mockImplementation(() => mockProxyManager);
    mockProxyManager.removeListener.mockImplementation(() => mockProxyManager);

    mockSession = {
      run: {},
      id: 'test-session',
      name: 'Test Session',
      language: DebugLanguage.RUBY,
      state: SessionState.CREATED,
      sessionLifecycle: SessionLifecycleState.CREATED,
      proxyManager: undefined,
      breakpoints: new Map(),
      functionBreakpoints: new Map(),
      createdAt: new Date(),
      updatedAt: new Date(),
      executablePath: undefined
    };

    scriptedStops(mockSession, mockProxyManager);
    mockSessionStore = createPartialSessionStore(mockSession);

    // Pre-configured helper: pathExists/ensureDir already answer true/undefined.
    const fileSystem = createMockFileSystem();
    const networkManager = createMockNetworkManager();
    vi.mocked(networkManager.findFreePort).mockResolvedValue(9000);
    const proxyManagerFactory = new MockProxyManagerFactory();
    // One sanctioned cast: the proxy double is deliberately partial (see ProxyManagerMocks).
    proxyManagerFactory.createFn = () => mockProxyManager as unknown as IProxyManager;

    mockDependencies = {
      logger: createMockLogger(),
      fileSystem,
      networkManager,
      environment: createMockEnvironment(),
      adapterRegistry: createMockAdapterRegistry(),
      proxyManagerFactory,
      // One sanctioned cast: the store double is deliberately partial (see PartialSessionStore).
      sessionStoreFactory: { create: vi.fn(() => mockSessionStore as unknown as SessionStore) }
    };

    operations = new TestableSessionManagerOperations({ logDirBase: '/tmp/logs' }, mockDependencies);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('skips executable resolution for direct-connect attach and builds no adapter command', async () => {
    const adapterStub = makeDirectConnectRubyAdapter({
      resolveExecutablePath: async () => {
        throw new Error('ruby not found');
      }
    });
    vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(adapterStub);

    await internals(operations).proxyLauncher.start(mockSession, {
      scriptPath: 'attach://remote',
      dapLaunchArgs: { request: 'attach', host: '127.0.0.1', port: 12345 }
    });

    expect(adapterStub.resolveExecutablePath).not.toHaveBeenCalled();
    expect(adapterStub.buildAdapterCommand).not.toHaveBeenCalled();
    expect(mockProxyManager.start).toHaveBeenCalledWith(
      expect.objectContaining({ attachMode: true, executablePath: 'ruby' })
    );
  });

  describe('attach target aliases (#1650)', () => {
    const socket = 'ws://remote.example:9999/id';
    const js = new JavascriptAdapterFactory().getMetadata();
    const dart = new DartAdapterFactory().getMetadata();

    const different = 'name different targets';
    const unchecked = 'cannot be checked against each other';
    it.each([
      ['port', 9229, 'attachSimplePort', 9999, js, different],
      ['processId', 1234, 'attachSimplePort', '9999', js, unchecked],
      ['port', 9229, 'websocketAddress', socket, js, different],
      ['host', 'other.example', 'websocketAddress', socket, js, different],
      ['host', 'localhost', 'websocketAddress', 'ws://127.0.0.1:9229/id', js, different],
      ['processId', 1234, 'websocketAddress', socket, js, unchecked],
      ['port', 9229, 'websocketAddress', 'invalid', js, unchecked],
      ['port', 9229, 'attachSimplePort', 'invalid', js, unchecked],
      ['port', 8181, 'vmServiceUri', socket, dart, different],
      ['host', 'other.example', 'vmServiceUri', socket, dart, different],
      ['port', 8181, 'vmServiceInfoFile', 'info.json', dart, unchecked],
      ['host', 'other.example', 'vmServiceInfoFile', 'info.json', dart, unchecked],
      ['adapterConfig.processId', 1234, 'attachSimplePort', 9999, js, unchecked],
      ['adapterConfig.processId', 1234, 'websocketAddress', socket, js, unchecked],
      ['adapterConfig.host', 'other.example', 'websocketAddress', socket, js, different],
      ['adapterConfig.port', 9229, 'attachSimplePort', 9999, js, different],
      ['adapterConfig.attachSimplePort', 9229, 'websocketAddress', socket, js, different],
      ['adapterConfig.attachSimplePort', 9229, 'websocketAddress', 'invalid', js, unchecked],
      ['adapterConfig.vmServiceUri', socket, 'vmServiceInfoFile', 'info.json', dart, unchecked]
    ] as const)('refuses %s %j beside %s %j', async (first, a, key, b, meta, reason) => {
      vi.mocked(mockDependencies.adapterRegistry.getFactoryMetadata).mockResolvedValue(meta);
      const nested = first.split('.')[1];
      const result = await operations.attachToProcess(mockSession.id, {
        ...(nested ? {} : { [first]: a }),
        adapterConfig: { ...(nested ? { [nested]: a } : {}), [key]: b }, stopOnEntry: false
      });
      expect(result.error).toBe(
        `${first} ${JSON.stringify(a)} and adapterConfig.${key} ${JSON.stringify(b)} ` +
        (reason === different ? different : 'name the target in ways that ' + unchecked) + '. Pass only one.'
      );
      expect(mockSessionStore.updateState).not.toHaveBeenCalled();
      expect(mockDependencies.adapterRegistry.create).not.toHaveBeenCalled();
    });

    it('gives the unsupported PID hint before comparing aliases', async () => {
      mockSession.language = DebugLanguage.DART;
      vi.mocked(mockDependencies.adapterRegistry.getFactoryMetadata).mockResolvedValue(dart);
      const result = await operations.attachToProcess(mockSession.id, {
        processId: 1234, adapterConfig: { vmServiceUri: socket }
      });
      expect(result.error).toContain('Dart attaches by VM-service URI');
      expect(mockSessionStore.updateState).not.toHaveBeenCalled();
    });

    it('also gates a direct proxy launch', async () => {
      vi.mocked(mockDependencies.adapterRegistry.getFactoryMetadata).mockResolvedValue(js);
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(makeDirectConnectRubyAdapter());
      await expect(internals(operations).proxyLauncher.start(mockSession, {
        scriptPath: 'attach://remote', dapLaunchArgs: { request: 'attach', port: 9229 },
        adapterLaunchConfig: { attachSimplePort: 9999 }
      })).rejects.toThrow(/adapterConfig.attachSimplePort/);
    });

    it.each([
      ['socket only', js, {}, { websocketAddress: socket }, { websocketAddress: socket }, ' at ' + socket],
      ['transformed socket', js, { port: 9229 }, { websocketAddress: 'ws://original:9229/id' },
        { host: '127.0.0.1', port: 9229, websocketAddress: socket }, ' at remote.example:9999'],
      ['transformed port', js, { port: 9229 }, { attachSimplePort: '09229' },
        { host: 'remote.example', port: 9999 }, ' at remote.example:9999'],
      ['matching aliases', js, {}, { attachSimplePort: '09999', websocketAddress: socket },
        { websocketAddress: socket }, ' at remote.example:9999'],
      ['IPv6', js, { host: '::1' }, { websocketAddress: 'ws://[::1]:9229/id' },
        { websocketAddress: socket }, ' at ' + socket],
      ['ws default', js, { port: 80 }, { websocketAddress: 'ws://original/id' },
        { websocketAddress: 'wss://remote.example/id' }, ' at remote.example:443'],
      ['wss default', js, { port: 443 }, { websocketAddress: 'wss://original/id' },
        { websocketAddress: 'ws://remote.example/id' }, ' at remote.example:80'],
      ['service URI', dart, {}, { vmServiceUri: socket }, { vmServiceUri: socket }, ' at ' + socket],
      ['service file', dart, {}, { vmServiceInfoFile: 'info.json' }, {}, ''],
      ['case insensitive host', dart, { host: 'REMOTE.example', port: 9999 }, { vmServiceUri: socket },
        { vmServiceUri: socket }, ' at remote.example:9999']
    ] as const)('names the endpoint for %s', async (_, meta, outer, adapterConfig, transformed, suffix) => {
      vi.mocked(mockDependencies.adapterRegistry.getFactoryMetadata).mockResolvedValue(meta);
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(makeDirectConnectRubyAdapter({
        transform: () => ({ request: 'attach', ...transformed })
      }));
      const result = await operations.attachToProcess(mockSession.id, { ...outer, adapterConfig, stopOnEntry: false });
      expect(result.data?.message).toBe('Attached to process' + suffix);
      if (suffix.includes('remote.example')) expect(mockSession.run.attachLocality).toBe('remote');
    });
  });

  function useAttachAdapter(real: PythonDebugAdapter | GoDebugAdapter | DotnetDebugAdapter | CppDebugAdapter | CobolDebugAdapter | JavaDebugAdapter | JavascriptDebugAdapter) {
    mockSession.language = real.language;
    mockProxyManager.on.mockImplementation((event, listener) => {
      if (event === 'dap-event') listener('initialized');
      return mockProxyManager;
    });
    vi.spyOn(real, 'resolveExecutablePath').mockResolvedValue('runtime');
    vi.spyOn(real, 'buildAdapterCommand').mockReturnValue({ command: 'runtime', args: [] });
    vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(real);
  }

  it('uses a nested port for a Python attach and reports its endpoint (#1659)', async () => {
    useAttachAdapter(new PythonDebugAdapter(createMockAdapterDependencies()));
    vi.mocked(mockDependencies.adapterRegistry.getFactoryMetadata).mockResolvedValue(new PythonAdapterFactory().getMetadata());
    const result = await operations.attachToProcess(mockSession.id, {
      stopOnEntry: false, adapterConfig: { host: 'remote.example', port: 5678 }
    });
    expect(result.success, result.error).toBe(true);
    expect(result.data?.message).toContain('remote.example:5678');
    expect(mockSession.run.attachLocality).toBe('remote');
  });

  it('keeps an ignored nested processId out of a Python port attach (#1656)', async () => {
    useAttachAdapter(new PythonDebugAdapter(createMockAdapterDependencies()));
    vi.mocked(mockDependencies.adapterRegistry.getFactoryMetadata).mockResolvedValue(new PythonAdapterFactory().getMetadata());
    const result = await operations.attachToProcess(mockSession.id, {
      port: 5678, stopOnEntry: false, adapterConfig: { processId: 'abc' }
    });
    expect(result.success, result.error).toBe(true);
    expect(result.data?.warning).toContain('the python attach request were ignored: processId');
    expect(mockSession.run.attachLocality).toBe('loopback');
    expect(mockProxyManager.start.mock.calls[0][0].launchConfig).not.toHaveProperty('processId');
  });

  it.each([
    ['Java', 'timeout', JavaDebugAdapter, { port: 5005 }, 1000],
    ['Javascript', 'continueOnAttach', JavascriptDebugAdapter, { port: 9229 }, false],
    ['Javascript', 'justMyCode', JavascriptDebugAdapter, { port: 9229 }, false]
  ] as const)('%s reports ignored %s (#1352)', async (_, key, Adapter, target, value) => {
    const real = new Adapter(createMockAdapterDependencies());
    useAttachAdapter(real);
    const result = await operations.attachToProcess(mockSession.id, {
      ...target, stopOnEntry: false, adapterConfig: { [key]: value }
    });
    expect(result.success, result.error).toBe(true);
    expect(result.data?.warning).toContain('the ' + real.language + ' attach request were ignored: ' + key);
  });

  it.each([
    [DebugLanguage.CPP, new CppAdapterFactory(), CppDebugAdapter, 'pid'],
    [DebugLanguage.COBOL, new CobolAdapterFactory(), CobolDebugAdapter, 'pid'],
    [DebugLanguage.DOTNET, new DotnetAdapterFactory(), DotnetDebugAdapter, 'processId'],
    [DebugLanguage.GO, new GoAdapterFactory(), GoDebugAdapter, 'processId']
  ] as const)('%s resolves a nested processId without an alias (#1656)', async (language, factory, Adapter, key) => {
    useAttachAdapter(new Adapter(createMockAdapterDependencies()));
    expect(mockSession.language).toBe(language);
    vi.mocked(mockDependencies.adapterRegistry.getFactoryMetadata).mockResolvedValue(factory.getMetadata());
    const result = await operations.attachToProcess(mockSession.id, {
      stopOnEntry: false, adapterConfig: { processId: '042' }
    });
    expect(result.success, result.error).toBe(true);
    expect(result.data?.message).toBe('Attached to process PID 42');
    expect(mockSession.run.attachLocality).toBe('pid');
    expect(mockProxyManager.start).toHaveBeenCalledWith(expect.objectContaining({
      launchConfig: expect.objectContaining({ [key]: 42 })
    }));
  });

  describe.each([
    [DebugLanguage.CPP, new CppAdapterFactory(), CppDebugAdapter],
    [DebugLanguage.COBOL, new CobolAdapterFactory(), CobolDebugAdapter]
  ] as const)('%s PID alias (#1656)', (language, factory, Adapter) => {
    beforeEach(() => {
      useAttachAdapter(new Adapter(createMockAdapterDependencies()));
      expect(mockSession.language).toBe(language);
      vi.mocked(mockDependencies.adapterRegistry.getFactoryMetadata).mockResolvedValue(factory.getMetadata());
    });

    it.each([
      { processId: 42, pid: 42 },
      { processId: 42, pid: '42' },
      { processId: 42, pid: '042' },
      { processId: '042', pid: 42 },
      { processId: '042', pid: undefined },
      { processId: 42, pid: '' },
      { processId: undefined, pid: '042' },
      { processId: undefined, pid: 42, nested: '' },
      { processId: 42, pid: undefined, nested: '' },
      { processId: 42, pid: null },
      { processId: 42, pid: 42, nested: null },
      { processId: 42, pid: undefined },
      { processId: undefined, pid: 42 },
      { processId: undefined, pid: '42' },
      { processId: undefined, pid: 42, nested: null },
      { processId: undefined, pid: 42, nested: '42' }
    ])('uses one local target for %j', async ({ processId, pid, nested }) => {
      const result = await operations.attachToProcess(mockSession.id, {
        processId, stopOnEntry: false,
        adapterConfig: {
          pid,
          ...(nested !== undefined && { processId: nested }),
          ...(language === DebugLanguage.COBOL && { manifestDirs: ['.'] })
        }
      });
      expect(result.success, result.error).toBe(true);
      expect(result.data?.message).toBe('Attached to process PID 42');
      expect(mockSession.run.attachLocality).toBe('pid');
      expect(mockProxyManager.start).toHaveBeenCalledWith(expect.objectContaining({
        launchConfig: expect.objectContaining({ pid: 42 })
      }));
      expect(result.data?.warning).toBeUndefined();
    });

    it.each([
      { processId: 42, pid: 99, name: 'processId' },
      { processId: undefined, pid: 99, name: 'adapterConfig.processId' },
      { processId: 42, pid: 'bad', name: undefined },
      { processId: undefined, pid: '9007199254740993', name: undefined },
      { processId: undefined, pid: 1.5, name: undefined }
    ])('refuses %j before changing state', async ({ processId, pid, name }) => {
      const result = await operations.attachToProcess(mockSession.id, {
        processId, stopOnEntry: false, adapterConfig: { pid, ...(name === 'adapterConfig.processId' && { processId: 42 }) }
      });
      expect(result).toMatchObject({ success: false, state: SessionState.CREATED });
      if (name) expect(result.error).toBe(name + ' 42 and adapterConfig.pid 99 name different targets. Pass only one.');
      else expect(result.error).toContain('adapterConfig.pid');
      expect(mockSessionStore.updateState).not.toHaveBeenCalled();
      expect(mockDependencies.adapterRegistry.create).not.toHaveBeenCalled();
      expect(mockProxyManager.start).not.toHaveBeenCalled();
    });
  });

  describe.each([
    [DebugLanguage.CPP, new CppAdapterFactory(), CppDebugAdapter],
    [DebugLanguage.COBOL, new CobolAdapterFactory(), CobolDebugAdapter]
  ] as const)('%s attach target chosen by processCreateCommands (#1654)', (language, factory, Adapter) => {
    const commands = ['gdb-remote 127.0.0.1:1234'];
    const chosen =
      'processCreateCommands chose the attach target: process PID 42 may not be the process being debugged, ' +
      "and the target's host is not known, so set_breakpoint does not check statement or expectedContent against files on this host";
    const extras = language === DebugLanguage.COBOL ? { manifestDirs: ['.'] } : {};
    let adapter: CppDebugAdapter | CobolDebugAdapter;
    beforeEach(() => {
      adapter = new Adapter(createMockAdapterDependencies());
      useAttachAdapter(adapter);
      expect(mockSession.language).toBe(language);
      vi.mocked(mockDependencies.adapterRegistry.getFactoryMetadata).mockResolvedValue(factory.getMetadata());
    });

    it('does not claim the PID, says why, and leaves the target unverified', async () => {
      const result = await operations.attachToProcess(mockSession.id, {
        processId: 42, stopOnEntry: false, adapterConfig: { processCreateCommands: commands, ...extras }
      });
      expect(result.success, result.error).toBe(true);
      expect(result.data?.message).toBe('Attached to the target chosen by processCreateCommands');
      expect(result.data?.warning).toBe(chosen);
      expect(result.data?.warning).not.toContain('gdb-remote');
      expect(mockSession.run.attachLocality).toBe('unknown');
      const run = runFactsOf(mockSession, () => undefined);
      expect(run).toMatchObject({ attached: true, targetLocality: 'unknown' });
      expect(isForeignAttach(run)).toBe(true);
      // The engine still receives the commands and the PID.
      expect(mockProxyManager.start).toHaveBeenCalledWith(expect.objectContaining({
        launchConfig: expect.objectContaining({ pid: 42, processCreateCommands: commands })
      }));
    });

    it('is not made local again by a loopback host and port beside it', async () => {
      const result = await operations.attachToProcess(mockSession.id, {
        processId: 42, stopOnEntry: false,
        adapterConfig: { processCreateCommands: commands, host: '127.0.0.1', port: 1234, ...extras }
      });
      expect(result.success, result.error).toBe(true);
      expect(result.data?.message).toBe('Attached to the target chosen by processCreateCommands');
      expect(mockSession.run.attachLocality).toBe('unknown');
    });

    it.each([
      ['an empty list', { processCreateCommands: [] }],
      ['initCommands', { initCommands: commands }]
    ])('changes nothing for %s', async (_, adapterConfig) => {
      const result = await operations.attachToProcess(mockSession.id, {
        processId: 42, stopOnEntry: false, adapterConfig: { ...adapterConfig, ...extras }
      });
      expect(result.success, result.error).toBe(true);
      expect(result.data?.message).toBe('Attached to process PID 42');
      expect(result.data?.warning).toBeUndefined();
      expect(mockSession.run.attachLocality).toBe('pid');
    });

    async function startAttachShaped(dapExtras: Record<string, unknown>, adapterLaunchConfig: Record<string, unknown> | undefined) {
      const ops = operations as unknown as { launchReadyCeilingMs: number; launchHoldMs: number };
      ops.launchReadyCeilingMs = 20;
      ops.launchHoldMs = 5;
      return operations.startDebugging(
        mockSession.id, 'attach://remote', undefined,
        { request: 'attach', processId: 42, ...dapExtras } as never,
        undefined,
        adapterLaunchConfig ? { ...adapterLaunchConfig, ...extras } : { ...extras }
      );
    }

    // What reaches the engine decides (#1654 review, Major 3): adapterLaunchConfig
    // is merged over dapLaunchArgs, so its own key wins whatever it holds.
    it.each([
      ['adapterLaunchConfig', {}, { processCreateCommands: commands }, true],
      ['dapLaunchArgs', { processCreateCommands: commands }, undefined, true],
      ['adapterLaunchConfig over an empty dapLaunchArgs list', { processCreateCommands: [] }, { processCreateCommands: commands }, true],
      ['an empty adapterLaunchConfig list over dapLaunchArgs', { processCreateCommands: commands }, { processCreateCommands: [] }, false],
      ['an empty list', {}, { processCreateCommands: [] }, false],
      ['no key', {}, {}, false]
    ])('a start_debugging attach with the key in %s', async (_, dapExtras, adapterLaunchConfig, chosenByCommands) => {
      mockSession.run.attachLocality = 'pid';
      // Already while the adapter is acquired, as attach_to_process records it (#1623).
      let duringAcquisition: ReturnType<typeof runFactsOf> | undefined;
      vi.mocked(mockDependencies.adapterRegistry.create).mockImplementation(async () => {
        duringAcquisition = runFactsOf(mockSession, () => undefined);
        return adapter;
      });
      const result = await startAttachShaped(dapExtras, adapterLaunchConfig);
      expect(result.success, result.error).toBe(true);
      const run = runFactsOf(mockSession, () => undefined);
      expect(isForeignAttach(duringAcquisition!)).toBe(chosenByCommands);
      expect(isForeignAttach(run)).toBe(chosenByCommands);
      if (chosenByCommands) {
        expect(mockSession.run.attachLocality).toBe('unknown');
        expect(result.data?.warning).toContain(chosen);
      } else {
        // An ordinary direct start ends as it always has: no locality, no sentence.
        expect(mockSession.run.attachLocality).toBeUndefined();
        expect(result.data?.warning ?? '').not.toContain('chose the attach target');
      }
    });

    // #1654 review, Major 4: a declaration that could not be read is not one
    // that declares nothing. Retried once, then refused by name, state unchanged.
    describe('when the declaration cannot be read', () => {
      const refusal =
        `Attach not started: the '${language}' adapter's declaration of the attach forms and keys it accepts could not be read, ` +
        'so the target this request names cannot be checked. ' +
        "list_supported_languages shows the adapter's status; the session is unchanged, and the attach can be retried.";

      it.each([
        ['rejects', () => Promise.reject(new Error('load failed'))],
        ['answers no factory', () => Promise.resolve(undefined)],
        ['throws synchronously', () => { throw new Error('getMetadata threw'); }]
      ])('refuses attach_to_process when the read %s twice', async (_, failure) => {
        vi.mocked(mockDependencies.adapterRegistry.getFactoryMetadata).mockImplementation(failure);
        const result = await operations.attachToProcess(mockSession.id, {
          processId: 42, stopOnEntry: false, adapterConfig: { processCreateCommands: commands, ...extras }
        });
        expect(result).toEqual({ success: false, state: SessionState.CREATED, error: refusal });
        expect(mockDependencies.adapterRegistry.getFactoryMetadata).toHaveBeenCalledTimes(2);
        expect(mockSessionStore.updateState).not.toHaveBeenCalled();
        expect(mockDependencies.adapterRegistry.create).not.toHaveBeenCalled();
        expect(mockSession.run.attachLocality).toBeUndefined();
      });

      it('refuses an attach-shaped start_debugging the same way, and gives the locality back', async () => {
        vi.mocked(mockDependencies.adapterRegistry.getFactoryMetadata).mockRejectedValue(new Error('load failed'));
        mockSession.run.attachLocality = 'pid';
        const result = await startAttachShaped({}, { processCreateCommands: commands });
        expect(result).toEqual({ success: false, state: SessionState.CREATED, error: refusal });
        expect(mockSessionStore.updateState).not.toHaveBeenCalled();
        expect(mockDependencies.adapterRegistry.create).not.toHaveBeenCalled();
        expect(mockSession.run.attachLocality).toBe('pid');
      });

      it('goes ahead on a retry that reads the declaration', async () => {
        vi.mocked(mockDependencies.adapterRegistry.getFactoryMetadata)
          .mockRejectedValueOnce(new Error('load failed'))
          .mockResolvedValue(factory.getMetadata());
        const result = await operations.attachToProcess(mockSession.id, {
          processId: 42, stopOnEntry: false, adapterConfig: { processCreateCommands: commands, ...extras }
        });
        expect(result.success, result.error).toBe(true);
        expect(result.data?.message).toBe('Attached to the target chosen by processCreateCommands');
        expect(mockSession.run.attachLocality).toBe('unknown');
      });
    });
  });

  // #1654 review, Minor (b): once commands chose the target, no endpoint the
  // transform dials — a URI alias here, a form no current CodeLLDB adapter
  // declares — makes it loopback again.
  it('keeps a target chosen by commands unknown whatever URI the transform dials', async () => {
    vi.mocked(mockDependencies.adapterRegistry.getFactoryMetadata).mockResolvedValue(metadataWithModes({
      launch: true,
      attach: 'direct-connect',
      attachBy: ['processId', 'adapterConfig'],
      attachAliases: { websocketAddress: 'uri' },
      attachTargetCommandKeys: ['processCreateCommands']
    }));
    vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(makeDirectConnectRubyAdapter({
      transform: () => ({ request: 'attach', websocketAddress: 'ws://127.0.0.1:9229/id', processCreateCommands: ['x'] })
    }));
    const result = await operations.attachToProcess(mockSession.id, {
      processId: 42, stopOnEntry: false, adapterConfig: { processCreateCommands: ['gdb-remote 127.0.0.1:1234'] }
    });
    expect(result.success, result.error).toBe(true);
    expect(result.data?.message).toBe('Attached to the target chosen by processCreateCommands');
    expect(mockSession.run.attachLocality).toBe('unknown');
  });

  describe.each([
    [DebugLanguage.JAVA, 'hostName', new JavaAdapterFactory(), JavaDebugAdapter],
    [DebugLanguage.JAVASCRIPT, 'address', new JavascriptAdapterFactory(), JavascriptDebugAdapter]
  ] as const)('%s attach host alias %s (#1352)', (language, key, factory, Adapter) => {
    const target = 'remote.example';
    beforeEach(() => {
      useAttachAdapter(new Adapter(createMockAdapterDependencies()));
      vi.mocked(mockDependencies.adapterRegistry.getFactoryMetadata).mockResolvedValue(factory.getMetadata());
    });

    it.each([
      { alias: null, host: undefined },
      { alias: undefined, host: undefined },
      { alias: null, host: target },
      { alias: undefined, host: target }
    ])('treats an absent alias as omitted (%j)', async ({ alias, host }) => {
      const result = await operations.attachToProcess(mockSession.id, {
        port: 5005, host, stopOnEntry: false, adapterConfig: { [key]: alias }
      });
      const expected = host ?? '127.0.0.1';
      expect(result.success, result.error).toBe(true);
      expect(result.data?.message).toBe('Attached to process at ' + expected + ':5005');
      expect(mockSession.run.attachLocality).toBe(host ? 'remote' : 'loopback');
      expect(mockProxyManager.start).toHaveBeenCalledWith(expect.objectContaining({
        launchConfig: expect.objectContaining({ host: expected })
      }));
      expect(result.data?.warning ?? '').not.toContain(key);
    });

    it.each([123, {}])('refuses a non-string alias %j before starting', async value => {
      const result = await operations.attachToProcess(mockSession.id, {
        port: 5005, stopOnEntry: false, adapterConfig: { [key]: value }
      });
      expect(result).toMatchObject({ success: false, state: SessionState.CREATED });
      expect(result.error).toContain('adapterConfig.' + key + ' must be a string');
      expect(mockSessionStore.updateState).not.toHaveBeenCalled();
      expect(mockDependencies.adapterRegistry.create).not.toHaveBeenCalled();
      expect(mockProxyManager.start).not.toHaveBeenCalled();
      expect(mockSession.state).toBe(SessionState.CREATED);
    });

    it('dials the explicit host spelling when the alias differs only in case', async () => {
      const result = await operations.attachToProcess(mockSession.id, {
        port: 5005, host: 'LOCALHOST', stopOnEntry: false, adapterConfig: { [key]: 'localhost' }
      });
      expect(result.data?.message).toBe('Attached to process at LOCALHOST:5005');
      expect(mockProxyManager.start).toHaveBeenCalledWith(expect.objectContaining({
        launchConfig: expect.objectContaining({ host: 'LOCALHOST' })
      }));
      if (language === DebugLanguage.JAVASCRIPT) {
        expect(mockProxyManager.sendDapRequest).toHaveBeenCalledWith('attach', expect.objectContaining({ address: 'LOCALHOST' }));
      }
    });

    it.each(['alone', 'host', 'adapterConfig.host'])('uses the declared alias (%s)', async form => {
      const result = await operations.attachToProcess(mockSession.id, {
        port: 5005, stopOnEntry: false, ...(form === 'host' ? { host: target } : {}),
        adapterConfig: { [key]: target, ...(form === 'adapterConfig.host' ? { host: target } : {}) }
      });
      expect(result.success, result.error).toBe(true);
      expect(result.data?.message).toBe('Attached to process at remote.example:5005');
      expect(mockSession.run.attachLocality).toBe('remote');
      expect(mockProxyManager.start).toHaveBeenCalledWith(expect.objectContaining({
        launchConfig: expect.objectContaining({ host: target })
      }));
      if (language === DebugLanguage.JAVASCRIPT) {
        expect(mockProxyManager.sendDapRequest).toHaveBeenCalledWith('attach', expect.objectContaining({ address: target }));
      }
      expect(result.data?.warning ?? '').not.toContain(key);
      expect(factory.getMetadata().modes?.attachAliases?.[key]).toBe('host');
    });

    it.each(['host', 'adapterConfig.host'])('refuses a conflicting %s before changing state', async form => {
      const result = await operations.attachToProcess(mockSession.id, {
        port: 5005, stopOnEntry: false, ...(form === 'host' ? { host: 'other' } : {}),
        adapterConfig: { [key]: target, ...(form === 'adapterConfig.host' ? { host: 'other' } : {}) }
      });
      expect(result).toMatchObject({ success: false, state: SessionState.CREATED });
      expect(result.error).toBe(form + ' "other" and adapterConfig.' + key + ' "remote.example" name different targets. Pass only one.');
      expect(mockDependencies.adapterRegistry.create).not.toHaveBeenCalled();
      expect(mockProxyManager.start).not.toHaveBeenCalled();
      expect(mockSessionStore.updateState).not.toHaveBeenCalled();
      expect(mockSession.state).toBe(SessionState.CREATED);
      expect(mockSession.sessionLifecycle).toBe(SessionLifecycleState.CREATED);
    });

    it('defaults to loopback without a host', async () => {
      const result = await operations.attachToProcess(mockSession.id, { port: 5005, stopOnEntry: false });
      expect(result.data?.message).toBe('Attached to process at 127.0.0.1:5005');
      expect(mockSession.run.attachLocality).toBe('loopback');
    });
  });

  it.each([
    { connect: { host: 'remote.example', port: 5005 } },
    { vmServiceUri: 'ws://remote.example:5005/ws' }
  ])('uses the transformed endpoint %j for both message and locality (#1617)', async endpoint => {
    vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(
      makeDirectConnectRubyAdapter({ transform: () => ({ request: 'attach', ...endpoint }) })
    );
    const result = await operations.attachToProcess(mockSession.id, { port: 5005, stopOnEntry: false });
    expect(result.data?.message).toBe('Attached to process at remote.example:5005');
    expect(mockSession.run.attachLocality).toBe('remote');
  });

  it('keeps a remote Dart VM foreign throughout proxy startup (#1623)', async () => {
    mockSession.language = DebugLanguage.DART;
    const dart = new DartDebugAdapter(createMockAdapterDependencies());
    vi.spyOn(dart, 'buildAdapterCommand').mockReturnValue({ command: 'dart', args: [] });
    const read = () => runFactsOf(mockSession, () => undefined);
    let duringAcquisition, duringResolution, duringStart;
    vi.mocked(mockDependencies.adapterRegistry.create).mockImplementation(async () => {
      duringAcquisition = read();
      return dart;
    });
    vi.spyOn(dart, 'resolveExecutablePath').mockImplementation(async () => {
      duringResolution = read();
      return 'dart';
    });
    mockProxyManager.start.mockImplementation(async () => {
      duringStart = read();
    });

    const result = await operations.attachToProcess(mockSession.id, {
      port: 8181, adapterConfig: { vmServiceUri: 'ws://remote.example:9999/tok=/ws' }, stopOnEntry: false
    });

    expect(result.success, result.error).toBe(true);
    expect(duringAcquisition).toMatchObject({ attached: true, targetLocality: 'unknown' });
    expect(duringResolution).toMatchObject({ attached: true, targetLocality: 'remote' });
    expect(duringStart).toMatchObject({ attached: true, targetLocality: 'remote' });
  });

  it.each([
    ['acquire', 'unknown'],
    ['start', 'remote'],
    ['verification', 'remote']
  ])('keeps this attempt’s locality when %s fails after a PID attach (#1623)', async (stage, expected) => {
    mockSession.run.attachMode = true;
    mockSession.run.attachLocality = 'pid';
    const failure = new Error('startup failed');
    if (stage === 'acquire') {
      vi.mocked(mockDependencies.adapterRegistry.create).mockRejectedValue(failure);
    } else {
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(makeDirectConnectRubyAdapter({
        transform: () => ({ request: 'attach', host: 'remote.example' })
      }));
      if (stage === 'start') mockProxyManager.start.mockRejectedValue(failure);
      else mockProxyManager.sendDapRequest.mockResolvedValue({ body: { threads: [] } });
    }
    const result = await operations.attachToProcess(mockSession.id, { port: 8181, verifyTimeout: 30 });
    expect(result).toMatchObject({ success: false, state: SessionState.ERROR });
    expect(result.error).toContain(stage === 'verification' ? 'zero threads' : failure.message);
    expect(runFactsOf(mockSession, () => undefined)).toMatchObject({ attached: true, targetLocality: expected });
  });

  it('rejects PID zero even beside a port before changing state', async () => {
    mockSession.language = DebugLanguage.JAVASCRIPT;
    const result = await operations.attachToProcess(mockSession.id, { processId: 0, port: 9229 });
    expect(result).toMatchObject({ success: false, state: SessionState.CREATED, error: expect.stringContaining('processId') });
    expect(mockSessionStore.updateState).not.toHaveBeenCalled();
  });

  it.each([4242, 1])('keeps PID %i local throughout an attach with a port (#1623)', async processId => {
    mockSession.language = DebugLanguage.JAVASCRIPT;
    const read = () => runFactsOf(mockSession, () => undefined).targetLocality;
    const observed: ReturnType<typeof read>[] = [];
    const adapter = new FakeDebugAdapter({
      language: DebugLanguage.JAVASCRIPT,
      resolveExecutablePath: async () => {
        observed.push(read());
        return 'node';
      }
    }).withAttachSupport({ transform: () => ({ request: 'attach', host: 'localhost', port: 9229 }) });
    vi.mocked(mockDependencies.adapterRegistry.create).mockImplementation(async () => {
      observed.push(read());
      return adapter;
    });
    mockProxyManager.start.mockImplementation(async () => { observed.push(read()); });

    const handshake = vi.spyOn(JsDebugAdapterPolicy, 'performHandshake').mockResolvedValue(undefined);
    try {
      const result = await operations.attachToProcess(mockSession.id, { processId, port: 9229 });
      expect(result.success, result.error).toBe(true);
      expect([...observed, read()]).toEqual(['pid', 'pid', 'pid', 'pid']);
    } finally {
      handshake.mockRestore();
    }
  });

  it('names the VM service URI port instead of the requested port', async () => {
    const vmServiceUri = 'ws://remote.example:9999/tok=/ws';
    vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(
      makeDirectConnectRubyAdapter({ transform: () => ({ request: 'attach', vmServiceUri }) })
    );
    const result = await operations.attachToProcess(mockSession.id, {
      port: 8181, adapterConfig: { vmServiceUri }, stopOnEntry: false
    });
    expect(result.data?.message).toBe('Attached to process at remote.example:9999');
  });

  it('names only the port when no attach host is known (#1617)', async () => {
    vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(
      makeDirectConnectRubyAdapter({ transform: () => ({ request: 'attach' }) })
    );
    const result = await operations.attachToProcess(mockSession.id, { port: 5005, stopOnEntry: false });
    expect(result.data?.message).toBe('Attached to process on port 5005');
    expect(mockSession.run.attachLocality).toBe('unknown');
  });

  it('treats an attached target of unknown locality as foreign', () => {
    expect(isForeignAttach({ attached: true, targetLocality: 'unknown' })).toBe(true);
  });

  it('still resolves the local toolchain for spawn-mode attach', async () => {
    mockSession.language = DebugLanguage.JAVA;
    const adapterStub = new FakeDebugAdapter({
      language: DebugLanguage.JAVA,
      resolveExecutablePath: async () => 'java',
      buildAdapterCommand: () => ({ command: 'java', args: [] })
    }).withAttachSupport();
    vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(adapterStub);

    await internals(operations).proxyLauncher.start(mockSession, {
      scriptPath: 'attach://remote',
      dapLaunchArgs: { request: 'attach', port: 5005 }
    });

    expect(adapterStub.resolveExecutablePath).toHaveBeenCalled();
    expect(adapterStub.buildAdapterCommand).toHaveBeenCalled();
    expect(mockProxyManager.start).toHaveBeenCalledWith(
      expect.objectContaining({ attachMode: true, executablePath: 'java' })
    );
  });

  it("fails attach fast with a clean error when the adapter declares attach 'none'", async () => {
    mockSession.language = DebugLanguage.RUST;
    vi.mocked(mockDependencies.adapterRegistry.getFactoryMetadata).mockResolvedValue(
      metadataWithModes({ launch: true, attach: 'none' })
    );

    const result = await operations.attachToProcess('test-session', { port: 1234 });

    expect(result.success).toBe(false);
    expect(result.error).toContain("Attach mode is not implemented for 'rust'");
    // No state mutation: session must not enter INITIALIZING/ACTIVE
    expect(mockSessionStore.updateState).not.toHaveBeenCalled();
    expect(mockSessionStore.update).not.toHaveBeenCalledWith(
      'test-session',
      expect.objectContaining({ attachMode: true })
    );
    expect(mockSession.state).toBe(SessionState.CREATED);
  });

  it('proceeds past the gate when the adapter declares a real attach mechanism', async () => {
    vi.mocked(mockDependencies.adapterRegistry.getFactoryMetadata).mockResolvedValue(
      metadataWithModes({ launch: true, attach: 'direct-connect' })
    );
    const adapterStub = makeDirectConnectRubyAdapter();
    vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(adapterStub);
    // Only the gate is under test — let the post-start attach verification fail fast
    mockProxyManager.start.mockRejectedValue(new Error('stop here'));

    const result = await operations.attachToProcess('test-session', {
      host: '127.0.0.1',
      port: 12345
    });

    expect(mockDependencies.adapterRegistry.getFactoryMetadata).toHaveBeenCalledWith('ruby');
    // The gate did not block: the flow reached proxy start (and failed there)
    expect(mockProxyManager.start).toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.error).not.toContain('Attach mode is not implemented');
  });

  describe('attach-addressing contract (issue #903)', () => {
    const portOnly = metadataWithModes({
      launch: true,
      attach: 'spawn',
      attachBy: ['port'],
      attachHints: { processId: 'start the JVM with -agentlib:jdwp=... and pass that port' }
    });
    const pidOnly = metadataWithModes({
      launch: true,
      attach: 'spawn',
      attachBy: ['processId'],
      attachHints: { port: 'CodeLLDB attaches to a local process by PID' }
    });

    function expectNoStateChange(): void {
      expect(mockDependencies.adapterRegistry.create).not.toHaveBeenCalled();
      expect(mockProxyManager.start).not.toHaveBeenCalled();
      expect(mockSessionStore.updateState).not.toHaveBeenCalled();
      expect(mockSessionStore.update).not.toHaveBeenCalledWith(
        'test-session',
        expect.objectContaining({ attachMode: true })
      );
      expect(mockSession.state).toBe(SessionState.CREATED);
    }

    // adapterConfig is merged over the top-level arguments (ProxyLauncher), so
    // an addressing key in both used to attach to the adapterConfig value
    // while the answer named the top-level one (issue #1537, review round 2).
    it.each([
      { name: 'processId', request: { processId: 1234, adapterConfig: { processId: 9999 } }, meta: 'pid', values: ['1234', '9999'] },
      { name: 'processId as digits', request: { processId: 1234, adapterConfig: { processId: '9999' } }, meta: 'pid', values: ['1234', '"9999"'] },
      { name: 'port', request: { port: 5678, adapterConfig: { port: 5679 } }, meta: 'port', values: ['5678', '5679'] },
      { name: 'host', request: { port: 5678, host: '127.0.0.1', adapterConfig: { host: 'other.example' } }, meta: 'port', values: ['"127.0.0.1"', '"other.example"'] }
    ] as const)('refuses an adapterConfig $name that disagrees with the top-level one, naming both, before any state change', async ({ request, meta, values }) => {
      mockSession.language = meta === 'pid' ? DebugLanguage.CPP : DebugLanguage.PYTHON;
      vi.mocked(mockDependencies.adapterRegistry.getFactoryMetadata).mockResolvedValue(meta === 'pid' ? pidOnly : portOnly);

      const result = await operations.attachToProcess('test-session', { ...request, stopOnEntry: false } as never);

      expect(result.success).toBe(false);
      const key = Object.keys(request.adapterConfig)[0];
      expect(result.error).toContain(`adapterConfig.${key}`);
      for (const value of values) expect(result.error).toContain(value);
      expectNoStateChange();
    });

    it.each([
      { name: 'the same processId in both', request: { processId: 1234, adapterConfig: { processId: 1234 } }, meta: 'pid' },
      { name: 'the same processId as digits', request: { processId: 1234, adapterConfig: { processId: '1234' } }, meta: 'pid' },
      { name: 'an adapterConfig host with a top-level port only (#1617)', request: { port: 5678, adapterConfig: { host: 'target.example' } }, meta: 'port' },
      { name: 'an adapterConfig processId beside a port only (#903)', request: { port: 5678, adapterConfig: { processId: 4242 } }, meta: 'port' }
    ] as const)('still attaches with $name', async ({ request, meta }) => {
      mockSession.language = meta === 'pid' ? DebugLanguage.CPP : DebugLanguage.PYTHON;
      vi.mocked(mockDependencies.adapterRegistry.getFactoryMetadata).mockResolvedValue(meta === 'pid' ? pidOnly : portOnly);
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(makeDirectConnectRubyAdapter());

      const result = await operations.attachToProcess('test-session', { ...request, stopOnEntry: false } as never);

      expect(result.success, JSON.stringify(result)).toBe(true);
    });

    it('refuses processId on a port-only language by name, before any state change (issue #895)', async () => {
      mockSession.language = DebugLanguage.JAVA;
      vi.mocked(mockDependencies.adapterRegistry.getFactoryMetadata).mockResolvedValue(portOnly);

      const result = await operations.attachToProcess('test-session', { processId: 4242 });

      expect(result.success).toBe(false);
      expect(result.error).toContain("'java' does not attach by processId");
      expect(result.error).toContain('-agentlib:jdwp');
      expect(result.error).toContain('takes: port');
      expectNoStateChange();
    });

    it('refuses processId even when a port is given beside it (no more silent drop)', async () => {
      mockSession.language = DebugLanguage.PYTHON;
      vi.mocked(mockDependencies.adapterRegistry.getFactoryMetadata).mockResolvedValue(portOnly);

      const result = await operations.attachToProcess('test-session', { processId: 4242, port: 5678 });

      expect(result.success).toBe(false);
      expect(result.error).toContain("'python' does not attach by processId");
      expectNoStateChange();
    });

    it('refuses port on a PID-only language by name', async () => {
      mockSession.language = DebugLanguage.CPP;
      vi.mocked(mockDependencies.adapterRegistry.getFactoryMetadata).mockResolvedValue(pidOnly);

      const result = await operations.attachToProcess('test-session', { port: 1234 });

      expect(result.success).toBe(false);
      expect(result.error).toContain("'cpp' does not attach by port");
      expect(result.error).toContain('CodeLLDB attaches to a local process by PID');
      expect(result.error).toContain('takes: processId');
      expectNoStateChange();
    });

    it('refuses a processId beside a remote host before any state change, even on a language that attaches by port', async () => {
      mockSession.language = DebugLanguage.JAVASCRIPT;
      vi.mocked(mockDependencies.adapterRegistry.getFactoryMetadata).mockResolvedValue(
        metadataWithModes({ launch: true, attach: 'spawn', attachBy: ['processId', 'port', 'adapterConfig'] })
      );

      const result = await operations.attachToProcess('test-session', { processId: 4242, host: '10.0.0.5' });

      expect(result.success).toBe(false);
      expect(result.error).toContain('host 10.0.0.5 is not loopback');
      expect(result.error).toContain('by host and port without processId');
      expectNoStateChange();
    });

    it('refuses a request that names neither processId nor port on a port-only language', async () => {
      mockSession.language = DebugLanguage.JAVA;
      vi.mocked(mockDependencies.adapterRegistry.getFactoryMetadata).mockResolvedValue(portOnly);

      const result = await operations.attachToProcess('test-session', {});

      expect(result.success).toBe(false);
      expect(result.error).toContain("'java' attach needs port");
      expectNoStateChange();
    });

    it('skips the gate, with a warning, when the factory declares no attachBy', async () => {
      vi.mocked(mockDependencies.adapterRegistry.getFactoryMetadata).mockResolvedValue(
        metadataWithModes({ launch: true, attach: 'direct-connect' })
      );
      const adapterStub = makeDirectConnectRubyAdapter();
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(adapterStub);
      mockProxyManager.start.mockRejectedValue(new Error('stop here'));

      await operations.attachToProcess('test-session', { processId: 7 });

      expect(mockProxyManager.start).toHaveBeenCalled();
      expect(mockDependencies.logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("'ruby' declares no modes.attachBy")
      );
    });

    it.each([
      ['pid', { processId: 4242 }, pidOnly],
      ['unknown', { port: 12345 }, portOnly],
      ['loopback', { host: '[::1]', port: 12345 }, portOnly],
      ['remote', { host: '10.0.0.5', port: 12345 }, portOnly]
    ] as const)('records attachLocality %s on the session as the attach starts', async (locality, request, metadata) => {
      vi.mocked(mockDependencies.adapterRegistry.getFactoryMetadata).mockResolvedValue(metadata);
      const adapterStub = makeDirectConnectRubyAdapter({
        transform: (cfg) => ({ request: 'attach', pid: cfg.processId, host: cfg.host, port: cfg.port })
      });
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(adapterStub);
      let atStart;
      mockProxyManager.start.mockImplementation(async () => {
        atStart = runFactsOf(mockSession, () => undefined);
      });

      await operations.attachToProcess('test-session', { ...request, stopOnEntry: false });

      expect(atStart).toMatchObject({ attached: true, targetLocality: locality });
    });
  });

  describe('adapterConfig passthrough (issue #336)', () => {
    it('attachToProcess merges adapterConfig into the config handed to transformAttachConfig', async () => {
      vi.mocked(mockDependencies.adapterRegistry.getFactoryMetadata).mockResolvedValue(
        metadataWithModes({ launch: true, attach: 'direct-connect' })
      );
      const adapterStub = makeDirectConnectRubyAdapter();
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(adapterStub);

      const result = await operations.attachToProcess('test-session', {
        host: '127.0.0.1',
        port: 12345,
        stopOnEntry: false, // verify the target without requesting a pause
        adapterConfig: {
          program: '/proc/1/root/pricer',
          initCommands: ['settings set target.exec-search-paths /proc/1/root'],
          token: 'attach-secret-must-not-be-echoed'
        }
      });

      expect(result.success).toBe(true);
      expect(JSON.stringify(result)).not.toContain('attach-secret-must-not-be-echoed');
      expect(result.data).not.toHaveProperty('attachConfig');
      const cfg = adapterStub.transformAttachConfig.mock.calls[0][0];
      expect(cfg.program).toBe('/proc/1/root/pricer');
      expect(cfg.initCommands).toEqual(['settings set target.exec-search-paths /proc/1/root']);
      expect(cfg.request).toBe('attach');
      expect(cfg.__attachMode).toBe(true);
      // The wrapper key itself must not leak into the DAP attach arguments.
      expect(cfg.adapterConfig).toBeUndefined();
      expect(mockProxyManager.start).toHaveBeenCalledWith(
        expect.objectContaining({
          attachMode: true,
          launchConfig: expect.objectContaining({ program: '/proc/1/root/pricer' })
        })
      );
    });

    it.each([true, false])('anchors on the observed stop thread with stopOnEntry=%s (#759 attach)', async stopOnEntry => {
      // CodeLLDB stops the target on attach and reports the stop before the threads are
      // listed; on Windows the first listed thread is a thread-pool worker. No
      // pause-after-attach behaviour: a C/C++-flavoured direct-connect adapter.
      mockSession.language = DebugLanguage.CPP;
      vi.mocked(mockDependencies.adapterRegistry.getFactoryMetadata).mockResolvedValue(
        metadataWithModes({ launch: true, attach: 'direct-connect' })
      );
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(
        new FakeDebugAdapter({ language: DebugLanguage.CPP }).withAttachSupport({ directConnect: true })
      );
      const setCurrentThreadId = vi.fn();
      (mockProxyManager as unknown as { setCurrentThreadId: typeof setCurrentThreadId }).setCurrentThreadId = setCurrentThreadId;
      mockProxyManager.sendDapRequest.mockImplementation(async (command: string, args?: unknown) => {
        if (command === 'threads') {
          setSessionStateForTest(mockSession, SessionState.PAUSED);
          mockSession.lastStop = { reason: 'exception', threadId: 37436, timestamp: Date.now() };
          return { success: true, body: { threads: [{ id: 5128, name: 'thread #1' }, { id: 37436, name: 'thread #2' }] } };
        }
        if (command === 'stackTrace') {
          const { threadId } = args as { threadId: number };
          // The stop thread's stack reaches the program's source; the first listed one is a worker.
          return { success: true, body: { stackFrames: threadId === 37436
            ? [{ id: 1, name: 'cob_sys_sleep', line: 0, column: 0 }, { id: 2, name: 'PAUSE_', line: 12, column: 0, source: { path: '/proj/pause.cob' } }]
            : [{ id: 3, name: 'NtWaitForWorkViaWorkerFactory', line: 0, column: 0, source: { name: '@NtWaitForWorkViaWorkerFactory' } }] } };
        }
        return {};
      });

      const result = await operations.attachToProcess('test-session', { host: '127.0.0.1', port: 12345, stopOnEntry });

      expect(result.success).toBe(true);
      // The exception arming is recorded for an attach too (issue #1032): no mode was
      // requested, and cpp's empty uncaught table is covered by the engine's own
      // abort-signal stop on POSIX only.
      expect(mockSession.run.launchExceptionFilters).toEqual({
        ids: [], beyondMode: [], noUncaughtStop: process.platform === 'win32' ? 'unavailable' : undefined
      });
      expect(setCurrentThreadId).toHaveBeenCalledWith(37436);
      // The stop thread was checked first and won; no other thread was unwound.
      expect(anchorUnwinds()).toHaveLength(1);
    });

    it('moves off a reported stop thread whose stack never reaches user code, to the first listed thread whose stack does (Windows attach break-in)', async () => {
      mockSession.language = DebugLanguage.CPP;
      vi.mocked(mockDependencies.adapterRegistry.getFactoryMetadata).mockResolvedValue(
        metadataWithModes({ launch: true, attach: 'direct-connect' })
      );
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(
        new FakeDebugAdapter({ language: DebugLanguage.CPP }).withAttachSupport({ directConnect: true })
      );
      const setCurrentThreadId = vi.fn();
      (mockProxyManager as unknown as { setCurrentThreadId: typeof setCurrentThreadId }).setCurrentThreadId = setCurrentThreadId;
      const stacks: Record<number, unknown[]> = {
        // CodeLLDB reports the attach stop on the break-in thread Windows injects: ntdll only.
        6660: [{ id: 1, name: 'DbgBreakPoint', line: 0, column: 0 }, { id: 2, name: 'DbgUiRemoteBreakin', line: 0, column: 0, source: { name: '@DbgUiRemoteBreakin' } }],
        // A worker in user code, listed first; the program's main thread, named, listed last.
        5128: [{ id: 3, name: 'worker', line: 40, column: 0, source: { path: '/proj/examples/cpp/worker.cpp' } }],
        9: [{ id: 4, name: 'Sleep', line: 0, column: 0 }, { id: 5, name: 'main', line: 20, column: 0, source: { path: '/proj/examples/cpp/pause_test.cpp' } }]
      };
      mockProxyManager.sendDapRequest.mockImplementation(async (command: string, args?: unknown) => {
        if (command === 'threads') {
          setSessionStateForTest(mockSession, SessionState.PAUSED);
          mockSession.lastStop = { reason: 'exception', threadId: 6660, description: 'Exception 0x80000003 encountered at address 0x7ffb59163ab0', timestamp: Date.now() };
          return { success: true, body: { threads: [{ id: 5128, name: 'thread #1' }, { id: 6660, name: 'thread #3' }, { id: 9, name: 'main' }] } };
        }
        if (command === 'stackTrace') {
          return { success: true, body: { stackFrames: stacks[(args as { threadId: number }).threadId] ?? [] } };
        }
        return {};
      });

      await operations.attachToProcess('test-session', { host: '127.0.0.1', port: 12345, stopOnEntry: true });

      // The reported thread first, then the one named main, before listed order.
      expect(setCurrentThreadId).toHaveBeenCalledWith(9);
      expect(mockDependencies.logger.info).toHaveBeenCalledWith(expect.stringContaining('the first thread whose stack reaches user code (the stop was reported on 6660)'));
      const unwinds = anchorUnwinds();
      expect(unwinds.map(([, args]) => (args as { threadId: number }).threadId)).toEqual([6660, 9]);
      // Each unwind carries its own short timeout, not the verify window.
      expect(unwinds.every(([, , options]) => (options as { timeoutMs: number }).timeoutMs <= 3000)).toBe(true);
    });

    it('keeps the reported stop thread when no listed thread reaches user code', async () => {
      mockSession.language = DebugLanguage.CPP;
      vi.mocked(mockDependencies.adapterRegistry.getFactoryMetadata).mockResolvedValue(
        metadataWithModes({ launch: true, attach: 'direct-connect' })
      );
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(
        new FakeDebugAdapter({ language: DebugLanguage.CPP }).withAttachSupport({ directConnect: true })
      );
      const setCurrentThreadId = vi.fn();
      (mockProxyManager as unknown as { setCurrentThreadId: typeof setCurrentThreadId }).setCurrentThreadId = setCurrentThreadId;
      mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => {
        if (command === 'threads') {
          setSessionStateForTest(mockSession, SessionState.PAUSED);
          mockSession.lastStop = { reason: 'exception', threadId: 6660, timestamp: Date.now() };
          return { success: true, body: { threads: [{ id: 5128, name: 'thread #1' }, { id: 6660, name: 'thread #3' }] } };
        }
        if (command === 'stackTrace') {
          return { success: true, body: { stackFrames: [{ id: 1, name: 'NtWaitForWorkViaWorkerFactory', line: 0, column: 0 }] } };
        }
        return {};
      });

      await operations.attachToProcess('test-session', { host: '127.0.0.1', port: 12345, stopOnEntry: true });

      expect(setCurrentThreadId).toHaveBeenCalledWith(6660);
    });

    it('anchors a thread whose frames name a source without a path when no listed stack has one (the shared verdict, #904)', async () => {
      // The JDI bridge gives a class without debug info a source name and no path;
      // CodeLLDB labels native frames '@symbol'. A name that is not such a label
      // reaches the program when the policy does not call the frame internal.
      mockSession.language = DebugLanguage.CPP;
      vi.mocked(mockDependencies.adapterRegistry.getFactoryMetadata).mockResolvedValue(
        metadataWithModes({ launch: true, attach: 'direct-connect' })
      );
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(
        new FakeDebugAdapter({ language: DebugLanguage.CPP }).withAttachSupport({ directConnect: true })
      );
      const setCurrentThreadId = vi.fn();
      (mockProxyManager as unknown as { setCurrentThreadId: typeof setCurrentThreadId }).setCurrentThreadId = setCurrentThreadId;
      const stacks: Record<number, unknown[]> = {
        6660: [{ id: 1, name: 'DbgBreakPoint', line: 0, column: 0 }, { id: 2, name: 'DbgUiRemoteBreakin', line: 0, column: 0, source: { name: '@DbgUiRemoteBreakin' } }],
        5128: [{ id: 3, name: 'worker', line: 40, column: 0, source: { name: 'worker.cpp' } }]
      };
      mockProxyManager.sendDapRequest.mockImplementation(async (command: string, args?: unknown) => {
        if (command === 'threads') {
          setSessionStateForTest(mockSession, SessionState.PAUSED);
          mockSession.lastStop = { reason: 'exception', threadId: 6660, timestamp: Date.now() };
          return { success: true, body: { threads: [{ id: 6660, name: 'thread #3' }, { id: 5128, name: 'thread #1' }] } };
        }
        if (command === 'stackTrace') {
          return { success: true, body: { stackFrames: stacks[(args as { threadId: number }).threadId] ?? [] } };
        }
        return {};
      });

      await operations.attachToProcess('test-session', { host: '127.0.0.1', port: 12345, stopOnEntry: true });

      expect(setCurrentThreadId).toHaveBeenCalledWith(5128);
    });

    it('says in note when the attach stop landed where no frame is program code (issues #904/#900)', async () => {
      mockSession.language = DebugLanguage.CPP;
      vi.mocked(mockDependencies.adapterRegistry.getFactoryMetadata).mockResolvedValue(
        metadataWithModes({ launch: true, attach: 'direct-connect' })
      );
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(
        new FakeDebugAdapter({ language: DebugLanguage.CPP }).withAttachSupport({ directConnect: true })
      );
      mockProxyManager.getCurrentThreadId.mockReturnValue(6660);
      mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => {
        if (command === 'threads') {
          setSessionStateForTest(mockSession, SessionState.PAUSED);
          mockSession.lastStop = { reason: 'exception', threadId: 6660, timestamp: Date.now() };
          return { success: true, body: { threads: [{ id: 6660, name: 'thread #3' }] } };
        }
        if (command === 'stackTrace') {
          return { success: true, body: { stackFrames: [{ id: 1, name: 'DbgBreakPoint', line: 0, column: 0 }, { id: 2, name: 'DbgUiRemoteBreakin', line: 0, column: 0, source: { name: '@DbgUiRemoteBreakin' } }] } };
        }
        return {};
      });

      const result = await operations.attachToProcess('test-session', { host: '127.0.0.1', port: 12345, stopOnEntry: true });

      expect(result.success).toBe(true);
      expect(result.data?.note).toMatch(/^No program frame is active on thread 6660: all 2 frames are internal\/runtime \(top: 'DbgBreakPoint' <unknown_source>:0\)/);
      expect(result.data?.note).toMatch(/continue_execution and trigger activity, or set a breakpoint/);
      // Landing parity (issue #982): the attach answer carries the location —
      // and the snapshot, frames-only here (sourceless stop: no locals read).
      expect(result.data?.location).toBeDefined();
      expect(Array.isArray(result.data?.snapshot?.frames)).toBe(true);
      expect(result.data?.snapshot?.locals).toBeUndefined();
    });

    it('falls back to the thread named main, else the first thread, when no stop was observed', async () => {
      mockSession.language = DebugLanguage.CPP;
      vi.mocked(mockDependencies.adapterRegistry.getFactoryMetadata).mockResolvedValue(
        metadataWithModes({ launch: true, attach: 'direct-connect' })
      );
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(
        new FakeDebugAdapter({ language: DebugLanguage.CPP }).withAttachSupport({ directConnect: true })
      );
      const setCurrentThreadId = vi.fn();
      (mockProxyManager as unknown as { setCurrentThreadId: typeof setCurrentThreadId }).setCurrentThreadId = setCurrentThreadId;
      mockProxyManager.sendDapRequest.mockImplementation(async (command: string) =>
        command === 'threads'
          ? { success: true, body: { threads: [{ id: 5128, name: 'thread #1' }, { id: 9, name: 'main' }] } }
          : {}
      );

      await operations.attachToProcess('test-session', { host: '127.0.0.1', port: 12345, stopOnEntry: true });

      expect(setCurrentThreadId).toHaveBeenCalledWith(9);
      // A running target is never unwound: without an observed stop there is no stack to read.
      expect(mockProxyManager.sendDapRequest.mock.calls.filter(([command]) => command === 'stackTrace')).toHaveLength(0);
    });

    describe('CodeLLDB lists no thread while the attached target runs (issue #1643)', () => {
      const RUNNING_NOTE = ErrorMessages.threadsUnlisted('running');
      const runningUnlisted = { success: true, body: { threads: [], [ENGINE_THREADS_UNLISTED_FIELD]: 'running' } };
      let setCurrentThreadId: Mock;

      beforeEach(() => {
        mockSession.language = DebugLanguage.CPP;
        vi.mocked(mockDependencies.adapterRegistry.getFactoryMetadata).mockResolvedValue(
          metadataWithModes({ launch: true, attach: 'direct-connect' })
        );
        vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(
          new FakeDebugAdapter({ language: DebugLanguage.CPP }).withAttachSupport({ directConnect: true })
        );
        setCurrentThreadId = vi.fn();
        (mockProxyManager as unknown as { setCurrentThreadId: Mock }).setCurrentThreadId = setCurrentThreadId;
        // The adapter answered the attach request (the worker's handshake status).
        (mockProxyManager as unknown as { startStatus: string }).startStatus = 'succeeded';
      });

      it('a PID attach with stopOnEntry: false verifies on the running verdict, reports running, and sets no thread', async () => {
        mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => (command === 'threads' ? runningUnlisted : {}));

        const result = await operations.attachToProcess('test-session', { processId: 4242, stopOnEntry: false, verifyTimeout: 1000 });

        expect(result).toMatchObject({ success: true, state: SessionState.RUNNING });
        expect(result.data?.note).toBe(RUNNING_NOTE);
        expect(setCurrentThreadId).not.toHaveBeenCalled();
        // Nothing is unwound or paused to classify the target.
        expect(mockProxyManager.sendDapRequest.mock.calls.map(([command]) => command).filter((c) => c === 'stackTrace' || c === 'pause')).toEqual([]);
        expect(JSON.stringify(result)).not.toContain('__mcpDebugger');
      });

      it('race (b): a proxy that exits after verification answered, before the presence check, fails the attach in its words', async () => {
        mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => {
          if (command === 'threads') {
            // The exit is processed right after the verdict was read.
            queueMicrotask(() => {
              mockSession.lastProxyError = 'the debug adapter exited (code=1)';
              setSessionStateForTest(mockSession, SessionState.STOPPED);
            });
            return runningUnlisted;
          }
          return {};
        });

        const result = await operations.attachToProcess('test-session', { processId: 4242, stopOnEntry: false, verifyTimeout: 1000 });

        expect(result.success).toBe(false);
        expect(result.error).toContain('the debug adapter exited (code=1)');
        expect(setCurrentThreadId).not.toHaveBeenCalled();
      });

      it('a stop that races the reading wins: the attach anchors on it, and says nothing about running', async () => {
        mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => {
          if (command === 'threads') {
            setSessionStateForTest(mockSession, SessionState.PAUSED);
            mockSession.lastStop = { reason: 'breakpoint', threadId: 7, timestamp: Date.now() };
            return runningUnlisted;
          }
          if (command === 'stackTrace') return { success: true, body: { stackFrames: [{ id: 1, name: 'main', line: 3, column: 1, source: { path: '/app/pause_test.cpp' } }] } };
          return {};
        });

        const result = await operations.attachToProcess('test-session', { processId: 4242, stopOnEntry: false, verifyTimeout: 1000 });

        expect(result).toMatchObject({ success: true, state: SessionState.PAUSED });
        expect(result.data?.note).not.toBe(RUNNING_NOTE);
        expect(JSON.stringify(result)).not.toContain('listed no threads');
      });

      it('zero threads without the verdict still fails the attach (#124/#758), acknowledged or not', async () => {
        mockProxyManager.sendDapRequest.mockResolvedValue({ success: true, body: { threads: [] } });

        const result = await operations.attachToProcess('test-session', { processId: 4242, stopOnEntry: false, verifyTimeout: 30 });

        expect(result).toMatchObject({ success: false, state: SessionState.ERROR });
        expect(result.error).toContain('debugger reported zero threads');
      });
    });

    it('reserved keys in adapterConfig cannot flip the attach request', async () => {
      // The proxy worker re-reads request/__attachMode from the merged config
      // to choose the DAP sequence AND shutdown semantics (attach must detach
      // with terminateDebuggee=false) — extras must never rewrite them.
      vi.mocked(mockDependencies.adapterRegistry.getFactoryMetadata).mockResolvedValue(
        metadataWithModes({ launch: true, attach: 'direct-connect' })
      );
      const adapterStub = makeDirectConnectRubyAdapter();
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(adapterStub);

      await operations.attachToProcess('test-session', {
        host: '127.0.0.1',
        port: 12345,
        stopOnEntry: false,
        adapterConfig: { request: 'launch', __attachMode: false, program: '/x' }
      });

      const cfg = adapterStub.transformAttachConfig.mock.calls[0][0];
      expect(cfg.request).toBe('attach');
      expect(cfg.__attachMode).toBe(true);
      expect(cfg.program).toBe('/x');
    });

    it('strips request/__attachMode from launch-path adapterLaunchConfig too', async () => {
      const adapterStub = new FakeDebugAdapter({
        language: DebugLanguage.RUBY,
        resolveExecutablePath: async () => 'ruby',
        buildAdapterCommand: () => ({ command: 'rdbg', args: [] }),
        // Declared but answering "no": not the same as never being asked.
        supportsAttach: () => false
      });
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(adapterStub);

      await internals(operations).proxyLauncher.start(mockSession, {
        scriptPath: 'script.rb',
        dapLaunchArgs: {},
        adapterLaunchConfig: { request: 'attach', __attachMode: true, foo: 1 }
      });

      // The launcher merges the caller's adapter extras into the generic config,
      // so the recorded argument carries keys GenericLaunchConfig does not name.
      const cfg = adapterStub.transformLaunchConfig.mock.calls[0][0] as Record<string, unknown>;
      expect(cfg.foo).toBe(1);
      expect(cfg.request).not.toBe('attach');
      expect(cfg.__attachMode).toBeUndefined();
      expect(mockProxyManager.start).toHaveBeenCalledWith(
        expect.objectContaining({ attachMode: false })
      );
    });
  });

  describe('dropped adapterConfig keys warning (issue #450)', () => {
    function makeDirectConnectAdapter(
      transform: (cfg: GenericAttachConfig) => LanguageSpecificAttachConfig,
      supportedAttachKeys?: readonly string[]
    ) {
      return makeDirectConnectRubyAdapter({ transform, supportedAttachKeys });
    }

    beforeEach(() => {
      vi.mocked(mockDependencies.adapterRegistry.getFactoryMetadata).mockResolvedValue(
        metadataWithModes({ launch: true, attach: 'direct-connect' })
      );
    });

    it('surfaces adapterConfig keys the attach transform dropped in data.warning', async () => {
      const adapterStub = makeDirectConnectAdapter((cfg) => ({
        request: 'attach',
        keepMe: (cfg as Record<string, unknown>).keepMe
      }));
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(adapterStub);

      const result = await operations.attachToProcess('test-session', {
        host: '127.0.0.1',
        port: 12345,
        stopOnEntry: false,
        adapterConfig: { localRoot: 'C:\\work\\app', remoteRoot: '/app', keepMe: 1 }
      });

      expect(result.success).toBe(true);
      const warning = result.data?.warning;
      expect(warning).toContain('localRoot');
      expect(warning).toContain('remoteRoot');
      expect(warning).not.toContain('keepMe');
      expect(mockDependencies.logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('localRoot')
      );
    });

    it('does not report a key the adapter declares it consumes, even though the transform did not echo it (#759)', async () => {
      // The COBOL transform turns `sources`/`manifestDirs` into a manifest regeneration
      // and a private shim block: used, absent from the attach request, not dropped.
      const adapterStub = makeDirectConnectAdapter((cfg) => {
        const { sources: _sources, manifestDirs: _dirs, ...rest } = cfg as GenericAttachConfig & { sources?: string[]; manifestDirs?: string[] };
        void _sources; void _dirs;
        return rest;
      });
      adapterStub.supportedAttachKeys = ['program', 'sources', 'manifestDirs'];
      adapterStub.consumedAttachKeys = ['sources', 'manifestDirs'];
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(adapterStub);

      const result = await operations.attachToProcess('test-session', {
        host: '127.0.0.1',
        port: 12345,
        stopOnEntry: false,
        adapterConfig: { sources: ['/proj/src/payroll.cob'], manifestDirs: ['/proj/m'] }
      });

      expect(result.success).toBe(true);
      expect(result.data?.warning).toBeUndefined();
      expect(mockSession.run.attachDroppedConfigKeys).toBeUndefined();
    });

    it('does not report adapterConfig.processId as ignored when the adapter consumes it into pid (issue #903)', async () => {
      // The C/C++, COBOL and JavaScript transforms use processId without echoing
      // it (CodeLLDB's `pid`, the inspector activation); their consumedAttachKeys
      // say so, and the attach warning must not call the key ignored.
      const adapterStub = makeDirectConnectAdapter((cfg) => {
        const { processId, ...rest } = cfg;
        return { ...rest, pid: Number(processId) };
      });
      adapterStub.supportedAttachKeys = ['processId', 'pid', 'program'];
      adapterStub.consumedAttachKeys = ['processId'];
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(adapterStub);

      const result = await operations.attachToProcess('test-session', {
        host: '127.0.0.1',
        port: 12345,
        stopOnEntry: false,
        adapterConfig: { processId: 4242 }
      });

      expect(result.success).toBe(true);
      expect(result.data?.warning).toBeUndefined();
      expect(mockSession.run.attachDroppedConfigKeys).toBeUndefined();
    });

    it('never suggests a key for itself when a supported key really was dropped', async () => {
      const adapterStub = makeDirectConnectAdapter((cfg) => {
        const { manifestDirs: _dirs, ...rest } = cfg as GenericAttachConfig & { manifestDirs?: string[] };
        void _dirs;
        return rest;
      });
      adapterStub.supportedAttachKeys = ['program', 'manifestDirs'];
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(adapterStub);

      const result = await operations.attachToProcess('test-session', {
        host: '127.0.0.1',
        port: 12345,
        stopOnEntry: false,
        adapterConfig: { manifestDirs: ['/proj/m'] }
      });

      expect(result.data?.warning).toContain('manifestDirs');
      expect(result.data?.warning).not.toContain('did you mean manifestDirs');
    });

    it('emits no warning when the transform preserves every adapterConfig key', async () => {
      const adapterStub = makeDirectConnectAdapter((cfg) => cfg);
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(adapterStub);

      const result = await operations.attachToProcess('test-session', {
        host: '127.0.0.1',
        port: 12345,
        stopOnEntry: false,
        adapterConfig: { pathMappings: [{ localRoot: 'C:\\x', remoteRoot: '/app' }] }
      });

      expect(result.success).toBe(true);
      expect(result.data?.warning).toBeUndefined();
    });

    it('ignores dropped top-level attach params — only adapterConfig keys are the caller contract', async () => {
      // host/port legitimately vanish into normalized shapes (e.g. debugpy's
      // connect.*) — no warning unless the caller's adapterConfig lost keys.
      const adapterStub = makeDirectConnectAdapter(() => ({
        request: 'attach',
        connect: { host: '127.0.0.1', port: 12345 }
      }));
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(adapterStub);

      const result = await operations.attachToProcess('test-session', {
        host: '127.0.0.1',
        port: 12345,
        stopOnEntry: false
      });

      expect(result.success).toBe(true);
      expect(result.data?.warning).toBeUndefined();
    });

    it('forwards keys outside supportedAttachKeys with a did-you-mean warning (issue #466)', async () => {
      const adapterStub = makeDirectConnectAdapter(
        (cfg) => cfg,
        ['pathMappings', 'justMyCode']
      );
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(adapterStub);

      const result = await operations.attachToProcess('test-session', {
        host: '127.0.0.1',
        port: 12345,
        stopOnEntry: false,
        adapterConfig: { pathMapping: [{ localRoot: 'C:\\x', remoteRoot: '/app' }] }
      });

      expect(result.success).toBe(true);
      const warning = result.data?.warning;
      expect(warning).toContain('not recognized by mcp-debugger were forwarded to the ruby adapter as-is');
      expect(warning).toContain('pathMapping (did you mean pathMappings?)');
      expect(warning).not.toContain('were ignored');

      // Forwarded means forwarded: the typo'd key must still reach the DAP
      // attach config handed to the proxy.
      const proxyConfig = mockProxyManager.start.mock.calls[0][0];
      expect(proxyConfig.launchConfig).toHaveProperty('pathMapping');
    });

    it('names a key the transform pins to its own value as ignored, never as forwarded as-is (issue #1537)', async () => {
      // Go's attach pins mode: 'local', type and request: the caller's value
      // never reaches the adapter, whatever the key is called.
      const adapterStub = makeDirectConnectAdapter(
        (cfg) => ({ ...cfg, request: 'attach', type: 'go', mode: 'local' }),
        ['pathMappings']
      );
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(adapterStub);

      const result = await operations.attachToProcess('test-session', {
        host: '127.0.0.1',
        port: 12345,
        stopOnEntry: false,
        adapterConfig: { mode: 'remote', type: 'lldb', extra: 1 }
      });

      expect(result.success).toBe(true);
      const warning = result.data?.warning ?? '';
      expect(warning).toMatch(/were ignored: mode, type/);
      expect(warning).toMatch(/forwarded to the ruby adapter as-is: extra$/m);
      const proxyConfig = mockProxyManager.start.mock.calls[0][0];
      expect(proxyConfig.launchConfig).toMatchObject({ mode: 'local', type: 'go', extra: 1 });
    });

    it('still warns "ignored" for a listed key the transform drops (union with #450)', async () => {
      const adapterStub = makeDirectConnectAdapter(
        (cfg) => ({ request: 'attach', keepMe: (cfg as Record<string, unknown>).keepMe }),
        ['keepMe', 'alsoSupported']
      );
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(adapterStub);

      const result = await operations.attachToProcess('test-session', {
        host: '127.0.0.1',
        port: 12345,
        stopOnEntry: false,
        adapterConfig: { keepMe: 1, alsoSupported: 2 }
      });

      expect(result.success).toBe(true);
      const warning = result.data?.warning;
      expect(warning).toContain('were ignored: alsoSupported');
      expect(warning).not.toContain('keepMe');
    });

    it('reports dropped and forwarded-unrecognized keys in one combined warning', async () => {
      const adapterStub = makeDirectConnectAdapter(
        (cfg) => {
          const c = cfg as Record<string, unknown>;
          return { request: 'attach', keepMe: c.keepMe, mystery: c.mystery };
        },
        ['keepMe']
      );
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(adapterStub);

      const result = await operations.attachToProcess('test-session', {
        host: '127.0.0.1',
        port: 12345,
        stopOnEntry: false,
        adapterConfig: { keepMe: 1, mystery: 2, localRoot: 'C:\\x' }
      });

      expect(result.success).toBe(true);
      const warning = result.data?.warning ?? '';
      expect(warning).toContain('were ignored: localRoot');
      expect(warning).toContain('forwarded to the ruby adapter as-is: mystery');
      expect(warning.indexOf('; ')).toBeGreaterThan(0);
      expect(warning).not.toContain('keepMe');
    });

    it('joins the adapter attach-transform notes into data.warning ahead of the dropped-keys sentence, never into message (issue #908)', async () => {
      const adapterStub = makeDirectConnectAdapter(() => ({ request: 'attach' }));
      Object.assign(adapterStub, {
        consumeLaunchConfigDiagnostics: vi.fn(() => [
          { key: 'port', message: 'attaching to ws://127.0.0.1:12345/ws — a host:port only works for a VM started with --disable-service-auth-codes; otherwise pass the full vmServiceUri with its token' },
          { key: 'deviceId', message: 'ignored: only Flutter runners use deviceId (this attach uses dart)' }
        ])
      });
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(adapterStub);

      const result = await operations.attachToProcess('test-session', {
        host: '127.0.0.1',
        port: 12345,
        stopOnEntry: false,
        adapterConfig: { localRoot: 'C:\\x' }
      });

      expect(result.success).toBe(true);
      const warning = result.data?.warning ?? '';
      expect(warning).toContain('port: attaching to ws://127.0.0.1:12345/ws');
      expect(warning).toContain('deviceId: ignored: only Flutter runners use deviceId');
      expect(warning.indexOf('port: attaching')).toBeLessThan(warning.indexOf('were ignored: localRoot'));
      expect(result.data?.message).toBe('Attached to process at 127.0.0.1:12345');
      expect(mockSession.run.attachTransformNotices).toBeUndefined();
    });

    it('does not leak the adapter attach-transform notes into a later attach on the same session (issue #908)', async () => {
      const noted = makeDirectConnectAdapter((cfg) => cfg);
      Object.assign(noted, { consumeLaunchConfigDiagnostics: vi.fn(() => [{ key: 'port', message: 'attaching to ws://127.0.0.1:12345/ws' }]) });
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(noted);
      const first = await operations.attachToProcess('test-session', { host: '127.0.0.1', port: 12345, stopOnEntry: false });
      expect(first.data?.warning).toContain('port: attaching to');

      mockSession.proxyManager = undefined;
      setSessionStateForTest(mockSession, SessionState.CREATED);
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(makeDirectConnectAdapter((cfg) => cfg));

      const second = await operations.attachToProcess('test-session', { host: '127.0.0.1', port: 12345, stopOnEntry: false });
      expect(second.data?.warning).toBeUndefined();
    });

    it('does not leak a stale warning into a later attach on the same session', async () => {
      const dropAll = makeDirectConnectAdapter(() => ({ request: 'attach' }));
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(dropAll);

      const first = await operations.attachToProcess('test-session', {
        host: '127.0.0.1',
        port: 12345,
        stopOnEntry: false,
        adapterConfig: { localRoot: 'C:\\x' }
      });
      expect(first.data?.warning).toContain('localRoot');

      // Simulate detach + re-attach with a clean adapterConfig
      mockSession.proxyManager = undefined;
      setSessionStateForTest(mockSession, SessionState.CREATED);
      const identity = makeDirectConnectAdapter((cfg) => cfg);
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(identity);

      const second = await operations.attachToProcess('test-session', {
        host: '127.0.0.1',
        port: 12345,
        stopOnEntry: false
      });
      expect(second.data?.warning).toBeUndefined();
    });
  });

  describe('attach readiness in both pause modes (issue #758)', () => {
    beforeEach(() => {
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(makeDirectConnectRubyAdapter());
    });

    it.each([false, true, undefined])('waits for threads with stopOnEntry=%s', async stopOnEntry => {
      vi.useFakeTimers();
      let release!: (value: { body: { threads: Array<{ id: number; name: string }> } }) => void;
      const discovery = new Promise<{ body: { threads: Array<{ id: number; name: string }> } }>(resolve => { release = resolve; });
      mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => {
        if (command === 'threads') return discovery;
        if (command === 'pause') throw new Error('already stopped');
        return {};
      });
      let settled = false;
      const attach = operations.attachToProcess('test-session', { port: 12345, stopOnEntry, verifyTimeout: 1000 })
        .then(result => { settled = true; return result; });
      await vi.advanceTimersByTimeAsync(0);
      expect(mockProxyManager.sendDapRequest).toHaveBeenCalledWith(
        'threads', {}, expect.objectContaining({ timeoutMs: expect.any(Number) })
      );
      expect(settled).toBe(false);
      expect(mockSession.state).toBe(SessionState.INITIALIZING);
      release({ body: { threads: [{ id: 0, name: 'main' }] } });
      expect((await attach).success).toBe(true);
      expect(mockProxyManager.setCurrentThreadId).toHaveBeenCalledWith(0);
      expect(mockProxyManager.sendDapRequest.mock.calls.some(([command]) => command === 'pause')).toBe(stopOnEntry !== false);
    });

    it.each([false, true])('honors verification timeout with stopOnEntry=%s', async stopOnEntry => {
      mockProxyManager.sendDapRequest.mockResolvedValue({ body: { threads: [] } });
      const result = await operations.attachToProcess('test-session', { port: 12345, stopOnEntry, verifyTimeout: 30 });
      expect(result).toMatchObject({ success: false, state: SessionState.ERROR });
      expect(result.error).toContain('zero threads');
      expect(mockProxyManager.stop).toHaveBeenCalled();
      expect(mockProxyManager.sendDapRequest.mock.calls.every(([command]) => command === 'threads')).toBe(true);
      for (const [, , options] of mockProxyManager.sendDapRequest.mock.calls) {
        expect(options.timeoutMs).toBeGreaterThan(0);
        expect(options.timeoutMs).toBeLessThanOrEqual(30);
      }
    });

    it.each([false, true])('reports adapter death during verification with stopOnEntry=%s', async stopOnEntry => {
      mockProxyManager.sendDapRequest.mockImplementation(async () => {
        const verificationErrorHandler = mockProxyManager.on.mock.calls.filter(([event]) => event === 'error').at(-1)![1];
        verificationErrorHandler(new Error('target connection rejected'));
        throw new Error('Proxy not initialized');
      });
      const result = await operations.attachToProcess('test-session', { port: 12345, stopOnEntry, verifyTimeout: 1000 });
      expect(result.success).toBe(false);
      expect(result.error).toContain('target connection rejected');
      expect(result.error).not.toContain('Proxy not initialized');
      expect(mockProxyManager.stop).toHaveBeenCalled();
    });

    it.each(['threads', 'setBreakpoints'])('preserves a breakpoint stop arriving during %s', async stopDuring => {
      mockSession.breakpoints.set('bp', { id: 'bp', file: '/app.js', line: 1, verified: false });
      mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => {
        if (command === stopDuring) {
          setSessionStateForTest(mockSession, SessionState.PAUSED);
          mockSession.lastStop = { reason: 'breakpoint', threadId: 7, timestamp: Date.now() };
        }
        if (command === 'stackTrace') return { body: { stackFrames: [{ id: 1, name: 'main', line: 1, column: 1, source: { path: '/app.js' } }] } };
        return { body: { threads: [{ id: 1, name: 'main' }], breakpoints: [] } };
      });
      const result = await operations.attachToProcess('test-session', { port: 12345, stopOnEntry: false });
      expect(result).toMatchObject({ success: true, state: SessionState.PAUSED });
      expect(mockSession.lastStop?.reason).toBe('breakpoint');
      if (stopDuring === 'threads') expect(mockProxyManager.setCurrentThreadId).toHaveBeenCalledWith(7);
      expect(mockProxyManager.sendDapRequest.mock.calls.some(([command]) => command === 'pause')).toBe(false);
    });

    it.each(['threads', 'stackTrace', 'setBreakpoints'])('does not revive a target that terminates during %s', async endDuring => {
      mockSession.breakpoints.set('bp', { id: 'bp', file: '/app.js', line: 1, verified: false });
      mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => {
        if (endDuring === 'stackTrace' && command === 'threads') {
          setSessionStateForTest(mockSession, SessionState.PAUSED);
          mockSession.lastStop = { reason: 'breakpoint', threadId: 1, timestamp: Date.now() };
        }
        if (command === endDuring) setSessionStateForTest(mockSession, SessionState.STOPPED);
        return { body: { threads: [{ id: 1, name: 'main' }], breakpoints: [] } };
      });
      const result = await operations.attachToProcess('test-session', { port: 12345, stopOnEntry: false });
      expect(result).toMatchObject({ success: false, state: SessionState.STOPPED });
      expect(mockSession.state).toBe(SessionState.STOPPED);
      expect(mockProxyManager.stop).toHaveBeenCalled();
    });
  });

  describe('post-attach breakpoint re-sync (issue #500)', () => {
    beforeEach(() => {
      vi.mocked(mockDependencies.adapterRegistry.getFactoryMetadata).mockResolvedValue(
        metadataWithModes({ launch: true, attach: 'direct-connect' })
      );
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(makeDirectConnectRubyAdapter());
    });

    it('re-sends every queued breakpoint file with forceFreshEcho after a successful attach', async () => {
      mockSession.breakpoints.set('bp-1', { id: 'bp-1', file: '/abs/app.js', line: 11, verified: false });
      mockSession.breakpoints.set('bp-2', { id: 'bp-2', file: '/abs/app.js', line: 22, verified: false });
      mockSession.breakpoints.set('bp-3', { id: 'bp-3', file: '/abs/lib.js', line: 5, verified: false });

      const result = await operations.attachToProcess('test-session', {
        host: '127.0.0.1',
        port: 12345,
        stopOnEntry: false
      });
      expect(result.success).toBe(true);

      const sbCalls = mockProxyManager.sendDapRequest.mock.calls.filter(
        (c: unknown[]) => c[0] === 'setBreakpoints'
      );
      expect(sbCalls).toHaveLength(2);
      // `mock.calls` of a bare vi.fn is `any[][]`, so naming the argument shape
      // here is an annotation on an `any`, not an assertion.
      type SetBreakpointsArgs = { source: { path: string }; breakpoints: unknown[]; __mcpForceFreshEcho?: boolean };
      const byPath = Object.fromEntries(
        sbCalls.map((c): [string, SetBreakpointsArgs] => {
          const args: SetBreakpointsArgs = c[1];
          return [args.source.path, args];
        })
      );
      expect(byPath['/abs/app.js'].breakpoints).toHaveLength(2);
      expect(byPath['/abs/lib.js'].breakpoints).toHaveLength(1);
      // The reserved key asks a child-mirroring proxy for an authoritative
      // echo even when js-debug diffs the re-send to a no-op (issue #500).
      expect(byPath['/abs/app.js'].__mcpForceFreshEcho).toBe(true);
      expect(byPath['/abs/lib.js'].__mcpForceFreshEcho).toBe(true);
    });

    it('a failing re-sync does not fail the attach', async () => {
      mockSession.breakpoints.set('bp-1', { id: 'bp-1', file: '/abs/app.js', line: 11, verified: false });
      mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => {
        if (command === 'setBreakpoints') {
          throw new Error('adapter rejected setBreakpoints');
        }
        return { body: { threads: [{ id: 1, name: 'main' }] } };
      });

      const result = await operations.attachToProcess('test-session', {
        host: '127.0.0.1',
        port: 12345,
        stopOnEntry: false
      });
      expect(result.success).toBe(true);
      // A plain rejection is a transport failure: reported, records untouched (issue #754).
      expect(result.data?.warning).toContain('The re-send of the breakpoints for app.js failed: adapter rejected setBreakpoints');
      expect(mockSession.breakpoints.get('bp-1')!.message).toBeUndefined();
    });

    it('a refused re-sync puts the adapter\'s answer in the attach result and on the unverified records, one sentence per answer (issue #754)', async () => {
      mockSession.breakpoints.set('bp-1', { id: 'bp-1', file: '/abs/app.js', line: 11, verified: false });
      mockSession.breakpoints.set('bp-2', { id: 'bp-2', file: '/abs/app.js', line: 22, verified: false });
      mockSession.breakpoints.set('bp-3', { id: 'bp-3', file: '/abs/lib.js', line: 5, verified: false });
      mockProxyManager.sendDapRequest.mockImplementation(async (command: string) => {
        if (command === 'setBreakpoints') {
          throw new DapResponseError({ seq: 1, type: 'response', request_seq: 1, success: false, command, message: '/abs/app.js is not available' });
        }
        return { body: { threads: [{ id: 1, name: 'main' }] } };
      });

      const result = await operations.attachToProcess('test-session', {
        host: '127.0.0.1',
        port: 12345,
        stopOnEntry: false
      });

      expect(result.success).toBe(true);
      // Files refused with the same words share one sentence. The hint is the
      // one a Ruby attach has always carried for this refusal: this harness's
      // store is a mock that used to swallow the write that says "attached",
      // so the test never saw it; the run record is written directly.
      expect(result.data?.warning).toBe(
        'The debugger refused the re-send of the breakpoints for app.js, lib.js: /abs/app.js is not available; ' +
        "Hint: attach sessions send breakpoint paths to the remote debugger verbatim; the path must be valid on the debug target's filesystem. " +
        'Use target-side paths, or pass localfsMap in the attach config to map local paths to remote ones.'
      );
      for (const id of ['bp-1', 'bp-2', 'bp-3']) {
        expect(mockSession.breakpoints.get(id)).toMatchObject({
          verified: false, message: '/abs/app.js is not available', messageOrigin: 'refusal'
        });
      }
    });

    it('sends no re-sync traffic when no breakpoints are queued', async () => {
      const result = await operations.attachToProcess('test-session', {
        host: '127.0.0.1',
        port: 12345,
        stopOnEntry: false
      });
      expect(result.success).toBe(true);
      const sbCalls = mockProxyManager.sendDapRequest.mock.calls.filter(
        (c: unknown[]) => c[0] === 'setBreakpoints'
      );
      expect(sbCalls).toHaveLength(0);
    });
  });

  it('appends an attach hint when launch executable resolution fails on an attach-capable adapter', async () => {
    const adapterStub = new FakeDebugAdapter({
      language: DebugLanguage.RUBY,
      resolveExecutablePath: async () => {
        throw new Error('ruby not found');
      }
    }).withAttachSupport();
    vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(adapterStub);

    await expect(
      internals(operations).proxyLauncher.start(mockSession, { scriptPath: 'script.rb' })
    ).rejects.toThrow(/attach_to_process/);
  });

  it('omits the attach hint when the adapter has no attach support', async () => {
    mockSession.language = DebugLanguage.GO;
    const adapterStub = new FakeDebugAdapter({
      language: DebugLanguage.GO,
      resolveExecutablePath: async () => {
        throw new Error('go not found');
      }
    });
    vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(adapterStub);

    const failure = await internals(operations).proxyLauncher
      .start(mockSession, { scriptPath: 'main.go' })
      .then(
        () => {
          throw new Error('expected ProxyLauncher.start to reject');
        },
        (err: unknown) => err
      );

    expect(failure).toBeInstanceOf(DebugSessionCreationError);
    expect((failure as Error).message).not.toContain('attach_to_process');
  });

  describe('what the attach left in its target (issue #1261)', () => {
    function adapterLeaving() {
      const footprint: AttachFootprint = {
        field: 'inspector',
        atAttach: 'signalled: an inspector answers on 127.0.0.1:9229 now; this server leaves it open when this session ends',
        atEnd: vi.fn(async () => 'listening')
      };
      const adapter = Object.assign(makeDirectConnectRubyAdapter(), { consumeAttachFootprint: vi.fn(() => footprint) });
      return { adapter, footprint };
    }

    it('the attach answer carries it, and the session layer observes nothing', async () => {
      const { adapter, footprint } = adapterLeaving();
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(adapter);

      const result = await operations.attachToProcess('test-session', { port: 12345, stopOnEntry: false });

      expect(result.success).toBe(true);
      expect(result.data?.attachFootprint).toBe(footprint);
      expect(footprint.atEnd).not.toHaveBeenCalled();
    });

    it('a failed attach carries what it left before it failed', async () => {
      const { adapter, footprint } = adapterLeaving();
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(adapter);
      mockProxyManager.sendDapRequest.mockResolvedValue({ body: { threads: [] } });

      const result = await operations.attachToProcess('test-session', { port: 12345, stopOnEntry: false, verifyTimeout: 30 });

      expect(result).toMatchObject({ success: false, state: SessionState.ERROR });
      expect(result.data?.attachFootprint).toBe(footprint);
    });

    // The review's construction, through the launcher: an activation that signalled and then failed throws from the
    // attach transform, and the footprint the adapter left must still reach the failed answer.
    it('a transform that fails after it left a footprint still hands it to the failed attach answer', async () => {
      const { adapter, footprint } = adapterLeaving();
      Object.assign(adapter, {
        transformAttachConfig: vi.fn(async () => { throw new Error('JavaScript attach: PID 4242 was signalled to open its inspector, but none appeared'); })
      });
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(adapter);

      const result = await operations.attachToProcess('test-session', { processId: 4242, stopOnEntry: false });

      expect(result).toMatchObject({ success: false });
      expect(result.error).toMatch(/was signalled to open its inspector/);
      expect(adapter.consumeAttachFootprint).toHaveBeenCalledTimes(1);
      expect(result.data?.attachFootprint).toBe(footprint);
    });

    it.each([false, true])('a detach (terminateProcess %s) carries it for the answer to word', async (terminateProcess) => {
      const { adapter, footprint } = adapterLeaving();
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(adapter);
      expect((await operations.attachToProcess('test-session', { port: 12345, stopOnEntry: false })).success).toBe(true);

      const detached = await operations.detachFromProcess('test-session', terminateProcess);

      expect(detached.success).toBe(true);
      expect(detached.data?.attachFootprint).toBe(footprint);
      expect(footprint.atEnd).not.toHaveBeenCalled();
    });

    it('an attach that left nothing carries nothing', async () => {
      vi.mocked(mockDependencies.adapterRegistry.create).mockResolvedValue(makeDirectConnectRubyAdapter());
      const result = await operations.attachToProcess('test-session', { port: 12345, stopOnEntry: false });
      expect(result.success).toBe(true);
      expect(result.data).not.toHaveProperty('attachFootprint');
      expect((await operations.detachFromProcess('test-session')).data).not.toHaveProperty('attachFootprint');
    });
  });
});
