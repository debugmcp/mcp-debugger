/**
 * Tests for server language discovery functionality
 *
 * Tests dynamic language discovery, metadata generation, and adapter registry integration
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Server } from '@modelcontextprotocol/server';
import type { IAdapterRegistry } from '@debugmcp/shared';
import { DebugMcpServer } from '../../../../src/server.js';
import { SessionManager } from '../../../../src/session/session-manager.js';
import { createProductionDependencies, type Dependencies } from '../../../../src/container/dependencies.js';
import {
  createMockDependencies,
  createMockServer,
  createMockSessionManager,
  getToolHandlers,
  type MockServer,
  type MockSessionManager,
  createDebugServerWithFacade
} from './server-test-helpers.js';

// Mock dependencies
vi.mock('@modelcontextprotocol/server', async () =>
  (await import('../../../test-utils/mocks/sdk-server-module.js')).sdkServerModuleMock());
vi.mock('@modelcontextprotocol/server/stdio');
vi.mock('../../../../src/session/session-manager.js');
vi.mock('../../../../src/container/dependencies.js');

describe('Server Language Discovery Tests', () => {
  let debugServer: DebugMcpServer;
  let mockServer: MockServer;
  let mockSessionManager: MockSessionManager;
  let mockDependencies: Dependencies;
  let mockAdapterRegistry: IAdapterRegistry;

  beforeEach(() => {
    mockDependencies = createMockDependencies();
    vi.mocked(createProductionDependencies).mockReturnValue(mockDependencies);

    mockServer = createMockServer();
    vi.mocked(Server).mockImplementation(function() { return mockServer as any; });

    // Extend the mock adapter registry with all required methods
    mockAdapterRegistry = {
      ...mockDependencies.adapterRegistry,
      getSupportedLanguages: vi.fn().mockReturnValue(['python', 'mock']),
      listLanguages: vi.fn().mockResolvedValue(['python', 'mock']),
      listAvailableAdapters: vi.fn().mockResolvedValue([
        { name: 'python', packageName: '@debugmcp/adapter-python', installed: true },
        { name: 'mock', packageName: '@debugmcp/adapter-mock', installed: true }
      ]),
      isLanguageSupported: vi.fn().mockReturnValue(true),
      create: vi.fn(),
      register: vi.fn()
    };

    // The server reads the registry off the SessionManager (getAdapterRegistry
    // returns sessionManager.adapterRegistry), never off the dependency bag.
    mockSessionManager = createMockSessionManager(mockAdapterRegistry);
    vi.mocked(SessionManager).mockImplementation(function() { return mockSessionManager as any; });
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  describe('JavaScript availability and metadata', () => {
    it('should report javascript installed:true in available and include rich JS metadata when resolvable', async () => {
      const debugServer = createDebugServerWithFacade();
      const { callToolHandler } = getToolHandlers(mockServer);

      // Simulate dynamic registry reporting JS resolvable (installed)
      mockAdapterRegistry.listLanguages = vi.fn().mockResolvedValue(['python', 'mock', 'javascript']);
      mockAdapterRegistry.listAvailableAdapters = vi.fn().mockResolvedValue([
        { name: 'python', packageName: '@debugmcp/adapter-python', installed: true, description: 'Python debugger using debugpy' },
        { name: 'mock', packageName: '@debugmcp/adapter-mock', installed: true, description: 'Mock adapter for testing' },
        { name: 'javascript', packageName: '@debugmcp/adapter-javascript', installed: true, description: 'JavaScript/TypeScript debugger using js-debug' }
      ]);

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'list_supported_languages',
          arguments: {}
        }
      });

      expect(result.content[0].type).toBe('text');
      const content = JSON.parse(result.content[0].text);

      // available array contains javascript with installed true
      const jsAvail = content.available.find((a: any) => a.language === 'javascript');
      expect(jsAvail).toBeDefined();
      expect(jsAvail.installed).toBe(true);
      expect(jsAvail.package).toBe('@debugmcp/adapter-javascript');

      // languages metadata includes explicit javascript entry with defaultExecutable: 'node'
      const jsMeta = content.languages.find((m: any) => m.id === 'javascript');
      expect(jsMeta).toBeDefined();
      expect(jsMeta.displayName).toBe('JavaScript/TypeScript');
      expect(jsMeta.requiresExecutable).toBe(true);
      expect(jsMeta.defaultExecutable).toBe('node');
    });
  });

  describe('Ruby availability and metadata', () => {
    it('should report ruby metadata when dynamically discovered', async () => {
      debugServer = createDebugServerWithFacade();
      const { callToolHandler } = getToolHandlers(mockServer);

      mockAdapterRegistry.listLanguages = vi.fn().mockResolvedValue(['python', 'mock', 'ruby']);
      mockAdapterRegistry.listAvailableAdapters = vi.fn().mockResolvedValue([
        { name: 'python', packageName: '@debugmcp/adapter-python', installed: true, description: 'Python debugger using debugpy', attach: 'direct-connect' },
        { name: 'mock', packageName: '@debugmcp/adapter-mock', installed: true, description: 'Mock adapter for testing', attach: 'none' },
        { name: 'ruby', packageName: '@debugmcp/adapter-ruby', installed: true, description: 'Ruby debugger using rdbg', attach: 'direct-connect' }
      ]);

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'list_supported_languages',
          arguments: {}
        }
      });

      const content = JSON.parse(result.content[0].text);
      const rubyAvail = content.available.find((adapter: any) => adapter.language === 'ruby');
      const rubyMeta = content.languages.find((meta: any) => meta.id === 'ruby');

      expect(rubyAvail).toEqual({
        language: 'ruby',
        package: '@debugmcp/adapter-ruby',
        installed: true,
        description: 'Ruby debugger using rdbg',
        modes: {
          launch: { supported: true, available: true },
          attach: { supported: true, available: true }
        }
      });
      expect(rubyMeta).toEqual({
        id: 'ruby',
        displayName: 'Ruby',
        version: '1.0.0',
        requiresExecutable: true,
        defaultExecutable: 'ruby'
      });
    });
  });

  describe('C/C++ availability and metadata', () => {
    it('should report cpp metadata when dynamically discovered', async () => {
      debugServer = createDebugServerWithFacade();
      const { callToolHandler } = getToolHandlers(mockServer);

      mockAdapterRegistry.listLanguages = vi.fn().mockResolvedValue(['python', 'mock', 'cpp']);
      mockAdapterRegistry.listAvailableAdapters = vi.fn().mockResolvedValue([
        { name: 'python', packageName: '@debugmcp/adapter-python', installed: true, description: 'Python debugger using debugpy', attach: 'direct-connect' },
        { name: 'mock', packageName: '@debugmcp/adapter-mock', installed: true, description: 'Mock adapter for testing', attach: 'none' },
        { name: 'cpp', packageName: '@debugmcp/adapter-cpp', installed: true, description: 'C/C++ debugger using CodeLLDB', attach: 'spawn' }
      ]);

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'list_supported_languages',
          arguments: {}
        }
      });

      const content = JSON.parse(result.content[0].text);
      const cppAvail = content.available.find((adapter: any) => adapter.language === 'cpp');
      const cppMeta = content.languages.find((meta: any) => meta.id === 'cpp');

      expect(cppAvail).toEqual({
        language: 'cpp',
        package: '@debugmcp/adapter-cpp',
        installed: true,
        description: 'C/C++ debugger using CodeLLDB',
        modes: {
          launch: { supported: true, available: true },
          attach: { supported: true, available: true }
        }
      });
      expect(cppMeta).toEqual({
        id: 'cpp',
        displayName: 'C/C++',
        version: '1.0.0',
        requiresExecutable: true,
        defaultExecutable: 'g++'
      });
    });
  });

  describe('per-mode availability (issue #331)', () => {
    it('reports attach-only availability when the launch toolchain is missing on a direct-connect adapter', async () => {
      debugServer = createDebugServerWithFacade();
      const { callToolHandler } = getToolHandlers(mockServer);

      mockAdapterRegistry.listAvailableAdapters = vi.fn().mockResolvedValue([
        { name: 'ruby', packageName: '@debugmcp/adapter-ruby', installed: true, description: 'Ruby debugger using rdbg', attach: 'direct-connect' }
      ]);
      // Ruby-in-container shape: adapter package loadable, toolchain probe fails
      mockAdapterRegistry.getFactory = vi.fn().mockResolvedValue({
        getMetadata: () => ({ modes: { launch: true, attach: 'direct-connect' } }),
        validate: vi.fn().mockResolvedValue({ valid: false, errors: ['Ruby executable not found'], warnings: [] })
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: { name: 'list_supported_languages', arguments: {} }
      });

      const content = JSON.parse(result.content[0].text);
      const ruby = content.available.find((a: any) => a.language === 'ruby');
      expect(ruby.modes).toEqual({
        launch: { supported: true, available: false, reason: 'Ruby executable not found' },
        attach: { supported: true, available: true }
      });
    });

    it('reports attach unsupported for adapters that declare no attach implementation', async () => {
      debugServer = createDebugServerWithFacade();
      const { callToolHandler } = getToolHandlers(mockServer);

      mockAdapterRegistry.listAvailableAdapters = vi.fn().mockResolvedValue([
        { name: 'rust', packageName: '@debugmcp/adapter-rust', installed: true, attach: 'none' }
      ]);
      mockAdapterRegistry.getFactory = vi.fn().mockResolvedValue({
        getMetadata: () => ({ modes: { launch: true, attach: 'none' } }),
        validate: vi.fn().mockResolvedValue({ valid: true, errors: [], warnings: [] })
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: { name: 'list_supported_languages', arguments: {} }
      });

      const content = JSON.parse(result.content[0].text);
      const rust = content.available.find((a: any) => a.language === 'rust');
      expect(rust.modes.attach.supported).toBe(false);
      expect(rust.modes.attach.available).toBe(false);
      expect(rust.modes.attach.reason).toContain('does not implement attach');
      expect(rust.modes.launch).toEqual({ supported: true, available: true });
    });

    it('keeps disabled languages in available[] with a disabled reason for both modes', async () => {
      vi.stubEnv('DEBUG_MCP_DISABLE_LANGUAGES', 'go');

      debugServer = createDebugServerWithFacade();
      const { callToolHandler } = getToolHandlers(mockServer);

      mockAdapterRegistry.listAvailableAdapters = vi.fn().mockResolvedValue([
        { name: 'go', packageName: '@debugmcp/adapter-go', installed: true, attach: 'spawn', attachBy: ['processId'] }
      ]);
      mockAdapterRegistry.getFactory = vi.fn();

      const result = await callToolHandler({
        method: 'tools/call',
        params: { name: 'list_supported_languages', arguments: {} }
      });

      const content = JSON.parse(result.content[0].text);
      const go = content.available.find((a: any) => a.language === 'go');
      expect(go).toBeDefined();
      expect(go.modes.launch.available).toBe(false);
      expect(go.modes.launch.reason).toContain('disabled in this runtime');
      expect(go.modes.attach.by).toEqual(['processId']);
      expect(go.modes.attach.available).toBe(false);
      expect(go.modes.attach.reason).toContain('disabled in this runtime');
      // Disabled adapters must not be toolchain-probed
      expect(mockAdapterRegistry.getFactory).not.toHaveBeenCalled();
      // installed[] keeps its disabled-filtered semantics
      expect(content.installed).not.toContain('go');
    });

    it('reports uninstalled adapters as unavailable in both modes with a not-installed reason', async () => {
      debugServer = createDebugServerWithFacade();
      const { callToolHandler } = getToolHandlers(mockServer);

      mockAdapterRegistry.listAvailableAdapters = vi.fn().mockResolvedValue([
        { name: 'dotnet', packageName: '@debugmcp/adapter-dotnet', installed: false, attach: 'spawn' }
      ]);
      mockAdapterRegistry.getFactory = vi.fn();

      const result = await callToolHandler({
        method: 'tools/call',
        params: { name: 'list_supported_languages', arguments: {} }
      });

      const content = JSON.parse(result.content[0].text);
      const dotnet = content.available.find((a: any) => a.language === 'dotnet');
      expect(dotnet.modes.launch.available).toBe(false);
      expect(dotnet.modes.launch.reason).toContain('not installed');
      expect(dotnet.modes.attach).toEqual(
        expect.objectContaining({ supported: true, available: false })
      );
      expect(mockAdapterRegistry.getFactory).not.toHaveBeenCalled();
    });

    it('fails open (reports available) when the toolchain probe throws', async () => {
      debugServer = createDebugServerWithFacade();
      const { callToolHandler } = getToolHandlers(mockServer);

      mockAdapterRegistry.listAvailableAdapters = vi.fn().mockResolvedValue([
        { name: 'python', packageName: '@debugmcp/adapter-python', installed: true, attach: 'direct-connect' }
      ]);
      mockAdapterRegistry.getFactory = vi.fn().mockResolvedValue({
        getMetadata: () => ({ modes: { launch: true, attach: 'direct-connect' } }),
        validate: vi.fn().mockRejectedValue(new Error('probe exploded'))
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: { name: 'list_supported_languages', arguments: {} }
      });

      const content = JSON.parse(result.content[0].text);
      const python = content.available.find((a: any) => a.language === 'python');
      expect(python.modes.launch).toEqual({ supported: true, available: true });
      expect(python.modes.attach).toEqual({ supported: true, available: true });
    });
  });

  describe('getSupportedLanguagesAsync', () => {
    it('should return languages from dynamic discovery when available', async () => {
      debugServer = createDebugServerWithFacade();
      const { callToolHandler } = getToolHandlers(mockServer);

      // Mock the registry to support dynamic discovery
      // Note: getSupportedLanguages returns what's actually installed
      mockAdapterRegistry.getSupportedLanguages = vi.fn().mockReturnValue(['python', 'mock']);
      mockAdapterRegistry.listLanguages = vi.fn().mockResolvedValue(['python', 'mock']);

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'list_supported_languages',
          arguments: {}
        }
      });

      expect(result.content[0].type).toBe('text');
      const content = JSON.parse(result.content[0].text);
      // languages is an array of metadata objects, not strings
      const languageIds = content.languages.map((lang: any) => lang.id);
      expect(languageIds).toContain('python');
      expect(languageIds).toContain('mock');
      // Only check for languages that are actually installed
      expect(languageIds).toHaveLength(2);
      expect(mockAdapterRegistry.listAvailableAdapters).toHaveBeenCalled();
    });

    it('should fallback to getSupportedLanguages when dynamic discovery fails', async () => {
      debugServer = createDebugServerWithFacade();
      const { callToolHandler } = getToolHandlers(mockServer);

      // Mock dynamic discovery to fail
      mockAdapterRegistry.listLanguages = vi.fn().mockRejectedValue(new Error('Discovery failed'));
      mockAdapterRegistry.getSupportedLanguages = vi.fn().mockReturnValue(['python', 'mock']);

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'list_supported_languages',
          arguments: {}
        }
      });

      expect(result.content[0].type).toBe('text');
      const content = JSON.parse(result.content[0].text);
      // languages is an array of metadata objects
      const languageIds = content.languages.map((lang: any) => lang.id);
      expect(languageIds).toEqual(['python', 'mock']);
      // Since dynamic discovery fails (listLanguages rejects), the server falls back
      // to the registry's getSupportedLanguages()
    });

    it('should handle undefined adapter registry gracefully', async () => {
      // discoverSupportedLanguages guards a missing registry; the server reads it off
      // the session manager. Delete the key rather than widen the doubles' types.
      Reflect.deleteProperty(mockSessionManager, 'adapterRegistry');

      debugServer = createDebugServerWithFacade();
      const { callToolHandler } = getToolHandlers(mockServer);

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'list_supported_languages',
          arguments: {}
        }
      });

      expect(result.content[0].type).toBe('text');
      const content = JSON.parse(result.content[0].text);
      const languageIds = content.languages.map((lang: any) => lang.id);
      expect(languageIds).toEqual(['python', 'mock']);
    });

    it('should handle empty language lists from registry', async () => {
      debugServer = createDebugServerWithFacade();
      const { callToolHandler } = getToolHandlers(mockServer);

      // Mock empty responses
      mockAdapterRegistry.listAvailableAdapters = vi.fn().mockResolvedValue([]);
      mockAdapterRegistry.listLanguages = vi.fn().mockResolvedValue([]);
      mockAdapterRegistry.getSupportedLanguages = vi.fn().mockReturnValue([]);

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'list_supported_languages',
          arguments: {}
        }
      });

      expect(result.content[0].type).toBe('text');
      const content = JSON.parse(result.content[0].text);
      // When registry returns empty lists, server uses defaults
      const languageIds = content.languages.map((lang: any) => lang.id);
      expect(languageIds).toContain('python');
      expect(languageIds).toContain('mock');
    });

    it('ensures python is advertised when running inside a container', async () => {
      vi.stubEnv('MCP_CONTAINER', 'true');

      mockAdapterRegistry.listLanguages = vi.fn().mockResolvedValue(['mock']);
      mockAdapterRegistry.getSupportedLanguages = vi.fn().mockReturnValue(['mock']);

      debugServer = createDebugServerWithFacade();
      const { callToolHandler } = getToolHandlers(mockServer);

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'list_supported_languages',
          arguments: {}
        }
      });

      expect(result.content[0].type).toBe('text');
      const content = JSON.parse(result.content[0].text);
      const installed = content.installed;
      expect(installed).toContain('python');
      expect(installed).toContain('mock');
    });
  });

  describe('getLanguageMetadata', () => {
    it('should generate metadata for discovered languages', async () => {
      debugServer = createDebugServerWithFacade();
      const { callToolHandler } = getToolHandlers(mockServer);

      mockAdapterRegistry.listLanguages = vi.fn().mockResolvedValue(['python', 'mock']);

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'list_supported_languages',
          arguments: {}
        }
      });

      expect(result.content[0].type).toBe('text');
      const content = JSON.parse(result.content[0].text);

      // Check that languages are returned (structure may vary)
      expect(content.languages || content.languageMetadata).toBeDefined();
    });

    it('should handle unknown languages in metadata generation', async () => {
      debugServer = createDebugServerWithFacade();
      const { callToolHandler } = getToolHandlers(mockServer);

      mockAdapterRegistry.listLanguages = vi.fn().mockResolvedValue(['python', 'unknown-language']);

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'list_supported_languages',
          arguments: {}
        }
      });

      expect(result.content[0].type).toBe('text');
      const content = JSON.parse(result.content[0].text);

      // The system returns python plus unknown-language in the metadata
      const languageIds = content.languages.map((meta: any) => meta.id);
      expect(languageIds).toContain('python');
      expect(languageIds).toContain('unknown-language');

      const unknownMetadata = content.languages.find((meta: any) => meta.id === 'unknown-language');
      if (unknownMetadata) {
        // Accept any case for unknown language
        expect(unknownMetadata.displayName.toLowerCase()).toContain('unknown');
        expect(unknownMetadata.requiresExecutable).toBe(true); // Default
        // defaultExecutable might be undefined for unknown languages
        if (unknownMetadata.defaultExecutable) {
          expect(unknownMetadata.defaultExecutable).toBe('unknown-language'); // Same as ID
        }
      }
    });
  });

  describe('create_debug_session with language validation', () => {
    it('should validate language support before creating session', async () => {
      debugServer = createDebugServerWithFacade();
      const { callToolHandler } = getToolHandlers(mockServer);

      mockAdapterRegistry.listLanguages = vi.fn().mockResolvedValue(['python', 'mock']);
      mockSessionManager.createSession = vi.fn().mockResolvedValue({
        sessionId: 'session-123',
        success: true
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'create_debug_session',
          arguments: {
            language: 'python',
            name: 'test-session'
          }
        }
      });

      expect(result.content[0].type).toBe('text');
      const content = JSON.parse(result.content[0].text);
      // Response structure may vary
      expect(content).toBeDefined();
      expect(mockSessionManager.createSession).toHaveBeenCalledWith({
        language: 'python',
        name: 'test-session',
        executablePath: undefined
      });
    });

    it('should reject unsupported languages', async () => {
      debugServer = createDebugServerWithFacade();
      const { callToolHandler } = getToolHandlers(mockServer);

      mockAdapterRegistry.listLanguages = vi.fn().mockResolvedValue(['python', 'mock']);

      // Should throw an error for unsupported language
      await expect(callToolHandler({
        method: 'tools/call',
        params: {
          name: 'create_debug_session',
          arguments: {
            language: 'unsupported-language',
            name: 'test-session'
          }
        }
      })).rejects.toThrow('unsupported-language');
    });

    it('should handle language validation errors gracefully', async () => {
      debugServer = createDebugServerWithFacade();
      const { callToolHandler } = getToolHandlers(mockServer);

      // Mock language discovery to fail
      mockAdapterRegistry.listLanguages = vi.fn().mockRejectedValue(new Error('Discovery failed'));
      mockAdapterRegistry.getSupportedLanguages = vi.fn().mockReturnValue([]);

      // With empty supported languages list, creation should fail
      await expect(callToolHandler({
        method: 'tools/call',
        params: {
          name: 'create_debug_session',
          arguments: {
            language: 'python',
            name: 'test-session'
          }
        }
      })).rejects.toThrow();
    });

    it('fails fast with the availability reason when the toolchain probe reports unavailable (issue #360)', async () => {
      debugServer = createDebugServerWithFacade();
      const { callToolHandler } = getToolHandlers(mockServer);

      mockAdapterRegistry.getFactory = vi.fn().mockResolvedValue({
        validate: vi.fn().mockResolvedValue({
          valid: false,
          errors: ['js-debug adapter not found. Run build script to vendor js-debug'],
          warnings: []
        }),
        getMetadata: () => ({ modes: { launch: true, attach: 'spawn' } })
      });
      mockSessionManager.createSession = vi.fn();

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'create_debug_session',
          arguments: { language: 'python', name: 'test-session' }
        }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(false);
      expect(content.error).toContain('js-debug adapter not found');
      expect(content.error).toContain("Cannot start a 'python' debug session");
      expect(mockSessionManager.createSession).not.toHaveBeenCalled();
    });

    it('fails open (creates the session) when the toolchain probe throws (issue #360)', async () => {
      debugServer = createDebugServerWithFacade();
      const { callToolHandler } = getToolHandlers(mockServer);

      mockAdapterRegistry.getFactory = vi.fn().mockResolvedValue({
        validate: vi.fn().mockRejectedValue(new Error('probe exploded')),
        getMetadata: () => ({ modes: { launch: true, attach: 'spawn' } })
      });
      mockSessionManager.createSession = vi.fn().mockResolvedValue({
        id: 'session-360-open', name: 'test-session', language: 'python'
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'create_debug_session',
          arguments: { language: 'python', name: 'test-session' }
        }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(mockSessionManager.createSession).toHaveBeenCalled();
    });

    it('allows session creation despite a failed launch probe when direct-connect attach is usable (issue #360)', async () => {
      debugServer = createDebugServerWithFacade();
      const { callToolHandler } = getToolHandlers(mockServer);

      const validate = vi.fn().mockResolvedValue({ valid: false, errors: ['no toolchain'], warnings: [] });
      mockAdapterRegistry.getFactory = vi.fn().mockResolvedValue({
        validate,
        getMetadata: () => ({ modes: { launch: true, attach: 'direct-connect' } })
      });
      mockSessionManager.createSession = vi.fn().mockResolvedValue({
        id: 'session-360-attach', name: 'test-session', language: 'python'
      });

      // No port at create time — the caller may attach later, and
      // direct-connect attach does not need the launch toolchain.
      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'create_debug_session',
          arguments: { language: 'python', name: 'test-session' }
        }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(mockSessionManager.createSession).toHaveBeenCalled();
    });

    it('still fails creation when launch is unavailable and attach is spawn-based (issue #360)', async () => {
      debugServer = createDebugServerWithFacade();
      const { callToolHandler } = getToolHandlers(mockServer);

      mockAdapterRegistry.getFactory = vi.fn().mockResolvedValue({
        validate: vi.fn().mockResolvedValue({ valid: false, errors: ['no toolchain'], warnings: [] }),
        getMetadata: () => ({ modes: { launch: true, attach: 'spawn' } })
      });
      mockSessionManager.createSession = vi.fn();

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'create_debug_session',
          arguments: { language: 'python', name: 'test-session' }
        }
      });

      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(false);
      expect(mockSessionManager.createSession).not.toHaveBeenCalled();
    });
  });

  describe('start_debugging with language support validation', () => {
    beforeEach(() => {
      mockSessionManager.getSession = vi.fn().mockReturnValue({
        id: 'session-123',
        language: 'python',
        state: { lifecycleState: 'READY' }
      });
      mockSessionManager.startDebugging = vi.fn().mockResolvedValue({ success: true });
    });

    it('starts debugging for a READY session', async () => {
      debugServer = createDebugServerWithFacade();
      const { callToolHandler } = getToolHandlers(mockServer);

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'start_debugging',
          arguments: {
            sessionId: 'session-123',
            scriptPath: '/path/to/script.py'
          }
        }
      });

      expect(result.content[0].type).toBe('text');
      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(mockSessionManager.startDebugging).toHaveBeenCalledWith(
        'session-123',
        '/path/to/script.py',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined
      );
    });

    it('starts debugging without re-validating the session language', async () => {
      debugServer = createDebugServerWithFacade();
      const { callToolHandler } = getToolHandlers(mockServer);

      // A session language outside the default list: start_debugging does not
      // re-validate it (create_debug_session does), so the launch goes through.
      mockSessionManager.getSession = vi.fn().mockReturnValue({
        id: 'session-123',
        language: 'javascript',
        state: { lifecycleState: 'READY' }
      });

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'start_debugging',
          arguments: {
            sessionId: 'session-123',
            scriptPath: '/path/to/script.js'
          }
        }
      });

      expect(result.content[0].type).toBe('text');
      const content = JSON.parse(result.content[0].text);
      expect(content.success).toBe(true);
      expect(mockSessionManager.startDebugging).toHaveBeenCalledWith(
        'session-123',
        '/path/to/script.js',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined
      );
    });
  });

  describe('adapter registry interaction edge cases', () => {
    it('falls back to getSupportedLanguages when listLanguages is absent', async () => {
      // discoverSupportedLanguages keeps a runtime guard on `listLanguages` for
      // partial registry doubles (src/server/language-discovery.ts); the
      // fallback is `getSupportedLanguages?.()`. A clone of the beforeEach
      // registry with the key removed exercises that branch, and the fallback
      // answer differs from listLanguages' ['python', 'mock'] on purpose so the
      // assertion can tell which branch produced it.
      const registryWithoutListLanguages: IAdapterRegistry = {
        ...mockAdapterRegistry,
        getSupportedLanguages: vi.fn().mockReturnValue(['python'])
      };
      Reflect.deleteProperty(registryWithoutListLanguages, 'listLanguages');
      mockSessionManager.adapterRegistry = registryWithoutListLanguages;

      debugServer = createDebugServerWithFacade();
      const { callToolHandler } = getToolHandlers(mockServer);

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'list_supported_languages',
          arguments: {}
        }
      });

      expect(result.content[0].type).toBe('text');
      const content = JSON.parse(result.content[0].text);
      const languageIds = content.languages.map((lang: any) => lang.id);
      expect(languageIds).toEqual(['python']);
      expect(registryWithoutListLanguages.getSupportedLanguages).toHaveBeenCalled();
      // The guard, not the catch, took the fallback: a partial registry is a
      // legitimate shape, not a discovery failure worth a warning.
      expect(mockDependencies.logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining('Dynamic adapter language discovery failed'),
        expect.anything()
      );
    });

    it('should handle registry method exceptions', async () => {
      debugServer = createDebugServerWithFacade();
      const { callToolHandler } = getToolHandlers(mockServer);

      mockAdapterRegistry.listLanguages = vi.fn().mockImplementation(() => {
        throw new Error('Registry method error');
      });
      mockAdapterRegistry.getSupportedLanguages = vi.fn().mockReturnValue(['python', 'mock']);

      const result = await callToolHandler({
        method: 'tools/call',
        params: {
          name: 'list_supported_languages',
          arguments: {}
        }
      });

      expect(result.content[0].type).toBe('text');
      const content = JSON.parse(result.content[0].text);
      // languages is an array of metadata objects
      const languageIds = content.languages.map((lang: any) => lang.id);
      expect(languageIds).toEqual(['python', 'mock']);
    });
  });
});
