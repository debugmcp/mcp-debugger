/**
 * A set_breakpoint that arrives while an attach-shaped start_debugging is
 * still starting (issue #1654, review Major 1). Whether a command list chose
 * the target is known only once the start has read the language's declaration
 * and resolved its arguments; until then the run reads as not verified local,
 * and from the moment the session is INITIALIZING it reads as what the start
 * resolved. A statement breakpoint is the probe: it is checked against the
 * file on this host only for a local target.
 *
 * Real dispatch over the real SessionManager and store (mock proxy).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Stats } from 'fs';
import { DebugLanguage, type AdapterMetadata } from '@debugmcp/shared';
import { DebugMcpServer } from '../../../../src/server.js';
import { registerToolHandlers } from '../../../../src/server/tool-dispatch.js';
import { createProductionDependencies, type Dependencies } from '../../../../src/container/dependencies.js';
import { createMockDependencies } from '../session/session-manager-test-utils.js';

vi.mock('../../../../src/container/dependencies.js');

type Handler = (request: unknown, callCtx?: unknown) => Promise<{ content: Array<{ text: string }> }>;

const FILE = '/src/app.py';
const SOURCE = 'def f():\n    total = sum(prices)\n';
const UNKNOWN_HOST_REFUSAL =
  'statement addressing is not supported for an attach session whose target host is not known ' +
  "(the debuggee's loaded source may differ from the file on the mcp-debugger host); " +
  'use line addressing (file and line, without statement) instead.';

const DECLARES_COMMANDS: AdapterMetadata = {
  language: 'mock', displayName: 'Mock', version: '0.0.0', author: 'test', description: 'test',
  modes: { launch: true, attach: 'spawn', attachBy: ['processId'], attachTargetCommandKeys: ['processCreateCommands'] }
};

/** A promise the test releases: the start waits on it at one of its awaits. */
function gate<T>(value: T): { wait: () => Promise<T>; release: () => void } {
  let release!: () => void;
  const opened = new Promise<void>((resolve) => { release = resolve; });
  return { wait: () => opened.then(() => value), release };
}

describe('set_breakpoint while an attach-shaped start_debugging starts (#1654)', () => {
  let core: DebugMcpServer;
  let dependencies: ReturnType<typeof createMockDependencies>;
  let callTool: Handler;

  beforeEach(() => {
    dependencies = createMockDependencies();
    vi.mocked(dependencies.mockFileSystem.readFile).mockResolvedValue(SOURCE);
    vi.mocked(dependencies.mockFileSystem.stat).mockResolvedValue({ isFile: () => true, size: SOURCE.length, mtimeMs: 1 } as Stats);
    vi.mocked(dependencies.adapterRegistry.getFactoryMetadata).mockResolvedValue(DECLARES_COMMANDS);
    vi.mocked(createProductionDependencies).mockReturnValue(dependencies as unknown as Dependencies);
    core = new DebugMcpServer();
    let handler: Handler | undefined;
    registerToolHandlers({
      setRequestHandler: (method: string, registered: Handler) => {
        if (method === 'tools/call') handler = registered;
      }
    } as never, core);
    callTool = handler!;
    const ops = core.sessionManager as unknown as { launchReadyCeilingMs: number; launchHoldMs: number };
    ops.launchReadyCeilingMs = 20;
    ops.launchHoldMs = 5;
  });

  afterEach(async () => {
    await core?.sessionManager.closeAllSessions().catch(() => undefined);
    vi.clearAllMocks();
  });

  async function setStatementBreakpoint(sessionId: string): Promise<Record<string, unknown>> {
    const raw = await callTool({
      method: 'tools/call',
      params: { name: 'set_breakpoint', arguments: { sessionId, file: FILE, statement: 'total = sum(prices)' } }
    }, { mcpReq: { signal: new AbortController().signal } });
    return JSON.parse(raw.content[0].text) as Record<string, unknown>;
  }

  function start(sessionId: string, adapterLaunchConfig: Record<string, unknown>) {
    return core.sessionManager.startDebugging(
      sessionId, 'attach://remote', undefined, { request: 'attach', processId: 42 } as never, undefined, adapterLaunchConfig
    );
  }

  const withCommands = { processCreateCommands: ['gdb-remote 127.0.0.1:1234'] };

  it.each([
    ['with processCreateCommands', withCommands, false],
    ['without a target-command key', {}, true]
  ])('%s: refused while the declaration is read, then as the start resolved it', async (_, config, localAfter) => {
    const session = await core.sessionManager.createSession({ language: DebugLanguage.MOCK, executablePath: 'python' });
    const declaration = gate(DECLARES_COMMANDS);
    vi.mocked(dependencies.adapterRegistry.getFactoryMetadata).mockImplementationOnce(declaration.wait);
    const started = start(session.id, config);
    await vi.waitFor(() => expect(dependencies.adapterRegistry.getFactoryMetadata).toHaveBeenCalled());

    // Not yet known whether commands chose the target: not verified local.
    expect(await setStatementBreakpoint(session.id)).toMatchObject({ success: false, error: UNKNOWN_HOST_REFUSAL });

    declaration.release();
    expect((await started).success).toBe(true);
    const after = await setStatementBreakpoint(session.id);
    if (localAfter) {
      // An ordinary direct start ends as before: checked against the file here.
      expect(after).toMatchObject({ success: true, line: 2, anchor: { statement: 'total = sum(prices)' } });
    } else {
      expect(after).toMatchObject({ success: false, error: UNKNOWN_HOST_REFUSAL });
    }
  });

  it.each([
    ['with processCreateCommands', withCommands, false],
    ['without a target-command key', {}, true]
  ])('%s: answered as the start resolved it while the start awaits its port', async (_, config, local) => {
    const session = await core.sessionManager.createSession({ language: DebugLanguage.MOCK, executablePath: 'python' });
    const port = gate(12345);
    vi.mocked(dependencies.mockNetworkManager.findFreePort).mockImplementationOnce(port.wait);
    const started = start(session.id, config);
    await vi.waitFor(() => expect(dependencies.mockNetworkManager.findFreePort).toHaveBeenCalled());

    const during = await setStatementBreakpoint(session.id);
    if (local) {
      expect(during).toMatchObject({ success: true, line: 2 });
    } else {
      expect(during).toMatchObject({ success: false, error: UNKNOWN_HOST_REFUSAL });
    }
    port.release();
    expect((await started).success).toBe(true);
  });
});
