/**
 * Prompt handler tests: the debugging-workflow prompt serves the condensed
 * agent skill in-band (prompts/list + prompts/get).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'fs';
import { buildToolDefinitions } from '../../../../src/server/tool-schemas.js';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { Server, ProtocolError } from '@modelcontextprotocol/server';
import type { PromptMessage } from '@modelcontextprotocol/server';
import { DebugMcpServer } from '../../../../src/server.js';
import { SessionManager } from '../../../../src/session/session-manager.js';
import { createProductionDependencies } from '../../../../src/container/dependencies.js';
import { DEBUGGING_WORKFLOW_PROMPT } from '../../../../src/skill-content.js';
import {
  createMockDependencies,
  createMockServer,
  createMockSessionManager,
  createMockStdioTransport,
  getPromptHandlers,
  type MockServer,
  createDebugServerWithFacade
} from './server-test-helpers.js';

vi.mock('@modelcontextprotocol/server', async () =>
  (await import('../../../test-utils/mocks/sdk-server-module.js')).sdkServerModuleMock());
vi.mock('@modelcontextprotocol/server/stdio');
vi.mock('../../../../src/session/session-manager.js');
vi.mock('../../../../src/container/dependencies.js');

/** The text of a prompt message part; a non-text part is a test failure, not a cast. */
function textOf(content: PromptMessage['content']): string {
  if (content.type !== 'text') {
    throw new Error(`expected a text part, got ${content.type}`);
  }
  return content.text;
}

describe('Server Prompts Tests', () => {
  let debugServer: DebugMcpServer;
  let mockServer: MockServer;

  beforeEach(() => {
    const mockDependencies = createMockDependencies();
    vi.mocked(createProductionDependencies).mockReturnValue(mockDependencies);

    mockServer = createMockServer();
    vi.mocked(Server).mockImplementation(function() { return mockServer as any; });

    const mockStdioTransport = createMockStdioTransport();
    vi.mocked(StdioServerTransport).mockImplementation(function() { return mockStdioTransport as any; });

    const mockSessionManager = createMockSessionManager(mockDependencies.adapterRegistry);
    vi.mocked(SessionManager).mockImplementation(function() { return mockSessionManager as any; });

    debugServer = createDebugServerWithFacade();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('lists the debugging-workflow prompt', async () => {
    const { listPromptsHandler } = getPromptHandlers(mockServer);
    const result = await listPromptsHandler({ method: 'prompts/list', params: {} });

    expect(result.prompts).toHaveLength(1);
    expect(result.prompts[0].name).toBe('debugging-workflow');
    expect(result.prompts[0].description).toContain('debug');
  });

  it('serves the workflow content for prompts/get', async () => {
    const { getPromptHandler } = getPromptHandlers(mockServer);
    const result = await getPromptHandler({
      method: 'prompts/get',
      params: { name: 'debugging-workflow' }
    });

    expect(result.messages).toHaveLength(1);
    expect(result.messages[0].role).toBe('user');
    expect(textOf(result.messages[0].content)).toBe(DEBUGGING_WORKFLOW_PROMPT);
    expect(textOf(result.messages[0].content)).toContain('close_debug_session');
  });

  it('rejects unknown prompt names', async () => {
    const { getPromptHandler } = getPromptHandlers(mockServer);
    await expect(
      getPromptHandler({ method: 'prompts/get', params: { name: 'nope' } })
    ).rejects.toThrow(ProtocolError);
  });

  it('points attach guidance at the Kubernetes recipe (issue #452)', async () => {
    const { getPromptHandler } = getPromptHandlers(mockServer);
    const result = await getPromptHandler({
      method: 'prompts/get',
      params: { name: 'debugging-workflow' }
    });

    const text = textOf(result.messages[0].content);
    // The consolidated attach/k8s guidance (#424): debuggee-side paths,
    // python's pathMappings lever (#450), and the docs pointer.
    expect(text).toContain('docs/kubernetes.md');
    expect(text).toContain('pathMappings');
  });
});

describe('Java attach guidance (#1389)', () => {
  it('keeps the workflow prompt and the agent skill on loopback, and the attach tool names no wildcard address', () => {
    const skill = readFileSync(new URL('../../../../skills/debugging/SKILL.md', import.meta.url), 'utf8');
    const tools = buildToolDefinitions({
      supportedLanguages: ['java'],
      environment: {
        get: () => undefined,
        getAll: () => ({}),
        getCurrentWorkingDirectory: () => process.cwd()
      }
    });
    const attach = tools.find(tool => tool.name === 'attach_to_process')?.description ?? '';
    for (const text of [DEBUGGING_WORKFLOW_PROMPT, skill]) {
      expect(text).toContain('-agentlib:jdwp=transport=dt_socket,server=y,address=127.0.0.1:');
      expect(text).toContain('in a Docker container reached through a published port');
      expect(text).toMatch(/-p 127\.0\.0\.1:(?:<port>|PORT):(?:<port>|PORT)/);
      expect(text).not.toMatch(/address=\*:/);
    }
    expect(skill).toContain('JDWP has no authentication');
    // On the 0.27.x branch the attach description carries no Java recipe (main gained one
    // after v0.27.0), so the pin for it is that it never names a wildcard JDWP address.
    expect(attach.length).toBeGreaterThan(0);
    expect(attach).not.toMatch(/address=\*/);
  });
});
