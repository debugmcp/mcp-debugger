import { describe, expect, it, vi } from 'vitest';
import { SessionState } from '@debugmcp/shared';
import { registerToolHandlers } from '../../../../src/server/tool-dispatch.js';
import { TOOL_HANDLERS } from '../../../../src/server/handlers/index.js';
import type { ToolContext } from '../../../../src/server/tool-context.js';
import { jsonResult, type ToolResult } from '../../../../src/server/tool-result.js';
import type { ToolDefinition } from '../../../../src/server/tool-schemas.js';
import { stopPublication } from '../../../../src/session/inspection/arrival.js';

// Keep dispatch real. The table supplies deterministic answers without running
// adapters. The alias tests below exercise the actual handlers.
vi.mock('../../../../src/server/handlers/index.js', async (importOriginal) => {
  const { TOOL_HANDLERS } = await importOriginal<typeof import('../../../../src/server/handlers/index.js')>();
  return {
    TOOL_HANDLERS: Object.fromEntries(Object.entries(TOOL_HANDLERS).map(([name, handler]) => [name, vi.fn(handler)]))
  };
});

const ctx = {
  environment: { get: () => undefined },
  logger: { info: vi.fn(), debug: vi.fn(), error: vi.fn() },
  getSessionName: () => 'test',
  getSupportedLanguagesAsync: async () => ['mock'],
  sessionManager: {
    getSession: () => undefined,
    idleCloseInFlight: () => undefined,
    holdForCall: () => undefined,
    idleExpiryOf: () => undefined,
    hotReload: async () => ({ success: true })
  },
  startDebugging: async () => ({ success: true })
} as unknown as ToolContext;

const handlers = new Map<string, (request: unknown) => Promise<unknown>>();
registerToolHandlers({
  setRequestHandler: (method: string, handler: (request: unknown) => Promise<unknown>) => handlers.set(method, handler)
} as never, ctx);
const { tools } = await handlers.get('tools/list')!({}) as { tools: ToolDefinition[] };

async function call(name: string, args: Record<string, unknown>) {
  const result = await handlers.get('tools/call')!({
    method: 'tools/call', params: { name, arguments: args, _meta: { progressToken: 1 } }
  }) as ToolResult;
  return JSON.parse(result.content[0].text);
}

describe('undeclared tool arguments', () => {
  it.each(tools)('$name names the unused key and preserves the answer', async ({ name, inputSchema }) => {
    const args = Object.fromEntries((inputSchema.required ?? []).map(key => [key, 'value']));
    const handler = vi.mocked(TOOL_HANDLERS[name]);
    const answer = jsonResult({ success: true, data: { value: 42 } });
    handler.mockResolvedValueOnce(answer).mockResolvedValueOnce(answer);
    const clean = await call(name, { ...args });
    expect(clean.warning).toBeUndefined();
    const extra = { ...args, bogusArgument: 'private value' };
    const { warning, ...rest } = await call(name, extra);
    expect(warning).toContain(name + ' has no argument "bogusArgument"');
    expect(warning).not.toContain('private value');
    expect(rest).toEqual(clean);
    expect(handler.mock.lastCall?.[1]).toHaveProperty('bogusArgument', 'private value');
  });

  const bp = { sessionId: 's', file: 'main.py', line: 1 };
  async function breakpointWarning(extra: Record<string, unknown>): Promise<string> {
    vi.mocked(TOOL_HANDLERS.set_breakpoint).mockResolvedValueOnce(jsonResult({ success: true }));
    const answer = await call('set_breakpoint', { ...bp, ...extra });
    expect(answer.success).toBe(true);
    return answer.warning;
  }

  it('truncates a megabyte name before echoing it', async () => {
    const warning = await breakpointWarning({ ['x'.repeat(1024 * 1024)]: true });
    expect(warning.length).toBeLessThan(500);
    expect(warning).toContain('"' + 'x'.repeat(63) + '…"');
  });

  it('quotes and escapes control characters even at the truncation boundary', async () => {
    const prefix = '"\n\t' + '\x01'.repeat(60);
    const warning = await breakpointWarning({ [prefix + 'suffix']: true });
    expect(warning).toContain(JSON.stringify(prefix + '…'));
  });

  it('lists and suggests only the first ten of 5000 unused keys', async () => {
    const keys = Array.from({ length: 5000 }, (_, i) => 'condition' + i);
    const warning = await breakpointWarning(Object.fromEntries(keys.map(key => [key, 1])));
    expect(warning.length).toBeLessThan(1200);
    expect(warning).toContain('"condition9" and 4990 more');
    expect(warning).not.toContain('"condition10"');
    expect(warning.match(/Did you mean/g)).toHaveLength(10);
  });

  it('suggests a spelling two characters longer', async () => {
    expect(await breakpointWarning({ conditn: 1 })).toContain('Did you mean "condition"?');
  });

  it('lists all declared names in schema order', async () => {
    const schema = tools.find(tool => tool.name === 'set_breakpoint')!.inputSchema;
    const names = Object.keys(schema.properties ?? {}).join(', ');
    expect(await breakpointWarning({ other: 1 })).toContain(`Its arguments are: ${names}.`);
  });

  it('groups unused keys and suggests the closest declared spelling', async () => {
    vi.mocked(TOOL_HANDLERS.set_breakpoint).mockResolvedValueOnce(jsonResult({ success: true, warning: 'Moved.' }));
    const { warning } = await call('set_breakpoint', { ...bp, hitCondition: '4', conditon: false });
    expect(warning).toContain('"hitCondition"');
    expect(warning).toContain('"conditon"');
    expect(warning).toContain('Did you mean "condition"?');
    expect(warning).toContain('Moved.');
    expect(warning.match(/set_breakpoint/g)).toHaveLength(1);
    expect(warning).toContain('has no arguments named "hitCondition", "conditon"; they were not used.');
    expect(warning).toContain('For "conditon": Did you mean "condition"?');
  });

  it('keeps the error and its existing warning', async () => {
    vi.mocked(TOOL_HANDLERS.set_breakpoint).mockResolvedValueOnce(jsonResult({
      success: false, error: 'failed', warning: 'Original.'
    }));
    expect(await call('set_breakpoint', { ...bp, extra: null })).toEqual({
      success: false, error: 'failed', warning: expect.stringMatching(/Original.*"extra"/)
    });
  });

  it('warns on the replacement answer when the stop changes', async () => {
    vi.mocked(TOOL_HANDLERS.get_stack_trace).mockImplementationOnce(async () => {
      stopPublication.getStore()!.finish = () => ({ state: SessionState.RUNNING, message: 'Changed.' });
      return jsonResult({ success: true, frames: [] });
    });
    expect(await call('get_stack_trace', { sessionId: 's', bogus: 1 })).toEqual({
      success: true, state: 'running', message: 'Changed.', warning: expect.stringContaining('"bogus"')
    });
  });

  it('uses the canonical schema alongside the alias deprecation', async () => {
    const args = { sessionId: 's', classesDir: 'classes' };
    const clean = await call('redefine_classes', args);
    expect(clean.warning).toContain('deprecated alias');
    expect(clean.warning).not.toContain('no argument');
    const { warning } = await call('redefine_classes', { ...args, bogus: 1 });
    expect(warning).toContain('"bogus"');
    expect(warning).toContain(clean.warning);
  });

  it('leaves the three launch aliases to intake', async () => {
    const { warning } = await call('start_debugging', {
      sessionId: 's', scriptPath: 'main.py', justMyCode: true, noDebug: false, stopOnEntry: true
    });
    for (const key of ['justMyCode', 'noDebug', 'stopOnEntry']) expect(warning).toContain('Read top-level ' + key);
    expect(warning).not.toContain('no argument');
  });

  it('ignores undefined, envelope fields and nested free-form keys', async () => {
    const launch = await call('start_debugging', {
      sessionId: 's', scriptPath: 'main.py', extra: undefined,
      dapLaunchArgs: { custom: 1 }, adapterLaunchConfig: { custom: 1 }
    });
    expect(launch.warning).toBeUndefined();
    vi.mocked(TOOL_HANDLERS.attach_to_process).mockResolvedValueOnce(jsonResult({ success: true }));
    expect((await call('attach_to_process', { sessionId: 's', port: 1, adapterConfig: { custom: 1 } })).warning).toBeUndefined();
  });

  it('checks supplied names before coercion and ignores inherited schema properties', async () => {
    vi.mocked(TOOL_HANDLERS.list_debug_sessions).mockResolvedValueOnce(jsonResult({ success: true }));
    const { warning } = await call('list_debug_sessions', { line: 'null', constructor: 0, noDebug: false });
    expect(warning).toContain('"line"');
    expect(warning).toContain('"constructor"');
    expect(warning).toContain('"noDebug"');
    expect(warning).toContain('takes no arguments');
  });
});
