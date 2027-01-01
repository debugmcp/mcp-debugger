/**
 * Parity test for issue #435: list_supported_languages (the server) and
 * `mcp-debugger doctor` must report identical per-language launch/attach
 * availability for the same registry state. Both now consume the shared
 * probeLanguageEntry — this test is the fence that keeps them from drifting
 * back into hand-mirrored loops.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Server } from '@modelcontextprotocol/server';
import type { AdapterMetadata, IAdapterFactory, IAdapterRegistry } from '@debugmcp/shared';
import { DebugMcpServer } from '../../../../src/server.js';
import { AdapterLoader } from '../../../../src/adapters/adapter-loader.js';
import { SessionManager } from '../../../../src/session/session-manager.js';
import { createProductionDependencies } from '../../../../src/container/dependencies.js';
import { diagnose, type DiagnoseDeps } from '../../../../src/cli/commands/doctor/diagnose.js';
import {
  createMockEnvironment,
  createMockFileSystem
} from '../../../test-utils/helpers/test-dependencies.js';
import { createMockAdapterRegistry } from '../../../test-utils/mocks/mock-adapter-registry.js';
import {
  createMockDependencies,
  createMockServer,
  createMockSessionManager,
  getToolHandlers,
  createDebugServerWithFacade
} from './server-test-helpers.js';

vi.mock('@modelcontextprotocol/server', async () =>
  (await import('../../../test-utils/mocks/sdk-server-module.js')).sdkServerModuleMock());
vi.mock('@modelcontextprotocol/server/stdio');
vi.mock('../../../../src/session/session-manager.js');
vi.mock('../../../../src/container/dependencies.js');

/**
 * One registry covering every availability shape at once:
 * - python: valid toolchain, direct-connect attach
 * - go: invalid toolchain, PID attach requires Delve
 * - ruby: validate() throws (fail-open territory), direct-connect
 * - java: valid with warnings, spawn attach, metadata attach differs from entry
 * - dotnet: not installed
 * - mock: disabled via DEBUG_MCP_DISABLE_LANGUAGES
 */
function buildSharedRegistry(): IAdapterRegistry {
  const entries = [
    { name: 'python', packageName: '@debugmcp/adapter-python', installed: true, attach: 'direct-connect' as const },
    { name: 'go', packageName: '@debugmcp/adapter-go', installed: true, attach: 'spawn' as const, attachBy: ['processId'] as const },
    { name: 'ruby', packageName: '@debugmcp/adapter-ruby', installed: true, attach: 'direct-connect' as const },
    { name: 'java', packageName: '@debugmcp/adapter-java', installed: true, attach: 'none' as const },
    { name: 'dotnet', packageName: '@debugmcp/adapter-dotnet', installed: false, attach: 'spawn' as const },
    { name: 'mock', packageName: '@debugmcp/adapter-mock', installed: true, attach: 'none' as const }
  ];

  // Deliberately partial factories: the availability probe reads only validate and
  // getMetadata's modes, and a full IAdapterFactory would bury the scenario table
  // above. The two members it does read are typed against the real signatures.
  type ProbeFactory = Pick<IAdapterFactory, 'validate'> & {
    getMetadata: () => Pick<AdapterMetadata, 'modes'>;
  };
  const factories: Record<string, ProbeFactory> = {
    python: {
      validate: async () => ({ valid: true, errors: [], warnings: [], details: {} }),
      getMetadata: () => ({ modes: { launch: true, attach: 'direct-connect' } })
    },
    go: {
      validate: async () => ({ valid: false, errors: ['Delve not found.'], warnings: [] }),
      getMetadata: () => ({ modes: { launch: true, attach: 'spawn', attachBy: ['processId'] } })
    },
    ruby: {
      validate: async () => {
        throw new Error('probe exploded');
      },
      getMetadata: () => ({ modes: { launch: true, attach: 'direct-connect' } })
    },
    java: {
      validate: async () => ({ valid: true, errors: [], warnings: ['JDK below 21'], details: {} }),
      // Metadata says spawn even though the entry says none — metadata must win in both paths
      getMetadata: () => ({ modes: { launch: true, attach: 'spawn' } })
    }
  };

  const factoryFor = (language: string) => factories[language] as IAdapterFactory | undefined;
  const installed = entries.filter((e) => e.installed).map((e) => e.name);

  const registry = createMockAdapterRegistry();
  vi.mocked(registry.listLanguages).mockResolvedValue(installed);
  vi.mocked(registry.getSupportedLanguages).mockReturnValue(installed);
  vi.mocked(registry.listAvailableAdapters).mockResolvedValue(entries);
  vi.mocked(registry.getFactory).mockImplementation(async (language) => factoryFor(language));
  // The production AdapterRegistry always offers getFactoryResult, and the
  // probe prefers it — the parity fence must exercise the branch production
  // actually runs, not only the legacy getFactory fallback.
  registry.getFactoryResult = vi.fn(async (language: string) => {
    const factory = factoryFor(language);
    return factory ? { factory } : {};
  });
  vi.mocked(registry.isLanguageSupported).mockReturnValue(true);
  return registry;
}

describe('doctor / list_supported_languages availability parity (issue #435)', () => {
  let mockServer: ReturnType<typeof createMockServer>;

  beforeEach(() => {
    vi.stubEnv('DEBUG_MCP_DISABLE_LANGUAGES', 'mock');

    const mockDependencies = createMockDependencies();
    vi.mocked(createProductionDependencies).mockReturnValue(mockDependencies);

    mockServer = createMockServer();
    vi.mocked(Server).mockImplementation(function () {
      return mockServer as never;
    });

    // The server reads the registry off the (mocked) SessionManager, never
    // off the dependency bag, so it is handed to the session-manager double.
    const registry = buildSharedRegistry();
    const mockSessionManager = createMockSessionManager(registry);
    vi.mocked(SessionManager).mockImplementation(function () {
      return mockSessionManager as never;
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  it('reports identical per-language modes from both paths against the same registry', async () => {
    // Server path
    createDebugServerWithFacade();
    const { callToolHandler } = getToolHandlers(mockServer);
    const serverResult = await callToolHandler({
      method: 'tools/call',
      params: { name: 'list_supported_languages', arguments: {} }
    });
    const serverPayload = JSON.parse(serverResult.content[0].text);
    const serverModes = new Map<string, unknown>(
      serverPayload.available.map((a: { language: string; modes: unknown }) => [a.language, a.modes])
    );

    // Doctor path, against a fresh identical registry (no shared validation cache)
    const fileSystem = createMockFileSystem();
    vi.mocked(fileSystem.readFile).mockRejectedValue(new Error('ENOENT'));
    vi.mocked(fileSystem.stat).mockRejectedValue(new Error('ENOENT'));
    vi.mocked(fileSystem.readdir).mockRejectedValue(new Error('ENOENT'));
    const doctorDeps: DiagnoseDeps = {
      registry: buildSharedRegistry(),
      environment: createMockEnvironment(),
      fileSystem,
      env: { DEBUG_MCP_DISABLE_LANGUAGES: 'mock' },
      platform: 'linux',
      timeoutMs: 5000,
      version: '0.0.0-test'
    };
    const report = await diagnose([], doctorDeps);
    const doctorModes = new Map(report.languages.map((l) => [l.language, l.modes]));

    expect([...doctorModes.keys()].sort()).toEqual([...serverModes.keys()].sort());
    for (const [language, modes] of serverModes) {
      expect(doctorModes.get(language), `modes for ${language}`).toEqual(modes);
    }
    // Sanity: the fixture really exercised the interesting shapes
    expect((serverModes.get('java') as { attach: { supported: boolean } }).attach.supported).toBe(true); // metadata attach won
    expect((serverModes.get('ruby') as { launch: { available: boolean } }).launch.available).toBe(true); // fail-open
    expect((serverModes.get('go') as { launch: { available: boolean } }).launch.available).toBe(false);
  });

  it('preserves modes.attach.by parity for disabled and uninstalled adapters from the known-adapters list (issue #1133)', async () => {
    vi.stubEnv('DEBUG_MCP_DISABLE_LANGUAGES', 'cpp');

    // Use the real AdapterLoader known-adapters list (cpp installed + disabled;
    // every other adapter uninstalled) so no factory is loaded and both callers
    // must forward the manifest's static attachBy declaration to the shared probe.
    const loader = new AdapterLoader(undefined, undefined, {
      isInstalled: async (packageName) => packageName === '@debugmcp/adapter-cpp'
    });
    const knownEntries = await loader.listAvailableAdapters();

    const makeKnownRegistry = (): IAdapterRegistry => {
      const installed = knownEntries.filter((e) => e.installed).map((e) => e.name);
      const registry = createMockAdapterRegistry();
      vi.mocked(registry.listLanguages).mockResolvedValue(installed);
      vi.mocked(registry.getSupportedLanguages).mockReturnValue(installed);
      vi.mocked(registry.listAvailableAdapters).mockResolvedValue(knownEntries);
      vi.mocked(registry.getFactory).mockRejectedValue(new Error('must not load disabled/uninstalled factory'));
      registry.getFactoryResult = vi.fn().mockRejectedValue(new Error('must not load disabled/uninstalled factory'));
      vi.mocked(registry.isLanguageSupported).mockReturnValue(true);
      return registry;
    };

    const mockSessionManager = createMockSessionManager(makeKnownRegistry());
    vi.mocked(SessionManager).mockImplementation(function () {
      return mockSessionManager as never;
    });

    createDebugServerWithFacade();
    const { callToolHandler } = getToolHandlers(mockServer);
    const serverResult = await callToolHandler({
      method: 'tools/call',
      params: { name: 'list_supported_languages', arguments: {} }
    });
    const serverPayload = JSON.parse(serverResult.content[0].text);
    const serverModes = new Map<string, { attach: { by?: string[] } }>(
      serverPayload.available.map((a: { language: string; modes: { attach: { by?: string[] } } }) => [a.language, a.modes])
    );

    const fileSystem = createMockFileSystem();
    vi.mocked(fileSystem.readFile).mockRejectedValue(new Error('ENOENT'));
    vi.mocked(fileSystem.stat).mockRejectedValue(new Error('ENOENT'));
    vi.mocked(fileSystem.readdir).mockRejectedValue(new Error('ENOENT'));
    const report = await diagnose([], {
      registry: makeKnownRegistry(),
      environment: createMockEnvironment(),
      fileSystem,
      env: { DEBUG_MCP_DISABLE_LANGUAGES: 'cpp' },
      platform: 'linux',
      timeoutMs: 5000,
      version: '0.0.0-test'
    });
    const doctorModes = new Map(report.languages.map((l) => [l.language, l.modes]));

    // Disabled cpp and uninstalled dotnet both declare processId attach in the known list
    expect(serverModes.get('cpp')?.attach.by).toEqual(['processId']);
    expect(doctorModes.get('cpp')).toEqual(serverModes.get('cpp'));
    expect(serverModes.get('dotnet')?.attach.by).toEqual(['processId']);
    for (const [language, modes] of serverModes) {
      expect(doctorModes.get(language), `modes for ${language}`).toEqual(modes);
    }
  });
});
