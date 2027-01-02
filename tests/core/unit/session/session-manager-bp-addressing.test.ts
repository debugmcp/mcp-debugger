/**
 * Issue #271 — SessionManager layer for content-addressed breakpoints:
 * options-object setBreakpoint contract, requestedLine bookkeeping (loud
 * snapping), and sync-warning propagation.
 */
import { DapResponseError } from '../../../../src/proxy/dap-response-error.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SessionManager, SessionManagerConfig } from '../../../../src/session/session-manager.js';
import { DebugLanguage, ENGINE_GUARD_UNCHECKED_ENTRIES_FIELD, ENGINE_GUARD_UNCHECKED_FIELD, MockAdapterPolicy, type AdapterPolicy } from '@debugmcp/shared';
import { createMockDependencies, overridePolicy } from './session-manager-test-utils.js';
import { mergeLaunchArguments } from '../../../../src/session/launch/proxy-launcher.js';
import { reresolveAnchors } from '../../../../src/session/breakpoints/anchor-resolution.js';

describe('SessionManager - breakpoint addressing (#271)', () => {
  let sessionManager: SessionManager;
  let dependencies: ReturnType<typeof createMockDependencies>;
  let config: SessionManagerConfig;

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    dependencies = createMockDependencies();
    config = {
      logDirBase: '/tmp/test-sessions',
      defaultDapLaunchArgs: { stopOnEntry: true, justMyCode: true }
    };
    sessionManager = new SessionManager(config, dependencies);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    dependencies.mockProxyManager.reset();
  });

  async function createLaunchedSession(script = 'test.py') {
    const session = await sessionManager.createSession({
      language: DebugLanguage.MOCK,
      executablePath: 'python'
    });
    await sessionManager.startDebugging(session.id, script);
    await vi.runAllTimersAsync();
    return session;
  }

  it('accepts an options object and returns { breakpoint }', async () => {
    const session = await createLaunchedSession();

    const result = await sessionManager.setBreakpoint(session.id, {
      file: 'test.py',
      line: 10,
      condition: 'x > 1'
    });

    expect(result.breakpoint.file).toBe('test.py');
    expect(result.breakpoint.line).toBe(10);
    expect(result.breakpoint.condition).toBe('x > 1');
    expect(result.breakpoint.verified).toBe(true);
    expect(result.warning).toBeUndefined();
  });

  it('stores requestedLine and reflects the adapter-bound line after a snap', async () => {
    const session = await createLaunchedSession();
    dependencies.mockProxyManager.setDapRequestHandler(async (command, args) => {
      if (command === 'setBreakpoints') {
        return {
          success: true,
          body: {
            breakpoints: (args?.breakpoints ?? []).map((bp: { line: number }) => ({
              verified: true,
              line: bp.line + 1
            }))
          }
        };
      }
      return { success: true, body: {} };
    });

    const result = await sessionManager.setBreakpoint(session.id, {
      file: 'test.py',
      line: 12,
      requestedLine: 12
    });

    expect(result.breakpoint.line).toBe(13);
    expect(result.breakpoint.requestedLine).toBe(12);
    const [stored] = sessionManager.listBreakpoints(session.id);
    expect(stored.line).toBe(13);
    expect(stored.requestedLine).toBe(12);
  });

  it('does not record requestedLine when the caller omits it (line mode purity)', async () => {
    const session = await createLaunchedSession();

    const result = await sessionManager.setBreakpoint(session.id, {
      file: 'test.py',
      line: 10
    });

    expect(result.breakpoint.requestedLine).toBeUndefined();
    expect('requestedLine' in result.breakpoint).toBe(false);
  });

  describe('restart re-resolution of statement anchors', () => {
    function stubFileContent(content: string) {
      vi.mocked(dependencies.mockFileSystem.readFile).mockResolvedValue(content);
    }

    async function terminate() {
      dependencies.mockProxyManager.simulateEvent('terminated');
      await vi.runAllTimersAsync();
    }

    async function restart(sessionId: string) {
      const restartPromise = sessionManager.restartDebugging(sessionId);
      await vi.runAllTimersAsync();
      return restartPromise;
    }

    it('re-resolves an anchored breakpoint against the edited file', async () => {
      const session = await createLaunchedSession();
      await sessionManager.setBreakpoint(session.id, {
        file: 'test.py',
        line: 3,
        requestedLine: 3,
        anchor: { statement: 'total = sum(prices)' }
      });
      await terminate();

      // The edit inserted two lines above the anchored statement.
      stubFileContent('import x\nimport y\ndef f():\n    prices = load()\n    total = sum(prices)\n');
      const result = await restart(session.id);

      expect(result.success).toBe(true);
      const [stored] = sessionManager.listBreakpoints(session.id);
      expect(stored.line).toBe(5);
      expect(stored.requestedLine).toBe(5);
      const data = result.data as {
        anchorResolution?: { moved: Array<{ breakpointId: string; from: number; to: number }> };
      };
      expect(data.anchorResolution?.moved).toEqual([
        expect.objectContaining({ from: 3, to: 5 })
      ]);
      // The relaunch must carry the re-resolved line.
      const startCalls = dependencies.mockProxyManager.startCalls;
      expect(startCalls[1].initialBreakpoints).toEqual([
        expect.objectContaining({ line: 5 })
      ]);
    });

    describe('launch target selection (#1667)', () => {
      const commands = { processCreateCommands: ['opaque'] };
      const target = { targetCreateCommands: ['opaque'] };
      beforeEach(() => {
        vi.mocked(dependencies.adapterRegistry.getFactoryMetadata).mockResolvedValue({
          language: 'mock', displayName: 'Mock', version: '0', author: 'test', description: 'test',
          modes: { launch: true, attach: 'none', launchTargetCommandKeys: Object.keys({ ...commands, ...target }) }
        });
      });

      it('shares DAP precedence and reserved-key filtering with the proxy', () => {
        expect(mergeLaunchArguments({ stopOnEntry: true }, { stopOnEntry: false }, {
          request: 'attach', __attachMode: true, ...commands
        })).toEqual({ effectiveLaunchArgs: { stopOnEntry: false }, adapterExtras: commands });
      });

      it('uses an unfamiliar key on first load and names only supplied keys in the warning', async () => {
        const session = await sessionManager.createSession({ language: DebugLanguage.MOCK });
        const registry = dependencies.adapterRegistry;
        vi.mocked(registry.getFactoryMetadata).mockResolvedValue({
          ...registry.getAdapterInfo('mock')!,
          modes: { launch: true, attach: 'none', launchTargetCommandKeys: ['choose', 'other', 'empty'] }
        });
        const start = sessionManager.startDebugging(session.id, 'test.py', [], {}, false, {
          choose: 'opaque', other: false, empty: []
        });
        expect.soft(sessionManager.targetChangeInFlight(session.id)).toBe(true);
        const result = await start;
        expect.soft(sessionManager.getSession(session.id)!.run.targetLocality).toBe('unknown');
        expect(result.data?.warning).toMatch(/choose and other chose the launch target.*statement.*expectedContent.*stale-build.*line context/);
        expect(result.data?.warning).not.toMatch(/opaque|empty/);
      });

      it('records the awaited declaration even if the loaded factory predicted a plain launch', async () => {
        const session = await sessionManager.createSession({ language: DebugLanguage.MOCK });
        const registry = dependencies.adapterRegistry;
        registry.getLoadedFactory = () => ({
          getMetadata: () => registry.getAdapterInfo('mock')!, createAdapter: vi.fn(), validate: vi.fn()
        });
        const start = sessionManager.startDebugging(session.id, 'test.py', [], {}, false, commands);
        expect(sessionManager.targetChangeInFlight(session.id)).toBe(false);
        expect((await start).success).toBe(true);
        expect(sessionManager.getSession(session.id)!.run.targetLocality).toBe('unknown');
      });

      it('takes no claim for loaded modes without a declaration and still reads metadata', async () => {
        const session = await sessionManager.createSession({ language: DebugLanguage.MOCK });
        const registry = dependencies.adapterRegistry;
        const info = { ...registry.getAdapterInfo('mock')!, modes: { launch: true, attach: 'none' as const } };
        registry.getLoadedFactory = () => ({ getMetadata: () => info, createAdapter: vi.fn(), validate: vi.fn() });
        vi.mocked(registry.getFactoryMetadata).mockReset().mockResolvedValue(info);
        const start = sessionManager.startDebugging(session.id, 'test.py', [], {}, false, commands);
        expect(sessionManager.targetChangeInFlight(session.id)).toBe(false);
        const result = await start;
        expect(result.data?.warning ?? '').not.toContain('chose the launch target');
        expect(sessionManager.getSession(session.id)!.run.targetLocality).toBeUndefined();
        expect(registry.getFactoryMetadata).toHaveBeenCalledWith('mock');
      });

      it.each([
        ['defaults', commands, {}, {}, true],
        ['DAP overrides defaults', commands, { processCreateCommands: [] }, {}, false],
        ['DAP target', {}, target, {}, true],
        ['adapter overrides DAP', {}, target, { targetCreateCommands: [] }, false],
        ['adapter commands', {}, {}, commands, true],
        ['ordinary hooks', {}, {}, { initCommands: ['opaque'], preRunCommands: ['opaque'] }, false]
      ] as const)('%s determines the claim and replaces prior locality', async (_, defaults, dap, extras, changes) => {
        const registry = dependencies.adapterRegistry;
        const info = await registry.getFactoryMetadata('mock');
        registry.getLoadedFactory = () => ({ getMetadata: () => info!, createAdapter: vi.fn(), validate: vi.fn() });
        Object.assign(config.defaultDapLaunchArgs!, defaults);
        const session = await sessionManager.createSession({ language: DebugLanguage.MOCK });
        const run = sessionManager.getSession(session.id)!.run;
        run.targetLocality = 'pid';
        const started = sessionManager.startDebugging(session.id, 'test.py', [], { stopOnEntry: true, ...dap }, false, extras);
        expect.soft(sessionManager.targetChangeInFlight(session.id)).toBe(changes);
        expect((await started).success).toBe(true);
        expect(sessionManager.targetChangeInFlight(session.id)).toBe(false);
        expect(run.targetLocality).toBe(changes ? 'unknown' : undefined);
      });

      it.each([
        [[], false],
        [['chooseTarget'], true]
      ] as const)('uses the loaded factory declaration %j before yielding', async (keys, changes) => {
        const session = await sessionManager.createSession({ language: DebugLanguage.MOCK });
        const registry = dependencies.adapterRegistry;
        const info = {
          ...registry.getAdapterInfo('mock')!,
          modes: { launch: true, attach: 'none' as const, launchTargetCommandKeys: keys }
        };
        registry.getLoadedFactory = () => ({ getMetadata: () => info, createAdapter: vi.fn(), validate: vi.fn() });
        vi.mocked(registry.getFactoryMetadata).mockResolvedValue(info);
        const extras = changes ? { chooseTarget: ['opaque'] } : commands;
        const start = sessionManager.startDebugging(session.id, 'test.py', [], {}, false, extras);
        expect.soft(sessionManager.targetChangeInFlight(session.id)).toBe(changes);
        expect((await start).success).toBe(true);
        expect(sessionManager.getSession(session.id)!.run.targetLocality).toBe(changes ? 'unknown' : undefined);
      });

      it('replays command selection under the restart claim without reading host anchors', async () => {
        const session = await sessionManager.createSession({ language: DebugLanguage.MOCK });
        await sessionManager.setBreakpoint(session.id, {
          file: 'test.py', line: 3, requestedLine: 3, anchor: { statement: 'total = sum(prices)' }
        });
        await sessionManager.startDebugging(session.id, 'test.py', [], {}, false, commands);
        await terminate();
        const run = sessionManager.getSession(session.id)!.run;
        expect(run.targetLocality).toBe('unknown');
        vi.mocked(dependencies.mockFileSystem.readFile).mockClear();
        const replay = sessionManager.restartDebugging(session.id);
        expect.soft(sessionManager.targetChangeInFlight(session.id)).toBe(true);
        await vi.runAllTimersAsync();
        const result = await replay;
        expect(result.success).toBe(true);
        expect(result.data?.warning).toContain('processCreateCommands chose the launch target');
        expect.soft(run.targetLocality).toBe('unknown');
        expect(dependencies.mockFileSystem.readFile).not.toHaveBeenCalledWith('test.py', 'utf8');
        expect(sessionManager.targetChangeInFlight(session.id)).toBe(false);
      });

      it('preserves the run on preview and allows a launch with unreadable metadata', async () => {
        const session = await sessionManager.createSession({ language: DebugLanguage.MOCK });
        const run = sessionManager.getSession(session.id)!.run;
        run.targetLocality = 'pid';
        const preview = sessionManager.startDebugging(session.id, 'test.py', [], {}, true, commands);
        expect.soft(sessionManager.targetChangeInFlight(session.id)).toBe(false);
        await preview;
        expect(run.targetLocality).toBe('pid');
        expect(run.lastLaunch).toBeUndefined();
        vi.mocked(dependencies.adapterRegistry.getFactoryMetadata).mockRejectedValue(new Error('unavailable'));
        expect((await sessionManager.startDebugging(session.id, 'test.py', [], {}, false, commands)).success).toBe(true);
        expect(run.targetLocality).toBe('unknown');
      });
    });

    it('replays local anchors under its own attach-shaped restart claim', async () => {
      vi.mocked(dependencies.adapterRegistry.getFactoryMetadata).mockResolvedValue({
        language: 'mock', displayName: 'Mock', version: '0.0.0', author: 'test', description: 'test',
        modes: { launch: true, attach: 'spawn', attachBy: ['processId'], attachTargetCommandKeys: [] }
      });
      const session = await sessionManager.createSession({ language: DebugLanguage.MOCK, executablePath: 'python' });
      await sessionManager.setBreakpoint(session.id, {
        file: 'test.py', line: 3, requestedLine: 3, anchor: { statement: 'total = sum(prices)' }
      });
      await sessionManager.startDebugging(
        session.id, 'attach://remote', undefined, { request: 'attach', processId: 42 } as never
      );
      await vi.runAllTimersAsync();
      expect(sessionManager.getSession(session.id)?.run.targetLocality).toBeUndefined();
      await terminate();

      // The host copy moved the statement: a host read would move the breakpoint to 5.
      stubFileContent('import x\nimport y\ndef f():\n    prices = load()\n    total = sum(prices)\n');
      vi.mocked(dependencies.mockFileSystem.readFile).mockClear();
      const result = await restart(session.id);

      expect(result.success, result.error).toBe(true);
      expect(result.data).toMatchObject({ anchorResolution: { moved: [{ from: 3, to: 5 }] } });
    });

    // #1654 review, Major 2: a run whose target is not verified local is not
    // re-resolved against the file on this host, which may not be its source.
    it('keeps the lines of a run whose target is not verified local, and says why (#1654)', async () => {
      vi.mocked(dependencies.adapterRegistry.getFactoryMetadata).mockResolvedValue({
        language: 'mock', displayName: 'Mock', version: '0.0.0', author: 'test', description: 'test',
        modes: { launch: true, attach: 'spawn', attachBy: ['processId'], attachTargetCommandKeys: ['processCreateCommands'] }
      });
      const session = await sessionManager.createSession({ language: DebugLanguage.MOCK, executablePath: 'python' });
      await sessionManager.setBreakpoint(session.id, {
        file: 'test.py', line: 3, requestedLine: 3, anchor: { statement: 'total = sum(prices)' }
      });
      await sessionManager.startDebugging(
        session.id, 'attach://remote', undefined, { request: 'attach', processId: 42 } as never, undefined,
        { processCreateCommands: ['gdb-remote 127.0.0.1:1234'] }
      );
      await vi.runAllTimersAsync();
      expect(sessionManager.getSession(session.id)?.run.targetLocality).toBe('unknown');
      await terminate();

      // The host copy moved the statement: a host read would move the breakpoint to 5.
      stubFileContent('import x\nimport y\ndef f():\n    prices = load()\n    total = sum(prices)\n');
      vi.mocked(dependencies.mockFileSystem.readFile).mockClear();
      const result = await restart(session.id);

      expect(result.success, result.error).toBe(true);
      expect(dependencies.mockFileSystem.readFile).not.toHaveBeenCalledWith('test.py', 'utf8');
      const [stored] = sessionManager.listBreakpoints(session.id);
      expect(stored.line).toBe(3);
      expect(stored.message).toBe(
        `Anchor "total = sum(prices)" not re-resolved: the target is not verified to be on this host; breakpoint kept at line 3`
      );
      const data = result.data as {
        anchorResolution?: { moved: unknown[]; stale: Array<Record<string, unknown>> };
        warning?: string;
      };
      expect(data.anchorResolution).toEqual({
        moved: [],
        stale: [expect.objectContaining({
          line: 3, notReresolved: true, reason: "not re-resolved: the target is not verified to be on this host"
        })]
      });
      expect(data.warning).toContain(
        "1 statement anchor(s) not re-resolved: the target is not verified to be on this host, so the file on this host was not read; " +
        'those breakpoints kept their previous lines (see anchorResolution.stale).'
      );
      expect(dependencies.mockProxyManager.startCalls.at(-1)?.initialBreakpoints).toEqual([
        expect.objectContaining({ line: 3 })
      ]);
    });

    it.each([
      [{ attachMode: true, targetLocality: 'remote' as const }, "not re-resolved: this is a remote attach, and the file on this host may differ from the target's source"],
      [{ attachMode: true, targetLocality: 'unknown' as const }, "not re-resolved: the target is not verified to be on this host"],
      [{ attachMode: true }, "not re-resolved: the target is not verified to be on this host"]
    ])('reresolveAnchors reads no host file for the run %j, for any adapter (#1654)', async (run, reason) => {
      const readFile = vi.fn();
      const bp = { id: 'bp-1', file: '/src/a.py', line: 3, verified: false, anchor: { statement: 'x = 1' } };
      const resolution = await reresolveAnchors(
        { breakpoints: new Map([[bp.id, bp]]), run },
        { logger: dependencies.mockLogger, fileSystem: { readFile }, targetChangeInFlight: () => false }
      );
      expect(readFile).not.toHaveBeenCalled();
      expect(resolution).toEqual({
        moved: [],
        stale: [{ breakpointId: 'bp-1', file: '/src/a.py', line: 3, statement: 'x = 1', reason, notReresolved: true }]
      });
      expect(bp.line).toBe(3);
    });

    it.each([
      [{}],
      [{ attachMode: true, targetLocality: 'pid' as const }],
      [{ attachMode: true, targetLocality: 'loopback' as const }]
    ])('reresolveAnchors still reads the host file for the local run %j', async (run) => {
      const readFile = vi.fn().mockResolvedValue('y = 0\nx = 1\n');
      const bp = { id: 'bp-1', file: '/src/a.py', line: 3, verified: false, anchor: { statement: 'x = 1' } };
      const resolution = await reresolveAnchors(
        { breakpoints: new Map([[bp.id, bp]]), run },
        { logger: dependencies.mockLogger, fileSystem: { readFile }, targetChangeInFlight: () => false }
      );
      expect(readFile).toHaveBeenCalledWith('/src/a.py', 'utf8');
      expect(resolution?.moved).toEqual([expect.objectContaining({ from: 3, to: 2 })]);
    });

    it('keeps the stale line with a warning when the anchor no longer matches', async () => {
      const session = await createLaunchedSession();
      await sessionManager.setBreakpoint(session.id, {
        file: 'test.py',
        line: 3,
        requestedLine: 3,
        anchor: { statement: 'total = sum(prices)' }
      });
      await terminate();

      stubFileContent('def f():\n    prices = load()\n    grand_total = compute(prices)\n');
      const result = await restart(session.id);

      expect(result.success).toBe(true);
      const [stored] = sessionManager.listBreakpoints(session.id);
      expect(stored.line).toBe(3);
      expect(stored.message).toContain('not found');
      const data = result.data as {
        anchorResolution?: { stale: Array<{ breakpointId: string; line: number }> };
        warning?: string;
      };
      expect(data.anchorResolution?.stale).toHaveLength(1);
      expect(String(data.warning)).toMatch(/anchor/i);
    });

    it("keeps the stale-anchor note when the relaunch's re-send is refused (issue #754)", async () => {
      const session = await createLaunchedSession();
      await sessionManager.setBreakpoint(session.id, {
        file: 'test.py',
        line: 3,
        requestedLine: 3,
        anchor: { statement: 'total = sum(prices)' }
      });
      await terminate();
      stubFileContent('def f():\n    prices = load()\n    grand_total = compute(prices)\n');
      dependencies.mockProxyManager.setDapRequestHandler(async (command: string) => {
        if (command === 'setBreakpoints') {
          throw new DapResponseError({ seq: 1, type: 'response', request_seq: 1, success: false, command, message: 'Server is not available' });
        }
        return { success: true, body: {} };
      });

      const result = await restart(session.id);

      expect(result.success).toBe(true);
      const [stored] = sessionManager.listBreakpoints(session.id);
      // The refusal answered the re-send, not this breakpoint: our note wins.
      expect(stored.message).toContain('not found at restart');
      expect(stored.messageOrigin).toBe('curated');
      expect(String(result.data?.warning)).toMatch(/anchor/i);
      expect(String(result.data?.warning)).toContain(
        'The debugger refused the re-send of the breakpoints for test.py: Server is not available'
      );
    });

    it('stamps collision notes and returns a collision warning when a restart anchor collides on a one-per-line policy (issue #1593)', async () => {
      overridePolicy(sessionManager, { oneSourceBreakpointPerLine: true });
      vi.spyOn(sessionManager as unknown as { selectPolicy: (l: string) => AdapterPolicy }, 'selectPolicy')
        .mockReturnValue({ ...MockAdapterPolicy, oneSourceBreakpointPerLine: true } as AdapterPolicy);

      const session = await createLaunchedSession();
      const fixed = await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 5 });
      const anchored = await sessionManager.setBreakpoint(session.id, {
        file: 'test.py',
        line: 3,
        requestedLine: 3,
        anchor: { statement: 'total = sum(prices)' }
      });
      await terminate();

      // Move the anchored statement onto line 5, which is already held by `fixed`.
      stubFileContent('import x\nimport y\ndef f():\n    prices = load()\n    total = sum(prices)\n');
      const result = await restart(session.id);

      expect(result.success).toBe(true);
      const storedAnchored = sessionManager.listBreakpoints(session.id).find((b) => b.id === anchored.breakpoint.id)!;
      expect(storedAnchored.line).toBe(3);
      expect(storedAnchored.messageOrigin).toBe('curated');
      expect(storedAnchored.message).toContain(`line 5, which is already held by breakpoint ${fixed.breakpoint.id}`);
      const data = result.data as {
        anchorResolution?: { stale: Array<{ breakpointId: string; targetLine?: number; conflictingBreakpointId?: string }> };
        warning?: string;
      };
      expect(data.anchorResolution?.stale).toEqual([
        expect.objectContaining({
          breakpointId: anchored.breakpoint.id,
          targetLine: 5,
          conflictingBreakpointId: fixed.breakpoint.id
        })
      ]);
      expect(String(data.warning)).toContain('resolved to a line already held by another breakpoint');
    });

    it('disambiguates duplicate statements toward the breakpoint\'s previous line', async () => {
      const session = await createLaunchedSession();
      await sessionManager.setBreakpoint(session.id, {
        file: 'test.py',
        line: 6,
        requestedLine: 6,
        anchor: { statement: 'retry()' }
      });
      await terminate();

      // Matches at lines 2 and 7; previous line 6 is closer to 7.
      stubFileContent('def a():\n    retry()\n\n\ndef b():\n    x = 1\n    retry()\n');
      const result = await restart(session.id);

      expect(result.success).toBe(true);
      const [stored] = sessionManager.listBreakpoints(session.id);
      expect(stored.line).toBe(7);
      const data = result.data as {
        anchorResolution?: { moved: Array<{ from: number; to: number }> };
      };
      expect(data.anchorResolution?.moved).toEqual([
        expect.objectContaining({ from: 6, to: 7 })
      ]);
    });

    it('flags an ambiguous proximity re-anchor with candidates and a warning (issue #379)', async () => {
      const session = await createLaunchedSession();
      await sessionManager.setBreakpoint(session.id, {
        file: 'test.py',
        line: 6,
        requestedLine: 6,
        anchor: { statement: 'retry()' }
      });
      await terminate();

      // Matches at lines 2 and 7; nearLine (the old line 6) silently picks 7.
      // The re-anchor must say the pick was among multiple candidates.
      stubFileContent('def a():\n    retry()\n\n\ndef b():\n    x = 1\n    retry()\n');
      const result = await restart(session.id);

      expect(result.success).toBe(true);
      const data = result.data as {
        anchorResolution?: { moved: Array<{ from: number; to: number; candidates?: number[] }> };
        warning?: string;
      };
      expect(data.anchorResolution?.moved).toEqual([
        expect.objectContaining({ from: 6, to: 7, candidates: [2, 7] })
      ]);
      expect(String(data.warning)).toMatch(/multiple lines/i);
    });

    it('reports no anchorResolution when no breakpoint has an anchor', async () => {
      const session = await createLaunchedSession();
      await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 3 });
      await terminate();

      const result = await restart(session.id);

      expect(result.success).toBe(true);
      expect((result.data as { anchorResolution?: unknown }).anchorResolution).toBeUndefined();
    });
  });

  it('never leaks anchor or requestedLine into the DAP setBreakpoints payload', async () => {
    const session = await createLaunchedSession();
    let dapPayload: { breakpoints?: Array<Record<string, unknown>> } | undefined;
    dependencies.mockProxyManager.setDapRequestHandler(async (command, args) => {
      if (command === 'setBreakpoints') {
        dapPayload = args;
        return {
          success: true,
          body: {
            breakpoints: (args?.breakpoints ?? []).map((bp: { line: number }) => ({
              verified: true,
              line: bp.line
            }))
          }
        };
      }
      return { success: true, body: {} };
    });

    await sessionManager.setBreakpoint(session.id, {
      file: 'test.py',
      line: 6,
      requestedLine: 6,
      anchor: { statement: 'return total' }
    });

    expect(dapPayload?.breakpoints).toHaveLength(1);
    const sent = dapPayload!.breakpoints![0];
    expect('anchor' in sent).toBe(false);
    expect('requestedLine' in sent).toBe(false);
  });

  it('preserves requestedLine when a breakpoint event relocates the line', async () => {
    const session = await createLaunchedSession();
    dependencies.mockProxyManager.setDapRequestHandler(async (command, args) => {
      if (command === 'setBreakpoints') {
        return {
          success: true,
          body: {
            breakpoints: (args?.breakpoints ?? []).map((bp: { line: number }) => ({
              id: 77,
              verified: false,
              line: bp.line
            }))
          }
        };
      }
      return { success: true, body: {} };
    });

    await sessionManager.setBreakpoint(session.id, {
      file: 'test.py',
      line: 5,
      requestedLine: 5
    });

    dependencies.mockProxyManager.simulateEvent('breakpoint', {
      reason: 'changed',
      breakpoint: { id: 77, verified: true, line: 6, source: { path: 'test.py' } }
    });
    await vi.runAllTimersAsync();

    const [stored] = sessionManager.listBreakpoints(session.id);
    expect(stored.line).toBe(6);
    expect(stored.verified).toBe(true);
    expect(stored.requestedLine).toBe(5);
  });

  it('keeps the engine-wire funnel\'s "Not checked" note when a later breakpoint event verifies the breakpoint (issue #1487 follow-up)', async () => {
    const session = await createLaunchedSession();
    const note = 'Not checked (the check failed: guard bug); sent as written.';
    dependencies.mockProxyManager.setDapRequestHandler(async (command, args) => {
      if (command === 'setBreakpoints') {
        // What the funnel answers for an entry its guard could not decide: the engine's answer, stamped.
        return {
          success: true,
          // The funnel's note rides in a typed field of the answer, never in the adapter's message.
          body: { breakpoints: (args?.breakpoints ?? []).map((bp: { line: number }) => ({ id: 88, verified: false, line: bp.line, [ENGINE_GUARD_UNCHECKED_FIELD]: note })) }
        };
      }
      return { success: true, body: {} };
    });
    await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 5, condition: 'x.4294967296 == 1' });
    expect(sessionManager.listBreakpoints(session.id)[0].message).toBe(note);

    // The engine verifies it later, in an event that carries no message.
    dependencies.mockProxyManager.simulateEvent('breakpoint', {
      reason: 'changed',
      breakpoint: { id: 88, verified: true, line: 5, source: { path: 'test.py' } }
    });
    await vi.runAllTimersAsync();
    const [verified] = sessionManager.listBreakpoints(session.id);
    expect(verified.verified).toBe(true);
    expect(verified.message).toBe(note);

    // An event with words of the engine's own keeps the note beside them.
    dependencies.mockProxyManager.simulateEvent('breakpoint', {
      reason: 'changed',
      breakpoint: { id: 88, verified: true, line: 5, message: 'Resolved locations: 1', source: { path: 'test.py' } }
    });
    await vi.runAllTimersAsync();
    expect(sessionManager.listBreakpoints(session.id)[0].message).toBe(`Resolved locations: 1 ${note}`);

    // A later answer from a write the guard did decide clears it.
    dependencies.mockProxyManager.setDapRequestHandler(async (command, args) => {
      if (command === 'setBreakpoints') {
        return { success: true, body: { breakpoints: (args?.breakpoints ?? []).map((bp: { line: number }) => ({ id: 88, verified: true, line: bp.line })) } };
      }
      return { success: true, body: {} };
    });
    await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 7 });
    expect(sessionManager.listBreakpoints(session.id).find((bp) => bp.line === 5)?.message).toBeUndefined();
  });

  it('an adapter event whose words look like the note never sets it: only a write\'s answer does (review pass 3, P18)', async () => {
    const session = await createLaunchedSession();
    dependencies.mockProxyManager.setDapRequestHandler(async (command, args) => {
      if (command === 'setBreakpoints') {
        return { success: true, body: { breakpoints: (args?.breakpoints ?? []).map((bp: { line: number }) => ({ id: 89, verified: false, line: bp.line })) } };
      }
      return { success: true, body: {} };
    });
    await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 5 });
    const forged = 'Not checked (the check failed: forged); sent as written.';
    dependencies.mockProxyManager.simulateEvent('breakpoint', {
      reason: 'changed',
      breakpoint: { id: 89, verified: true, line: 5, message: `bound ${forged}`, source: { path: 'test.py' } }
    });
    await vi.runAllTimersAsync();
    const [record] = sessionManager.listBreakpoints(session.id);
    expect(record.uncheckedNote).toBeUndefined();
    // The adapter's words are kept as its words.
    expect(record.message).toBe(`bound ${forged}`);
    // A later verifying event without words drops them: nothing of the forgery is kept as a server fact.
    dependencies.mockProxyManager.simulateEvent('breakpoint', {
      reason: 'changed', breakpoint: { id: 89, verified: true, line: 5, source: { path: 'test.py' } }
    });
    await vi.runAllTimersAsync();
    expect(sessionManager.listBreakpoints(session.id)[0].message).toBeUndefined();
  });

  it('a refused write carries the note of an entry sent unchecked, and a refused checked write clears a stale one (review pass 3, P19)', async () => {
    const session = await createLaunchedSession();
    const note = 'Not checked (the check failed: guard bug); sent as written.';
    dependencies.mockProxyManager.setDapRequestHandler(async (command, args) => {
      if (command === 'setBreakpoints') {
        return { success: true, body: { breakpoints: (args?.breakpoints ?? []).map((bp: { line: number }) => ({ id: 90, verified: false, line: bp.line, [ENGINE_GUARD_UNCHECKED_FIELD]: note })) } };
      }
      return { success: true, body: {} };
    });
    await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 5 });
    expect(sessionManager.listBreakpoints(session.id)[0].uncheckedNote).toBe(note);

    // The engine refuses the whole re-send after the guard failed for the entry: the refusal keeps the entry's note.
    dependencies.mockProxyManager.setDapRequestHandler(async (command) => {
      if (command === 'setBreakpoints') {
        throw new DapResponseError({
          type: 'response', seq: 1, request_seq: 1, success: false, command, message: 'Not supported in noDebug mode.',
          body: { [ENGINE_GUARD_UNCHECKED_ENTRIES_FIELD]: [note, undefined] }
        });
      }
      return { success: true, body: {} };
    });
    await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 6 });
    const [five, six] = sessionManager.listBreakpoints(session.id);
    expect(five.message).toBe(`Not supported in noDebug mode. ${note}`);
    expect(five.uncheckedNote).toBe(note);
    expect(six.uncheckedNote).toBeUndefined();

    // A refused write the guard did decide: the stale note goes.
    dependencies.mockProxyManager.setDapRequestHandler(async (command) => {
      if (command === 'setBreakpoints') {
        throw new DapResponseError({ type: 'response', seq: 1, request_seq: 1, success: false, command, message: 'Not supported in noDebug mode.' });
      }
      return { success: true, body: {} };
    });
    await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 7 });
    const refusedAgain = sessionManager.listBreakpoints(session.id).find((bp) => bp.line === 5)!;
    expect(refusedAgain.uncheckedNote).toBeUndefined();
    expect(refusedAgain.message).toBe('Not supported in noDebug mode.');
  });

  describe('function breakpoints (#271 phase 3)', () => {
    function captureFunctionBreakpointRequests() {
      const payloads: Array<{ breakpoints: Array<Record<string, unknown>> }> = [];
      dependencies.mockProxyManager.setDapRequestHandler(async (command, args) => {
        if (command === 'setFunctionBreakpoints') {
          payloads.push(args);
          return {
            success: true,
            body: {
              breakpoints: (args?.breakpoints ?? []).map((_: unknown, i: number) => ({
                id: 900 + i,
                verified: true,
                line: 42,
                source: { path: 'test.py' }
              }))
            }
          };
        }
        return { success: true, body: { breakpoints: [] } };
      });
      return payloads;
    }

    it('stores the breakpoint and sends the whole session set (replace-all)', async () => {
      const session = await createLaunchedSession();
      const payloads = captureFunctionBreakpointRequests();

      const first = await sessionManager.setFunctionBreakpoint(session.id, {
        functionName: 'compute',
        condition: 'x > 1'
      });
      const second = await sessionManager.setFunctionBreakpoint(session.id, {
        functionName: 'main'
      });

      expect(first.breakpoint.functionName).toBe('compute');
      expect(first.warning).toBeUndefined();
      expect(payloads[0].breakpoints).toEqual([{ name: 'compute', condition: 'x > 1' }]);
      // replace-all: the second request carries BOTH function breakpoints
      expect(payloads[1].breakpoints).toEqual([
        { name: 'compute', condition: 'x > 1' },
        { name: 'main' }
      ]);
      expect(second.breakpoint.verified).toBe(true);
    });

    it('merges verified/adapterId/bound location from the response', async () => {
      const session = await createLaunchedSession();
      captureFunctionBreakpointRequests();

      const { breakpoint } = await sessionManager.setFunctionBreakpoint(session.id, {
        functionName: 'compute'
      });

      expect(breakpoint.verified).toBe(true);
      expect(breakpoint.adapterId).toBe(900);
      expect(breakpoint.boundLine).toBe(42);
      expect(breakpoint.boundFile).toBe('test.py');
      const [listed] = sessionManager.listFunctionBreakpoints(session.id);
      expect(listed.functionName).toBe('compute');
      expect(listed.verified).toBe(true);
    });

    it('returns a warning when the adapter rejects setFunctionBreakpoints', async () => {
      const session = await createLaunchedSession();
      dependencies.mockProxyManager.setDapRequestHandler(async (command) => {
        if (command === 'setFunctionBreakpoints') {
          throw new Error('unsupported by adapter');
        }
        return { success: true, body: { breakpoints: [] } };
      });

      const result = await sessionManager.setFunctionBreakpoint(session.id, {
        functionName: 'compute'
      });

      expect(result.breakpoint).toBeDefined();
      expect(result.warning).toContain('unsupported by adapter');
    });

    it('removeBreakpoint by id finds function breakpoints and re-syncs the remainder', async () => {
      const session = await createLaunchedSession();
      const payloads = captureFunctionBreakpointRequests();

      const { breakpoint: first } = await sessionManager.setFunctionBreakpoint(session.id, {
        functionName: 'compute'
      });
      await sessionManager.setFunctionBreakpoint(session.id, { functionName: 'main' });

      const removal = await sessionManager.removeBreakpoint(session.id, first.id);

      expect(removal.removed?.id).toBe(first.id);
      expect(payloads.at(-1)!.breakpoints).toEqual([{ name: 'main' }]);
      expect(sessionManager.listFunctionBreakpoints(session.id)).toHaveLength(1);
    });

    it('clearBreakpoints without a file clears function breakpoints too (empty replace-all)', async () => {
      const session = await createLaunchedSession();
      const payloads = captureFunctionBreakpointRequests();
      await sessionManager.setFunctionBreakpoint(session.id, { functionName: 'compute' });

      const result = await sessionManager.clearBreakpoints(session.id);

      expect(result.cleared).toBeGreaterThanOrEqual(1);
      expect(payloads.at(-1)!.breakpoints).toEqual([]);
      expect(sessionManager.listFunctionBreakpoints(session.id)).toHaveLength(0);
    });

    it('clearBreakpoints scoped to a file leaves function breakpoints alone', async () => {
      const session = await createLaunchedSession();
      captureFunctionBreakpointRequests();
      await sessionManager.setFunctionBreakpoint(session.id, { functionName: 'compute' });
      await sessionManager.setBreakpoint(session.id, { file: 'test.py', line: 3 });

      await sessionManager.clearBreakpoints(session.id, 'test.py');

      expect(sessionManager.listFunctionBreakpoints(session.id)).toHaveLength(1);
    });
  });

  it('propagates the sync warning when the adapter rejects setBreakpoints', async () => {
    const session = await createLaunchedSession();
    dependencies.mockProxyManager.setDapRequestHandler(async (command) => {
      if (command === 'setBreakpoints') {
        throw new Error('adapter exploded');
      }
      return { success: true, body: {} };
    });

    const result = await sessionManager.setBreakpoint(session.id, {
      file: 'test.py',
      line: 10
    });

    expect(result.breakpoint).toBeDefined();
    expect(result.warning).toContain('adapter exploded');
  });
});
