/**
 * Shared utilities for smoke tests
 */
import { Client, ServerResult } from '@modelcontextprotocol/client';
import { expect } from 'vitest';
import { TOOL_NAMES } from '../../src/server/tool-schemas.js';
import { MODERN_PROTOCOL_VERSION } from '../test-utils/helpers/smoke-protocol.js';

/**
 * Parse SDK tool results
 */
export interface ParsedToolResult {
  sessionId?: string;
  success?: boolean;
  state?: string;
  /** Populated by callToolSafely() on every failure path, and by failing tools. */
  message?: string;
  [key: string]: unknown;
}

export const parseSdkToolResult = (rawResult: ServerResult): ParsedToolResult => {
  const contentArray = (rawResult as { content?: Array<{ type: string; text: string }> }).content;
  if (!contentArray || !Array.isArray(contentArray) || contentArray.length === 0 || contentArray[0].type !== 'text') {
    console.error("Invalid ServerResult structure received from SDK:", rawResult);
    throw new Error('Invalid ServerResult structure from SDK or missing text content');
  }
  return JSON.parse(contentArray[0].text);
};

/**
 * Call MCP tool and handle errors gracefully
 */
export async function callToolSafely(
  mcpClient: Client,
  toolName: string,
  args: Record<string, unknown>
): Promise<ParsedToolResult> {
  try {
    const result = await mcpClient.callTool({
      name: toolName,
      arguments: args
    });
    return parseSdkToolResult(result);
  } catch (error) {
    // MCP errors have various formats
    const err = error as Error & { code?: string | number; data?: unknown };

    // Handle different error formats
    if (err.code ||
        err.message?.includes('MCP error') ||
        err.message?.includes('Session') ||
        err.message?.includes('not found') ||
        err.message?.includes('closed')) {
      return {
        success: false,
        message: err.message || 'Unknown MCP error',
        error: err.code
      };
    }

    // For any other error, assume it's an MCP-related error
    console.log('[callToolSafely] Caught error:', err.message);
    return {
      success: false,
      message: err.message || 'Unknown error'
    };
  }
}

/**
 * Execute common debug sequence for smoke tests
 */
export async function executeDebugSequence(
  mcpSdkClient: Client,
  scriptPath: string,
  sessionName: string,
  options?: {
    language?: string;
    breakpointLine?: number;
    breakpointFile?: string;
    dapLaunchArgs?: Record<string, unknown>;
  }
): Promise<{ sessionId: string; success: boolean }> {
  const language = options?.language ?? 'python';
  const breakpointLine = options?.breakpointLine ?? 32;
  const breakpointFile = options?.breakpointFile ?? scriptPath;
  const dapLaunchArgs = options?.dapLaunchArgs ?? { stopOnEntry: true };
  let debugSessionId: string | undefined;

  try {
    // 1. Create debug session
    console.log(`[Smoke Test] Creating debug session: ${sessionName}...`);
    const createCall = await mcpSdkClient.callTool({
      name: 'create_debug_session',
      arguments: { language, name: sessionName }
    });
    const createToolResponse = parseSdkToolResult(createCall);
    if (!createToolResponse.sessionId) {
      throw new Error('Failed to create debug session');
    }
    debugSessionId = createToolResponse.sessionId;
    console.log(`[Smoke Test] Debug session created: ${debugSessionId}`);

    // 2. Set breakpoint
    console.log('[Smoke Test] Setting breakpoint...');
    const breakpointCall = await mcpSdkClient.callTool({
      name: 'set_breakpoint',
      arguments: { sessionId: debugSessionId, file: breakpointFile, line: breakpointLine }
    });
    const breakpointResponse = parseSdkToolResult(breakpointCall);
    if (!breakpointResponse.success) {
      throw new Error('Failed to set breakpoint');
    }
    console.log('[Smoke Test] Breakpoint set.');

    // 3. Start debugging
    console.log('[Smoke Test] Starting debugging...');
    const debugCall = await mcpSdkClient.callTool({
      name: 'start_debugging',
      arguments: {
        sessionId: debugSessionId,
        scriptPath,
        dapLaunchArgs
      }
    });
    const debugResponse = parseSdkToolResult(debugCall);
    if (!debugResponse.success) {
      throw new Error(`Failed to start debugging: ${JSON.stringify(debugResponse)}`);
    }
    console.log(`[Smoke Test] Debugging started successfully. State: ${debugResponse.state}`);

    return { sessionId: debugSessionId, success: true };
  } catch (error) {
    console.error('[Smoke Test] Error during debug sequence:', error);
    // Clean up on error
    if (debugSessionId) {
      try {
        await mcpSdkClient.callTool({
          name: 'close_debug_session',
          arguments: { sessionId: debugSessionId }
        });
      } catch (e) {
        console.error(`[Smoke Test] Error closing debug session ${debugSessionId}:`, e);
      }
    }
    throw error;
  }
}

/**
 * Wait for the HTTP server to be ready by checking health endpoint
 */
export async function waitForHealthEndpoint(port: number, timeout: number = 10000): Promise<boolean> {
  const startTime = Date.now();
  const healthUrl = `http://127.0.0.1:${port}/health`;
  console.log(`[Smoke Test] Waiting for HTTP server health at ${healthUrl}...`);

  while (Date.now() - startTime < timeout) {
    try {
      const response = await fetch(healthUrl);
      if (response.ok) {
        const healthStatus = (await response.json()) as { status?: string };
        if (healthStatus.status === 'ok') {
          console.log('[Smoke Test] HTTP server health check passed');
          return true;
        }
      }
    } catch {
      // Connection refused, server not ready yet
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }

  console.error(`[Smoke Test] Timeout waiting for HTTP server on port ${port}`);
  return false;
}

/**
 * Poll until fn resolves to a defined value or the timeout elapses.
 * Returns undefined on timeout so callers can assert with a clear message.
 */
export async function pollUntil<T>(
  fn: () => Promise<T | undefined>,
  timeoutMs: number,
  intervalMs = 250
): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value !== undefined) return value;
    if (Date.now() > deadline) return undefined;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
}

/**
 * The 2026-07-28 leg of a packaged-artifact smoke (issue #1025): the client was
 * connected pinned to the modern era, so being here at all means the artifact
 * answered `server/discover`. This asserts what was negotiated, that the whole
 * tool surface is listed, and that one Python breakpoint cycle runs with no
 * MCP session behind it — every request stands alone in this era.
 */
export async function expectModernEraDebugCycle(client: Client, scriptPath: string): Promise<void> {
  expect(client.getProtocolEra()).toBe('modern');
  expect(client.getNegotiatedProtocolVersion()).toBe(MODERN_PROTOCOL_VERSION);
  expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([...TOOL_NAMES]);

  const created = parseSdkToolResult(await client.callTool({
    name: 'create_debug_session',
    arguments: { language: 'python', name: 'era-2026-smoke' }
  }));
  const sessionId = created.sessionId as string;
  expect(typeof sessionId).toBe('string');
  try {
    const breakpoint = parseSdkToolResult(await client.callTool({
      name: 'set_breakpoint',
      arguments: { sessionId, file: scriptPath, line: 11 }
    }));
    expect(breakpoint.success).toBe(true);

    const started = parseSdkToolResult(await client.callTool({
      name: 'start_debugging',
      arguments: { sessionId, scriptPath, args: [], dapLaunchArgs: { stopOnEntry: false, justMyCode: true } }
    }));
    expect(started.success).toBe(true);
    // A slow adapter can return before its first stop. That is a valid launch,
    // not a failed smoke: use the same bounded wait a real client should use.
    const stopped = started.pending === true
      ? parseSdkToolResult(await client.callTool({
        name: 'wait_for_stop',
        arguments: { sessionId, timeout: 25_000 }
      }))
      : started;
    expect(stopped.state).toBe('paused');

    const locals = parseSdkToolResult(await client.callTool({
      name: 'get_local_variables',
      arguments: { sessionId, includeSpecial: false }
    }));
    const variables = locals.variables as Array<{ name: string; value: string }>;
    expect(variables.find((variable) => variable.name === 'a')?.value).toBe('1');
    expect(variables.find((variable) => variable.name === 'b')?.value).toBe('2');
  } finally {
    await client.callTool({ name: 'close_debug_session', arguments: { sessionId } }).catch(() => undefined);
  }
}

/** Bind a required state wait to a smoke's list_debug_sessions lookup and cadence. */
export function createStatePoller<T extends { state?: string; lastStop?: unknown }>(
  getSession: () => Promise<T | undefined>,
  intervalMs: number
) {
  return async function pollState(want: string, timeoutMs: number): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    let last: T | undefined;
    while (Date.now() < deadline) {
      const snapshot = await getSession();
      if (snapshot?.state === want) return snapshot;
      if (snapshot) last = snapshot;
      await new Promise(resolve => setTimeout(resolve, Math.min(intervalMs, deadline - Date.now())));
    }
    throw new Error(
      `Timed out after ${timeoutMs} ms waiting for session state "${want}" (list_debug_sessions). ` +
      `Last observed state=${last?.state ?? (last ? 'undefined' : 'session not found')}, lastStop=${JSON.stringify(last?.lastStop)}`
    );
  };
}
