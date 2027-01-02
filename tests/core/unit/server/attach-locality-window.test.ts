/**
 * A set_breakpoint that arrives while a call that may change the session's
 * target is in flight (issue #1654, review rounds 1 and 2). An attach, or a
 * start or restart whose arguments are attach-shaped, holds the session's
 * claim from the moment the session manager accepts it; until it records where
 * its new target lives, the recorded locality is the previous run's. While
 * such a claim is held the run reads as not verified local, and when the call
 * ends, returning or throwing, the recorded facts are whatever it wrote, or the
 * previous run's untouched. An ordinary launch in flight keeps its local
 * checks (issue #851). A statement breakpoint is the probe: it is checked
 * against the file on this host only for a local target.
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
  'statement addressing is not supported for a target that is not verified to be on this host ' +
  "(the debuggee's loaded source may differ from the file on the mcp-debugger host); " +
  'use line addressing (file and line, without statement) instead.';

const DECLARES_COMMANDS: AdapterMetadata = {
  language: 'mock', displayName: 'Mock', version: '0.0.0', author: 'test', description: 'test',
  modes: { launch: true, attach: 'spawn', attachBy: ['processId'], attachTargetCommandKeys: ['processCreateCommands'] }
};

/** A promise the test releases: the call waits on it at one of its awaits. */
function gate<T>(value: T): { wait: () => Promise<T>; release: () => void } {
  let release!: () => void;
  const opened = new Promise<void>((resolve) => { release = resolve; });
  return { wait: () => opened.then(() => value), release };
}

describe('set_breakpoint while a call that may change the target is in flight (#1654)', () => {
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
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  async function setStatementBreakpoint(sessionId: string): Promise<Record<string, unknown>> {
    const raw = await callTool({
      method: 'tools/call',
      params: { name: 'set_breakpoint', arguments: { sessionId, file: FILE, statement: 'total = sum(prices)' } }
    }, { mcpReq: { signal: new AbortController().signal } });
    return JSON.parse(raw.content[0].text) as Record<string, unknown>;
  }

  const CHECKED_HERE = { success: true, line: 2, anchor: { statement: 'total = sum(prices)' } };
  const NOT_CHECKED = { success: false, error: UNKNOWN_HOST_REFUSAL };

  function startAttachShaped(sessionId: string, adapterLaunchConfig: Record<string, unknown>) {
    return core.sessionManager.startDebugging(
      sessionId, 'attach://remote', undefined, { request: 'attach', processId: 42 } as never, undefined, adapterLaunchConfig
    );
  }

  const withCommands = { processCreateCommands: ['gdb-remote 127.0.0.1:1234'] };

  describe('an attach-shaped start_debugging', () => {
    it.each([
      ['with processCreateCommands', withCommands, false],
      ['without a target-command key', {}, true]
    ])('%s: not checked while the declaration is read, then as the start recorded it', async (_, config, localAfter) => {
      const session = await core.sessionManager.createSession({ language: DebugLanguage.MOCK, executablePath: 'python' });
      const declaration = gate(DECLARES_COMMANDS);
      vi.mocked(dependencies.adapterRegistry.getFactoryMetadata).mockImplementationOnce(declaration.wait);
      const started = startAttachShaped(session.id, config);
      await vi.waitFor(() => expect(dependencies.adapterRegistry.getFactoryMetadata).toHaveBeenCalled());

      expect(await setStatementBreakpoint(session.id)).toMatchObject(NOT_CHECKED);

      declaration.release();
      expect((await started).success).toBe(true);
      // An ordinary direct start ends as before: checked against the file here.
      expect(await setStatementBreakpoint(session.id)).toMatchObject(localAfter ? CHECKED_HERE : NOT_CHECKED);
    });

    it.each([
      ['with processCreateCommands', withCommands, false],
      ['without a target-command key', {}, true]
    ])('%s: not checked while the start awaits its port, then as the start recorded it', async (_, config, localAfter) => {
      const session = await core.sessionManager.createSession({ language: DebugLanguage.MOCK, executablePath: 'python' });
      const port = gate(12345);
      vi.mocked(dependencies.mockNetworkManager.findFreePort).mockImplementationOnce(port.wait);
      const started = startAttachShaped(session.id, config);
      await vi.waitFor(() => expect(dependencies.mockNetworkManager.findFreePort).toHaveBeenCalled());

      // The start holds a claim that may change the target: not verified local,
      // with or without the key, until the start has ended.
      expect(await setStatementBreakpoint(session.id)).toMatchObject(NOT_CHECKED);
      port.release();
      expect((await started).success).toBe(true);
      expect(await setStatementBreakpoint(session.id)).toMatchObject(localAfter ? CHECKED_HERE : NOT_CHECKED);
    });

    it('that throws before the session changes leaves the previous run as it was', async () => {
      const session = await core.sessionManager.createSession({ language: DebugLanguage.MOCK, executablePath: 'python' });
      const managed = core.sessionManager.getSession(session.id)!;
      // The previous run: a local PID attach, whose files are checked here.
      managed.run.attachMode = true;
      managed.run.targetLocality = 'pid';
      const stop = vi.spyOn(core.sessionManager as unknown as { stopProxyPreservingSession: () => Promise<number> }, 'stopProxyPreservingSession')
        .mockRejectedValueOnce(new Error('teardown failed'));

      await expect(startAttachShaped(session.id, withCommands)).rejects.toThrow('teardown failed');
      expect(stop).toHaveBeenCalled();
      expect(managed.run).toMatchObject({ attachMode: true, targetLocality: 'pid' });
      expect(core.sessionManager.getSession(session.id)?.state).toBe(session.state);
      expect(await setStatementBreakpoint(session.id)).toMatchObject(CHECKED_HERE);
    });
  });

  describe('attach_to_process', () => {
    it.each([
      ['a session with no run', {}],
      ['a session whose last run was a local PID attach', { attachMode: true, targetLocality: 'pid' as const }]
    ])('on %s: not checked while the attach reads the declaration', async (_, previous) => {
      const session = await core.sessionManager.createSession({ language: DebugLanguage.MOCK, executablePath: 'python' });
      Object.assign(core.sessionManager.getSession(session.id)!.run, previous);
      // Before the attach, the previous run's facts decide: none, or local.
      expect(await setStatementBreakpoint(session.id)).toMatchObject(CHECKED_HERE);
      const declaration = gate(DECLARES_COMMANDS);
      vi.mocked(dependencies.adapterRegistry.getFactoryMetadata).mockImplementationOnce(declaration.wait);
      const attached = core.sessionManager.attachToProcess(session.id, {
        processId: 42, stopOnEntry: false, verifyTimeout: 50, adapterConfig: withCommands
      });
      await vi.waitFor(() => expect(dependencies.adapterRegistry.getFactoryMetadata).toHaveBeenCalled());

      expect(await setStatementBreakpoint(session.id)).toMatchObject(NOT_CHECKED);

      declaration.release();
      await attached;
    });
  });

  describe('restart_debugging replaying an attach-shaped start', () => {
    it('holds a claim that may change the target until it ends', async () => {
      const sm = core.sessionManager;
      const session = await sm.createSession({ language: DebugLanguage.MOCK, executablePath: 'python' });
      // The last start was attach-shaped; this run recorded no locality (a launch, as far as the readers go).
      sm.getSession(session.id)!.run.lastLaunch = {
        scriptPath: 'attach://remote', dapLaunchArgs: { request: 'attach', processId: 42 }, launchedAt: 1
      } as never;
      expect(await setStatementBreakpoint(session.id)).toMatchObject(CHECKED_HERE);
      // The replay's declaration read is held, then fails twice: the restart is refused, nothing replaced.
      const declaration = gate(undefined);
      vi.mocked(dependencies.adapterRegistry.getFactoryMetadata)
        .mockImplementationOnce(declaration.wait)
        .mockResolvedValueOnce(undefined);
      const restarted = sm.restartDebugging(session.id);
      await vi.waitFor(() => expect(dependencies.adapterRegistry.getFactoryMetadata).toHaveBeenCalled());

      expect(sm.targetChangeInFlight(session.id)).toBe(true);
      expect(await setStatementBreakpoint(session.id)).toMatchObject(NOT_CHECKED);

      declaration.release();
      expect((await restarted).success).toBe(false);
      expect(sm.targetChangeInFlight(session.id)).toBe(false);
    });
  });

  describe('a child session', () => {
    it("reads its tree's root's claim", async () => {
      const sm = core.sessionManager;
      const root = await sm.createSession({ language: DebugLanguage.MOCK, executablePath: 'python' });
      const child = await sm.createSession({ language: DebugLanguage.MOCK, executablePath: 'python' });
      // Adopted the way the core adopts one: the root's id, and the tree's one run record.
      Object.assign(sm.getSession(child.id)!, { parentSessionId: root.id, run: sm.getSession(root.id)!.run });
      // The attach's declaration read is held, then fails twice: refused before anything is replaced.
      const declaration = gate(undefined);
      vi.mocked(dependencies.adapterRegistry.getFactoryMetadata)
        .mockImplementationOnce(declaration.wait)
        .mockResolvedValueOnce(undefined);
      const attached = sm.attachToProcess(root.id, { processId: 42, stopOnEntry: false, adapterConfig: withCommands });
      await vi.waitFor(() => expect(dependencies.adapterRegistry.getFactoryMetadata).toHaveBeenCalled());

      expect(sm.targetChangeInFlight(child.id)).toBe(true);
      expect(await setStatementBreakpoint(child.id)).toMatchObject(NOT_CHECKED);

      declaration.release();
      expect((await attached).success).toBe(false);
      expect(sm.targetChangeInFlight(child.id)).toBe(false);
    });
  });

  describe('an ordinary launch in flight (issue #851)', () => {
    it.each([{}, withCommands])('restores local checks before waiting for the port with %j', async extras => {
      const session = await core.sessionManager.createSession({ language: DebugLanguage.MOCK, executablePath: 'python' });
      const port = gate(12345);
      vi.mocked(dependencies.mockNetworkManager.findFreePort).mockImplementationOnce(port.wait);
      const started = core.sessionManager.startDebugging(session.id, FILE, [], {}, false, extras);
      expect.soft(core.sessionManager.targetChangeInFlight(session.id)).toBe(true);
      await vi.waitFor(() => expect(dependencies.mockNetworkManager.findFreePort).toHaveBeenCalled());

      expect.soft(core.sessionManager.targetChangeInFlight(session.id)).toBe(false);
      expect.soft(await setStatementBreakpoint(session.id)).toMatchObject(CHECKED_HERE);
      port.release();
      expect((await started).success).toBe(true);
      // Stored while the launch was starting, and kept for the launched run.
      expect(core.sessionManager.getSession(session.id)?.breakpoints.size).toBe(1);
    });
  });
});
