/**
 * Policy-driven adapter-noise suppression in output capture (issue #361):
 * the session manager consults the language policy's
 * shouldSuppressOutputEvent hook after the telemetry drop, so LLDB's DWARF
 * spew never reaches the rust/cpp output buffer while normal stderr does.
 * Also covers the observe-and-record sibling annotateOutputEvent (issue #441).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SessionManager, SessionManagerConfig } from '../../../../src/session/session-manager.js';
import { exitOutputTail } from '../../../../src/session/breakpoints/launch-warnings.js';
import { DebugLanguage, JsDebugAdapterPolicy, RustAdapterPolicy } from '@debugmcp/shared';
import { createMockDependencies, overridePolicy } from './session-manager-test-utils.js';
import { FakeDebugAdapter } from '../../../test-utils/fakes/fake-debug-adapter.js';

const DWARF_NOISE =
  "error: hello_world.exe 0x00002b54: DW_TAG_member '_M_local_buf' refers to type 0x0000000000010ac0 which extends beyond the bounds of 0x00002b4b\n";

describe('SessionManager - adapter-noise output suppression (issue #361)', () => {
  let sessionManager: SessionManager;
  let dependencies: ReturnType<typeof createMockDependencies>;

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    dependencies = createMockDependencies();
    const config: SessionManagerConfig = {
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

  async function launch(language: DebugLanguage) {
    const session = await sessionManager.createSession({ language, executablePath: 'x' });
    await sessionManager.startDebugging(session.id, 'main');
    await vi.runAllTimersAsync();
    return session;
  }

  it('captures the unique logpoint at receipt, including across removal and replacement', async () => {
    const { id } = await launch(DebugLanguage.RUST);
    const bp = { file: 'main.rs', line: 8, logMessage: 'same' };
    const set = async () => (await sessionManager.setBreakpoint(id, bp)).breakpoint.id;
    const event = { category: 'console', output: 'same', source: { path: bp.file }, line: bp.line };
    const emit = (body: object) => dependencies.mockProxyManager.emit('output', body);
    const old = await set();
    emit(event);
    await sessionManager.removeBreakpoint(id, old);
    const replacement = await set();
    expect(replacement).not.toBe(old);
    emit(event);
    emit({ ...event, category: 'stdout' });
    emit({ ...event, source: { path: 'other/main.rs' } });
    emit({ ...event, line: 9 });
    emit({ category: 'console', output: 'same' });
    await set();
    emit(event);
    const entries = sessionManager.getSession(id)!.outputBuffer!.read(0, 100).entries;
    expect(entries.slice(0, 2).map(e => e.breakpointId)).toEqual([old, replacement]);
    expect(entries).toHaveLength(7);
    for (const entry of entries.slice(2)) expect(entry).not.toHaveProperty('breakpointId');
  });

  it('keeps a queued producer id after removal and maps a numeric engine id only when known', async () => {
    const { id } = await launch(DebugLanguage.MOCK);
    overridePolicy(sessionManager, { logpoints: JsDebugAdapterPolicy.logpoints });
    const session = sessionManager.getSession(id)!;
    const bp = { file: 'main', line: 8, logMessage: 'same', verified: true };
    session.breakpoints.set('new', { ...bp, id: 'new', adapterId: 0 });
    const emit = (fields: object) => dependencies.mockProxyManager.emit('output', { category: 'console', output: 'same', ...fields });
    emit({ data: { mcpBreakpointId: 'old' } });
    emit({ breakpointId: 0 });
    emit({ breakpointId: 9, source: { path: 'main' }, line: 8 });
    emit({ source: { path: 'main' }, line: 8 });
    expect(session.outputBuffer!.readTail(4).entries.map(e => e.breakpointId)).toEqual(['old', 'new', undefined, undefined]);
  });

  it.each([DebugLanguage.DART, DebugLanguage.PYTHON])('excludes program output on a logpoint line for %s', async language => {
    const { id } = await launch(language);
    const session = sessionManager.getSession(id)!;
    session.breakpoints.set('lp', { file: 'main', line: 8, id: 'lp', logMessage: 'same', verified: true });
    const event = { output: 'same', source: { path: 'main' }, line: 8 };
    dependencies.mockProxyManager.emit('output', { ...event, category: language === DebugLanguage.DART ? 'console' : 'stdout' });
    expect(session.outputBuffer!.readTail(1).entries[0]).not.toHaveProperty('breakpointId');
    dependencies.mockProxyManager.emit('output', event);
    expect(session.outputBuffer!.readTail(1).entries[0].breakpointId).toBe(language === DebugLanguage.DART ? 'lp' : undefined);
  });

  it('drops LLDB DWARF-parser stderr noise for rust sessions', async () => {
    const session = await launch(DebugLanguage.RUST);

    dependencies.mockProxyManager.emit('output', { category: 'stderr', output: DWARF_NOISE });
    dependencies.mockProxyManager.emit('output', { category: 'stderr', output: 'real stderr line\n' });
    dependencies.mockProxyManager.emit('output', { category: 'stdout', output: 'Hello, world!\n' });

    const outputs = sessionManager.getSession(session.id)!.outputBuffer!.read(0, 100).entries.map(e => e.output);
    expect(outputs).toEqual(['real stderr line\n', 'Hello, world!\n']);
  });

  it('keeps identical text for languages whose policy declares no suppression', async () => {
    const session = await launch(DebugLanguage.MOCK);

    dependencies.mockProxyManager.emit('output', { category: 'stderr', output: DWARF_NOISE });

    const outputs = sessionManager.getSession(session.id)!.outputBuffer!.read(0, 100).entries.map(e => e.output);
    expect(outputs).toEqual([DWARF_NOISE]);
  });

  describe('adapter degradation annotation (issue #441)', () => {
    const LANG_SUPPORT_FAILURE =
      "Failed to initialize language support for rust [Errno 2] No such file or directory: 'rustc'\n";

    it('keeps the raw line, appends one attributed warning entry, and records the notice', async () => {
      const session = await launch(DebugLanguage.RUST);

      dependencies.mockProxyManager.emit('output', { category: 'console', output: LANG_SUPPORT_FAILURE });

      const managed = sessionManager.getSession(session.id)!;
      const outputs = managed.outputBuffer!.read(0, 100).entries.map(e => e.output);
      expect(outputs[0]).toBe(LANG_SUPPORT_FAILURE);
      expect(outputs[1]).toMatch(/^\[mcp-debugger\] Warning: Rust type summaries are unavailable/);
      expect(outputs).toHaveLength(2);
      expect(managed.adapterNotices).toHaveLength(1);
      expect(managed.adapterNotices![0]).toContain('CODELLDB_RUST_SYSROOT');
    });

    it('dedupes a repeated failure line — one notice, one warning entry', async () => {
      const session = await launch(DebugLanguage.RUST);

      dependencies.mockProxyManager.emit('output', { category: 'console', output: LANG_SUPPORT_FAILURE });
      dependencies.mockProxyManager.emit('output', { category: 'console', output: LANG_SUPPORT_FAILURE });

      const managed = sessionManager.getSession(session.id)!;
      const warnings = managed.outputBuffer!.read(0, 100).entries
        .filter(e => e.output.startsWith('[mcp-debugger] Warning:'));
      expect(warnings).toHaveLength(1);
      expect(managed.adapterNotices).toHaveLength(1);
    });

    it('leaves languages without the hook untouched', async () => {
      const session = await launch(DebugLanguage.MOCK);

      dependencies.mockProxyManager.emit('output', { category: 'console', output: LANG_SUPPORT_FAILURE });

      const managed = sessionManager.getSession(session.id)!;
      const outputs = managed.outputBuffer!.read(0, 100).entries.map(e => e.output);
      expect(outputs).toEqual([LANG_SUPPORT_FAILURE]);
      expect(managed.adapterNotices ?? []).toHaveLength(0);
    });

    it('joins a pre-resolution notice into the start_debugging warning', async () => {
      const session = await sessionManager.createSession({
        language: DebugLanguage.RUST,
        executablePath: 'x'
      });
      // The output handler attaches before proxy start, so a line emitted at
      // 'initialized' (fired during start) always precedes launch resolution.
      dependencies.mockProxyManager.once('initialized', () => {
        dependencies.mockProxyManager.emit('output', { category: 'console', output: LANG_SUPPORT_FAILURE });
      });

      const result = await sessionManager.startDebugging(session.id, 'main');
      await vi.runAllTimersAsync();

      expect(result.success).toBe(true);
      expect((result.data as { warning?: string }).warning).toContain('Rust type summaries are unavailable');
    });

    it('still captures output when the annotation hook throws', async () => {
      const spy = vi.spyOn(RustAdapterPolicy, 'annotateOutputEvent').mockImplementation(() => {
        throw new Error('hook exploded');
      });
      try {
        const session = await launch(DebugLanguage.RUST);

        dependencies.mockProxyManager.emit('output', { category: 'console', output: LANG_SUPPORT_FAILURE });

        const managed = sessionManager.getSession(session.id)!;
        const outputs = managed.outputBuffer!.read(0, 100).entries.map(e => e.output);
        expect(outputs).toEqual([LANG_SUPPORT_FAILURE]);
        expect(managed.adapterNotices ?? []).toHaveLength(0);
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('worker-forwarded adapter notices (issue #746)', () => {
    it('keeps preparation notices after the launch reset even when an output subscriber throws (#709)', async () => {
      const adapter = Object.assign(new FakeDebugAdapter(), {
        consumeLaunchConfigDiagnostics: () => [{ key: 'outFiles', message: 'expected an array of strings; using the default' }]
      });
      vi.mocked(dependencies.adapterRegistry!.create).mockResolvedValue(adapter);
      const session = await sessionManager.createSession({ language: DebugLanguage.MOCK });
      sessionManager.on('output-captured', () => { throw new Error('subscriber blew up'); });

      const result = await sessionManager.startDebugging(session.id, 'main', undefined, undefined, false, { outFiles: 'bad' });
      await vi.runAllTimersAsync();

      expect(result.success).toBe(true);
      const managed = sessionManager.getSession(session.id)!;
      expect(managed.adapterNotices).toEqual(['adapterLaunchConfig.outFiles: expected an array of strings; using the default']);
      expect(managed.outputBuffer!.read(0, 100).entries).toHaveLength(1);
      expect(result.data?.warning).toBe(managed.adapterNotices![0]);
    });

    it('contains a throwing output-captured subscriber, as the output path does', async () => {
      const session = await launch(DebugLanguage.PYTHON);
      sessionManager.on('output-captured', () => {
        throw new Error('subscriber blew up');
      });

      expect(() =>
        dependencies.mockProxyManager.emit('adapter-notice', 'setBreakpoints refused under noDebug: nope')
      ).not.toThrow();

      const managed = sessionManager.getSession(session.id)!;
      expect(managed.adapterNotices).toEqual(['setBreakpoints refused under noDebug: nope']);
    });

    it('records a notice the worker forwards like a policy annotation: session + one attributed entry', async () => {
      const session = await launch(DebugLanguage.PYTHON);

      dependencies.mockProxyManager.emit(
        'adapter-notice',
        'setBreakpoints refused under noDebug: Internal debugger error: Not supported in noDebug mode.'
      );
      // A repeat is one notice.
      dependencies.mockProxyManager.emit(
        'adapter-notice',
        'setBreakpoints refused under noDebug: Internal debugger error: Not supported in noDebug mode.'
      );

      const managed = sessionManager.getSession(session.id)!;
      expect(managed.adapterNotices).toEqual([
        'setBreakpoints refused under noDebug: Internal debugger error: Not supported in noDebug mode.'
      ]);
      const outputs = managed.outputBuffer!.read(0, 100).entries.map(e => e.output);
      expect(outputs).toEqual([
        '[mcp-debugger] Warning: setBreakpoints refused under noDebug: Internal debugger error: Not supported in noDebug mode.\n'
      ]);
    });
  });

  describe('output category provenance flags (issue #1277)', () => {
    it('stamps categoryOmitted on category-less output events and server notices while leaving explicit console/stdout unmarked', async () => {
      const dartSession = await launch(DebugLanguage.DART);

      dependencies.mockProxyManager.emit('output', { output: '[loop] i=1\n' });
      dependencies.mockProxyManager.emit('output', { category: 'console', output: '[log] settings missing db.url\n' });
      dependencies.mockProxyManager.emit('output', { category: 'stdout', output: 'loading settings\n' });
      dependencies.mockProxyManager.emit('adapter-notice', 'setBreakpoints refused under noDebug: nope');
      dependencies.mockProxyManager.emit('exited', 2);

      const dartManaged = sessionManager.getSession(dartSession.id)!;
      const buffered = dartManaged.outputBuffer!.readBuffered().map((entry) => ({
        category: entry.category,
        output: entry.output,
        categoryOmitted: entry.categoryOmitted
      }));
      expect(buffered).toEqual([
        { category: 'console', output: '[loop] i=1\n', categoryOmitted: true },
        { category: 'console', output: '[log] settings missing db.url\n', categoryOmitted: undefined },
        { category: 'stdout', output: 'loading settings\n', categoryOmitted: undefined },
        {
          category: 'console',
          output: '[mcp-debugger] Warning: setBreakpoints refused under noDebug: nope\n',
          categoryOmitted: true
        }
      ]);

      for (const publicEntry of dartManaged.outputBuffer!.read(0, 100).entries) {
        expect('categoryOmitted' in publicEntry).toBe(false);
      }
      expect(exitOutputTail(dartManaged)).toEqual(['[log] settings missing db.url', 'loading settings']);
    });

    it('stamps categoryOmitted on unbound-function-breakpoint exit notices', async () => {
      const rustSession = await sessionManager.createSession({
        language: DebugLanguage.RUST,
        executablePath: 'x'
      });
      await sessionManager.setFunctionBreakpoint(rustSession.id, { functionName: 'my_crate::missing' });
      await sessionManager.startDebugging(rustSession.id, 'main');
      await vi.runAllTimersAsync();

      dependencies.mockProxyManager.emit('exited', 1);

      const rustManaged = sessionManager.getSession(rustSession.id)!;
      const buffered = rustManaged.outputBuffer!.readBuffered();
      expect(buffered).toHaveLength(1);
      expect(buffered[0].category).toBe('console');
      expect(buffered[0].output).toMatch(
        /^\[mcp-debugger\] Warning: function breakpoint\(s\) never bound during this run: 'my_crate::missing'/
      );
      expect(buffered[0].categoryOmitted).toBe(true);
      expect(exitOutputTail(rustManaged)).toBeUndefined();
    });
  });
});
