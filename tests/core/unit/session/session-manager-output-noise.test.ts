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
import { randomUUID } from 'node:crypto';
import { CdpFunctionBreakpointBridge } from '../../../../src/proxy/cdp-function-breakpoint-bridge.js';
import { type AdapterPolicy, CobolAdapterPolicy, JS_LOGPOINT_BINDING, DebugLanguage, JsDebugAdapterPolicy, RustAdapterPolicy } from '@debugmcp/shared';
import { createMockEnvironment, createMockDependencies, overridePolicy } from './session-manager-test-utils.js';
import { FakeDebugAdapter } from '../../../test-utils/fakes/fake-debug-adapter.js';

const DWARF_NOISE =
  "error: hello_world.exe 0x00002b54: DW_TAG_member '_M_local_buf' refers to type 0x0000000000010ac0 which extends beyond the bounds of 0x00002b4b\n";

describe('SessionManager - adapter-noise output suppression (issue #361)', () => {
  let sessionManager: SessionManager;
  let dependencies: ReturnType<typeof createMockDependencies>;

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    dependencies = createMockDependencies();
    dependencies.environment = createMockEnvironment({ DEBUG_MCP_NO_REDACT: '' });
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

  async function capture(logpoints: AdapterPolicy['logpoints'] = JsDebugAdapterPolicy.logpoints) {
    const { id } = await launch(DebugLanguage.MOCK);
    overridePolicy(sessionManager, { logpoints });
    const session = sessionManager.getSession(id)!;
    const emit = (mcpBreakpointId: unknown, category = 'console') =>
      dependencies.mockProxyManager.emit('output', { category, output: 'same', data: { mcpBreakpointId } });
    const entries = () => session.outputBuffer!.readTail(10).entries;
    return { id, session, emit, entries };
  }

  it.each(['long', 'secret', 'unknown'])('handles binding id through output capture (%s)', async kind => {
    const { entries } = await capture();
    const bridge = new CdpFunctionBreakpointBridge();
    bridge.on('outputEvent', event => dependencies.mockProxyManager.emit('output', event.body));
    const token = 'ghp_' + 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123';
    const forged = kind === 'long' ? 'x'.repeat(200_000) : kind === 'secret' ? 'token ' + token + ' password=hunter2secret' : randomUUID();
    bridge['onCdpEvent']('Runtime.bindingCalled', { name: JS_LOGPOINT_BINDING, payload: '\0' + forged + '\0message' });
    const [entry] = entries();
    expect(entry.breakpointId === undefined).toBe(true);
    expect(entry.output).not.toContain('\0');
    if (kind === 'long') {
      expect(entry.truncated).toBe(true);
      expect(entry.output).toBe(' ' + 'x'.repeat(8191));
    } else if (kind === 'secret') {
      expect(entry.redacted).toBe(true);
      expect(entry.output).toContain('token ');
      expect(entry.output).toContain('message');
      expect(JSON.stringify(entry)).not.toContain(token);
      expect(JSON.stringify(entry)).not.toContain('hunter2secret');
      const { output: _output, ...metadata } = entry;
      expect(JSON.stringify(metadata)).not.toMatch(/token|password|message/);
    } else expect(entry.output).toBe('message\n');
  });

  const bp = { file: 'main', line: 8, logMessage: 'same' };
  it.each(['id', 'location', 'clear'])('keeps late hits after removal by %s and replacement', async method => {
    const { id, emit, entries } = await capture();
    const old = (await sessionManager.setBreakpoint(id, bp)).breakpoint.id;
    emit(old);
    if (method === 'id') await sessionManager.removeBreakpoint(id, old);
    else if (method === 'location') await sessionManager.removeBreakpointsByLocation(id, bp.file, bp.line);
    else await sessionManager.clearBreakpoints(id);
    const next = (await sessionManager.setBreakpoint(id, bp)).breakpoint.id;
    emit(old);
    emit(next);
    emit(randomUUID());
    expect(entries().map(e => e.breakpointId)).toEqual([old, old, next, undefined]);
  });

  it('retains only the last 256 removed logpoints in this run', async () => {
    const { session, id, emit, entries } = await capture();
    const ids = Array.from({ length: 257 }, () => randomUUID());
    for (const key of ids) session.breakpoints.set(key, { ...bp, id: key, verified: true });
    const pause = randomUUID();
    session.breakpoints.set(pause, { ...bp, id: pause, verified: true, logMessage: undefined });
    await sessionManager.clearBreakpoints(id);
    for (const key of [ids[0], ids[1], ids[256], pause]) emit(key);
    expect(entries().map(e => e.breakpointId)).toEqual([undefined, ids[1], ids[256], undefined]);
    await sessionManager.startDebugging(id, 'main');
    await vi.runAllTimersAsync();
    expect(session.outputBuffer!.wasLogpoint(ids[256])).toBe(false);
  });

  it.each(['policy', 'category', 'type', 'pause', 'unknown'])('rejects invalid COBOL producer metadata (%s)', async kind => {
    const { session, emit, entries } = await capture(kind === 'policy' ? RustAdapterPolicy.logpoints : CobolAdapterPolicy.logpoints);
    const key = randomUUID();
    session.breakpoints.set(key, { ...bp, id: key, verified: true, logMessage: kind === 'pause' ? undefined : 'same' });
    emit(kind === 'type' ? [key] : kind === 'unknown' ? randomUUID() : key, kind === 'category' ? 'stdout' : 'console');
    expect(entries()[0]).not.toHaveProperty('breakpointId');
    if (kind === 'unknown') {
      emit(key);
      expect(entries()[1].breakpointId).toBe(key);
    }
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
