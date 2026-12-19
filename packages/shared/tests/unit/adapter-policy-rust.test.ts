import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { DebugProtocol } from '@vscode/debugprotocol';
import { EventEmitter } from 'events';
import { RustAdapterPolicy } from '../../src/interfaces/adapter-policy-rust.js';
import type {
  AdapterSpawnConfig,
  AdapterSpawnPayload,
  StopReasonContext
} from '../../src/interfaces/adapter-policy.js';
import type { StackFrame, Variable } from '../../src/models/index.js';

// Vitest 4 takes ONE type argument: the whole function type.
const accessMock = vi.fn<() => Promise<void>>();
const spawnMock = vi.fn();

vi.mock('fs/promises', () => ({
  access: accessMock,
  constants: { F_OK: 0 }
}));

vi.mock('child_process', async () => {
  const actual = await vi.importActual<typeof import('child_process')>('child_process');
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) => spawnMock(...args)
  };
});

describe('RustAdapterPolicy', () => {
  beforeEach(() => {
    accessMock.mockReset();
    spawnMock.mockReset();
  });

  it('explains standard-library step filtering conditionally with a breakpoint workaround', () => {
    const hint = RustAdapterPolicy.describeStepInFilter();
    expect(hint).toMatch(/^If the line /);
    expect(hint).toContain('std/core/alloc');
    expect(hint).toContain('Drop::drop');
    expect(hint).toContain('set a breakpoint inside the target function');
  });

  describe('extractLocalVariables', () => {
    // extractLocalVariables takes the DOMAIN StackFrame/Variable
    // (models/index.ts), not the DAP wire types — it is called with what the
    // session layer already mapped.
    const frame: StackFrame = {
      id: 1,
      name: 'main',
      file: '/src/main.rs',
      line: 1,
      column: 1
    };

    it('filters debugger internals by default', () => {
      const scopes: Record<number, DebugProtocol.Scope[]> = {
        1: [{ name: 'Locals', variablesReference: 42, expensive: false }]
      };
      const vars: Record<number, Variable[]> = {
        42: [
          { name: '$__internal', value: 'skip', type: 'i32', expandable: false },
          { name: '_lldb_internal', value: 'skip', type: 'i32', expandable: false },
          { name: 'app', value: 'value', type: 'String', expandable: false }
        ]
      };
      const filtered = RustAdapterPolicy.extractLocalVariables!([frame], scopes, vars);
      expect(filtered.variables.map(v => v.name)).toEqual(['app']);
      expect(filtered.scopeRefs).toEqual([42]);
    });

    it('returns special variables when includeSpecial is true', () => {
      const scopes: Record<number, DebugProtocol.Scope[]> = {
        1: [{ name: 'Local', variablesReference: 7, expensive: false }]
      };
      const vars: Record<number, Variable[]> = {
        7: [
          { name: '__lldb_internal', value: 'one', type: 'i32', expandable: false },
          { name: 'regular', value: 'two', type: 'i32', expandable: false }
        ]
      };
      const result = RustAdapterPolicy.extractLocalVariables!([frame], scopes, vars, true);
      expect(result.variables).toHaveLength(2);
    });

    it('drops a variable with no name: the return value CodeLLDB shows after stepping out of a function that returns nothing (issue #1131)', () => {
      const scopes: Record<number, DebugProtocol.Scope[]> = {
        1: [{ name: 'Local', variablesReference: 9, expensive: false }]
      };
      // Measured after step_out from a Rust `main`: {"": "()"} on some runs,
      // {"": "<Unable to determine byte size.>"} on others, type `void`.
      const vars: Record<number, Variable[]> = {
        9: [
          { name: '', value: '<Unable to determine byte size.>', type: 'void', expandable: false },
          { name: 'count', value: '3', type: 'i32', expandable: false }
        ]
      };
      expect(RustAdapterPolicy.extractLocalVariables!([frame], scopes, vars).variables.map(v => v.name)).toEqual(['count']);
      // Asked for everything the adapter reported, the caller gets everything.
      expect(RustAdapterPolicy.extractLocalVariables!([frame], scopes, vars, true).variables).toHaveLength(2);
    });
  });

  // A bare 'main' resolves to the C runtime's entry point on rust targets
  // (issue #303); the hint fires only for that exact name.
  describe('functionBreakpointNameHint', () => {
    const hint = RustAdapterPolicy.functionBreakpointNameHint!;

    it("warns for the exact bare name 'main'", () => {
      expect(hint('main')).toMatch(/C runtime/);
      expect(hint('main')).toContain('my_crate::main');
    });

    it('stays silent for qualified and other bare names', () => {
      expect(hint('hello_world::main')).toBeUndefined();
      expect(hint('compute')).toBeUndefined();
      expect(hint('MyStruct::new')).toBeUndefined();
    });
  });

  // Shared with cpp/cobol (issue #816): a CodeLLDB `@symbol` frame is native
  // code without debug info, not a source map the package did not ship.
  it('explains unresolvedSource frames in CodeLLDB terms', () => {
    const text = RustAdapterPolicy.describeUnresolvedSource({
      count: 3, files: ['@__libc_start_main', '@_start', '@__rust_start'], attachMode: false
    });
    expect(text).toMatch(/native frames without debug info/);
    expect(text).not.toMatch(/sourceMaps/);
  });

  describe('normalizeStopReason', () => {
    const normalize = RustAdapterPolicy.normalizeStopReason!;
    const ctx = (partial: Partial<StopReasonContext> = {}): StopReasonContext => ({
      pausePending: false,
      lineBreakpointCount: 0,
      functionBreakpointCount: 0,
      ...partial
    });

    it('maps SIGSTOP exception in description to pause', () => {
      expect(
        normalize('exception', { reason: 'exception', description: 'signal SIGSTOP' }, ctx())
      ).toBe('pause');
    });

    it('maps SIGSTOP exception in text to pause', () => {
      expect(
        normalize('exception', { reason: 'exception', text: 'Process stopped by SIGSTOP' }, ctx())
      ).toBe('pause');
    });

    it('leaves real exceptions untouched even while a pause is pending', () => {
      expect(
        normalize('exception', { reason: 'exception', description: 'signal SIGSEGV' }, ctx({ pausePending: true }))
      ).toBeUndefined();
      expect(
        normalize('exception', { reason: 'exception', text: 'panicked at src/main.rs:3' }, ctx({ pausePending: true }))
      ).toBeUndefined();
    });

    it('maps a detail-less exception to pause only when a pause is pending', () => {
      expect(normalize('exception', { reason: 'exception' }, ctx({ pausePending: true }))).toBe('pause');
      expect(normalize('exception', undefined, ctx({ pausePending: true }))).toBe('pause');
      expect(normalize('exception', { reason: 'exception' }, ctx())).toBeUndefined();
    });

    // Windows delivers a user-initiated pause via DebugBreakProcess: the
    // injected break-in thread raises EXCEPTION_BREAKPOINT (0x80000003),
    // reported by CodeLLDB as an exception stop (issue #275).
    it('maps the Windows break-in exception to pause while a pause is pending', () => {
      expect(
        normalize(
          'exception',
          { reason: 'exception', description: 'Exception 0x80000003 encountered at address 0x7ffe8b4dd7bd' },
          ctx({ pausePending: true })
        )
      ).toBe('pause');
    });

    it('keeps a break-in exception when no pause is in flight (__debugbreak in user code)', () => {
      expect(
        normalize(
          'exception',
          { reason: 'exception', description: 'Exception 0x80000003 encountered at address 0x7ffe8b4dd7bd' },
          ctx()
        )
      ).toBeUndefined();
    });

    // The shared normalizer also owns an attach's own initial stop (issue
    // #817): CodeLLDB stops the target itself, so no pause intent is armed,
    // and Windows reports the DebugBreakProcess break-in as 0x80000003.
    it("maps the break-in of an attach's own initial stop to pause (issue #817)", () => {
      const breakIn = { reason: 'exception', description: 'Exception 0x80000003 encountered at address 0x7ff958103ab0' };
      const attachFirst: Partial<StopReasonContext> = { sessionMode: 'attach', firstStop: true, stopOnEntry: true };
      expect(normalize('exception', breakIn, ctx(attachFirst))).toBe('pause');
      expect(normalize('exception', breakIn, ctx({ ...attachFirst, stopOnEntry: false }))).toBeUndefined();
      expect(normalize('exception', breakIn, ctx({ ...attachFirst, firstStop: false }))).toBeUndefined();
      expect(normalize('exception', breakIn, ctx({ ...attachFirst, sessionMode: 'launch' }))).toBeUndefined();
    });

    it('never touches step or pause reasons', () => {
      expect(normalize('step', { reason: 'step' }, ctx())).toBeUndefined();
      expect(normalize('pause', { reason: 'pause' }, ctx({ pausePending: true }))).toBeUndefined();
    });

    // Panic stops arrive as reason 'breakpoint' because CodeLLDB implements
    // the rust_panic filter as an internal breakpoint (issue #260). Live
    // capture (Windows/GNU, CodeLLDB 1.11.8): the stopped body carries only
    // {allThreadsStopped, hitBreakpointIds, reason, threadId} — no
    // description/text — so the discriminator is hitBreakpointIds disjoint
    // from the session's known user-breakpoint adapter ids.
    describe('panic breakpoint stops (issue #260)', () => {
      it('maps a breakpoint stop with no user breakpoints to exception', () => {
        expect(
          normalize(
            'breakpoint',
            { reason: 'breakpoint', hitBreakpointIds: [1] },
            ctx({ userBreakpointIds: new Set<number>() })
          )
        ).toBe('exception');
      });

      it('maps a breakpoint stop with ids disjoint from user breakpoints to exception', () => {
        expect(
          normalize(
            'breakpoint',
            { reason: 'breakpoint', hitBreakpointIds: [2] },
            ctx({ userBreakpointIds: new Set([1]) })
          )
        ).toBe('exception');
      });

      it('keeps a genuine user breakpoint hit as breakpoint', () => {
        expect(
          normalize(
            'breakpoint',
            { reason: 'breakpoint', hitBreakpointIds: [1] },
            ctx({ userBreakpointIds: new Set([1]) })
          )
        ).toBeUndefined();
      });

      it('keeps the stop when any hit id matches a user breakpoint', () => {
        expect(
          normalize(
            'breakpoint',
            { reason: 'breakpoint', hitBreakpointIds: [2, 1] },
            ctx({ userBreakpointIds: new Set([1]) })
          )
        ).toBeUndefined();
      });

      it('keeps breakpoint stops without hitBreakpointIds (mislabeled step guard, issue #255)', () => {
        expect(
          normalize(
            'breakpoint',
            { reason: 'breakpoint' },
            ctx({ userBreakpointIds: new Set<number>() })
          )
        ).toBeUndefined();
        expect(
          normalize(
            'breakpoint',
            { reason: 'breakpoint', hitBreakpointIds: [] },
            ctx({ userBreakpointIds: new Set<number>() })
          )
        ).toBeUndefined();
        expect(normalize('breakpoint', undefined, ctx({ userBreakpointIds: new Set<number>() }))).toBeUndefined();
      });

      it('keeps breakpoint stops when user breakpoint ids are unknown', () => {
        // No userBreakpointIds in context = the session's breakpoint
        // bookkeeping is incomplete; the disjoint inference is unsafe.
        expect(
          normalize('breakpoint', { reason: 'breakpoint', hitBreakpointIds: [2] }, ctx())
        ).toBeUndefined();
      });
    });

    // CodeLLDB reports function-breakpoint hits as plain 'breakpoint'
    // (issue #302); relabel when the hit ids are all known fn-bp ids.
    describe('function breakpoint stops (issue #302)', () => {
      it('relabels a pure function-breakpoint hit', () => {
        expect(
          normalize(
            'breakpoint',
            { reason: 'breakpoint', hitBreakpointIds: [5] },
            ctx({
              userBreakpointIds: new Set([1, 5]),
              functionBreakpointIds: new Set([5]),
              lineBreakpointCount: 1,
              functionBreakpointCount: 1
            })
          )
        ).toBe('function breakpoint');
      });

      it('still maps a panic to exception when fn-bp ids are in the user union', () => {
        // The union including fn-bp ids must not weaken the panic
        // discriminator: hit id 9 belongs to neither kind.
        expect(
          normalize(
            'breakpoint',
            { reason: 'breakpoint', hitBreakpointIds: [9] },
            ctx({
              userBreakpointIds: new Set([1, 5]),
              functionBreakpointIds: new Set([5]),
              lineBreakpointCount: 1,
              functionBreakpointCount: 1
            })
          )
        ).toBe('exception');
      });

      it('keeps a mixed line+function hit as breakpoint', () => {
        expect(
          normalize(
            'breakpoint',
            { reason: 'breakpoint', hitBreakpointIds: [1, 5] },
            ctx({
              userBreakpointIds: new Set([1, 5]),
              functionBreakpointIds: new Set([5]),
              lineBreakpointCount: 1,
              functionBreakpointCount: 1
            })
          )
        ).toBeUndefined();
      });

      it('does not relabel when fn-bp id bookkeeping is incomplete', () => {
        expect(
          normalize(
            'breakpoint',
            { reason: 'breakpoint', hitBreakpointIds: [5] },
            ctx({
              userBreakpointIds: new Set([5]),
              functionBreakpointCount: 1
            })
          )
        ).toBeUndefined();
      });

      it('keeps a plain line-breakpoint hit as breakpoint', () => {
        expect(
          normalize(
            'breakpoint',
            { reason: 'breakpoint', hitBreakpointIds: [1] },
            ctx({
              userBreakpointIds: new Set([1]),
              functionBreakpointIds: new Set<number>(),
              lineBreakpointCount: 1
            })
          )
        ).toBeUndefined();
      });
    });
  });

  it('resolves executable path using inputs and env', () => {
    expect(RustAdapterPolicy.resolveExecutablePath!('/custom/bin')).toBe('/custom/bin');

    // Without a provided path, defers to adapter (returns undefined)
    // CODELLDB_PATH env var is handled in codelldb-resolver.ts, not here
    expect(RustAdapterPolicy.resolveExecutablePath!()).toBeUndefined();
  });

  describe('validateExecutable', () => {
    const createChild = () => {
      const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter;
        stderr: EventEmitter;
      };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      return child;
    };

    it('returns true when binary exists and reports version', async () => {
      accessMock.mockResolvedValue();
      spawnMock.mockImplementation(() => {
        const child = createChild();
        setTimeout(() => {
          child.stdout.emit('data', 'codelldb 1.0.0');
          child.emit('exit', 0);
        }, 0);
        return child;
      });

      await expect(RustAdapterPolicy.validateExecutable!('/tmp/codelldb')).resolves.toBe(true);
      expect(spawnMock).toHaveBeenCalledWith('/tmp/codelldb', ['--version'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });
    });

    it('returns false when spawn fails', async () => {
      accessMock.mockResolvedValue();
      spawnMock.mockImplementation(() => {
        const child = createChild();
        setTimeout(() => child.emit('error', new Error('missing')), 0);
        return child;
      });

      await expect(RustAdapterPolicy.validateExecutable!('/tmp/bad')).resolves.toBe(false);
    });

    it('returns false when executable missing', async () => {
      accessMock.mockRejectedValue(new Error('no access'));
      await expect(RustAdapterPolicy.validateExecutable!('/missing')).resolves.toBe(false);
      expect(spawnMock).not.toHaveBeenCalled();
    });
  });

  it('updates adapter state via commands and events', () => {
    const state = RustAdapterPolicy.createInitialState!();
    RustAdapterPolicy.updateStateOnCommand!('configurationDone', undefined, state);
    expect((state as any).configurationDone).toBe(true);

    RustAdapterPolicy.updateStateOnEvent!('initialized', undefined, state);
    expect(RustAdapterPolicy.isInitialized!(state)).toBe(true);
    expect(RustAdapterPolicy.isConnected!(state)).toBe(true);
  });

  it('never queues commands', () => {
    expect(RustAdapterPolicy.requiresCommandQueueing!()).toBe(false);
    const result = RustAdapterPolicy.shouldQueueCommand!();
    expect(result.shouldQueue).toBe(false);
    expect(result.shouldDefer).toBe(false);
  });

  it("treats only 'initialized' as the child-ready event", () => {
    const event = (name: string): DebugProtocol.Event => ({ seq: 1, type: 'event', event: name });
    expect(RustAdapterPolicy.isChildReadyEvent!(event('initialized'))).toBe(true);
    expect(RustAdapterPolicy.isChildReadyEvent!(event('stopped'))).toBe(false);
  });

  it('reads locals from the shared LLDB scope names', () => {
    expect(RustAdapterPolicy.getLocalScopeName!()).toEqual(['Local', 'Locals']);
  });

  it('uses the CodeLLDB adapter type', () => {
    expect(RustAdapterPolicy.getDapAdapterConfiguration!()).toEqual({ type: 'lldb' });
  });

  it('reports CodeLLDB debugger capabilities', () => {
    expect(RustAdapterPolicy.getDebuggerConfiguration!()).toEqual({
      requiresStrictHandshake: false,
      skipConfigurationDone: false,
      supportsVariableType: true,
      supportsValueFormat: true,
      supportsMemoryReferences: true
    });
  });

  it('matches CodeLLDB adapter invocations', () => {
    const match = RustAdapterPolicy.matchesAdapter!({
      command: '/opt/codelldb/adapter/codelldb',
      args: ['--port', '4000']
    });
    const noMatch = RustAdapterPolicy.matchesAdapter!({
      command: '/usr/bin/python',
      args: ['--version']
    });

    expect(match).toBe(true);
    expect(noMatch).toBe(false);
  });

  describe('getAdapterSpawnConfig', () => {
    // CodeLLDB reads only the transport fields plus adapterCommand: an empty
    // executablePath still selects the vendored adapter, and scriptPath is
    // never consulted.
    const basePayload: AdapterSpawnPayload = {
      // The CodeLLDB the adapter resolved; the policy guesses none.
      executablePath: '/opt/codelldb/adapter/codelldb',
      scriptPath: '',
      adapterHost: '127.0.0.1',
      adapterPort: 9000,
      logDir: '/tmp/logs'
    };

    /**
     * CodeLLDB is always spawned, never connected to — narrow the
     * AdapterSpawnConfig union so the spawn-only fields are readable, and
     * fail loudly if that ever stops being true.
     */
    const asSpawn = (config: AdapterSpawnConfig) => {
      if (config.mode !== 'spawn') {
        throw new Error(`expected a spawn config, got mode '${config.mode}'`);
      }
      return config;
    };

    it('returns custom adapter command when provided', () => {
      const config = asSpawn(RustAdapterPolicy.getAdapterSpawnConfig({
        ...basePayload,
        adapterCommand: { command: 'custom', args: ['--flag'], env: { ONE: '1' } },
        adapterPort: 4444
      }));

      expect(config.command).toBe('custom');
      expect(config.args).toEqual(['--flag']);
      expect(config.env?.ONE).toBe('1');
    });

    it('builds vendored codelldb command per platform', () => {
      const resolved = 'C:\\pkg\\vendor\\codelldb\\win32-x64\\adapter\\codelldb.exe';
      const config = asSpawn(
        RustAdapterPolicy.getAdapterSpawnConfig({ ...basePayload, executablePath: resolved }, 'win32', 'x64')
      );

      expect(config.command).toBe(resolved);
      expect(() => RustAdapterPolicy.getAdapterSpawnConfig({ ...basePayload, executablePath: '' }, 'win32', 'x64')).toThrow(/CodeLLDB executable path was not resolved/);
      expect(config.args).toEqual(['--port', '9000']);
      expect(config.env?.LLDB_USE_NATIVE_PDB_READER).toBe('1');
    });

    it('opts into adapter-stdio forwarding on win32 only (issue #223)', () => {
      // Windows: LLDB's console mode lets the debuggee inherit the adapter
      // process's stdio — forwarding is the only way output reaches get_output.
      const win = asSpawn(
        RustAdapterPolicy.getAdapterSpawnConfig(basePayload, 'win32', 'x64')
      );
      // CodeLLDB outlives the debuggee, so its pipes never close with it (issue #856).
      expect(win.forwardStdio).toEqual({ adapterOutlivesDebuggee: true });

      const winCustom = asSpawn(RustAdapterPolicy.getAdapterSpawnConfig({
        ...basePayload,
        adapterCommand: { command: 'custom', args: [] }
      }, 'win32', 'x64'));
      expect(winCustom.forwardStdio).toEqual({ adapterOutlivesDebuggee: true });

      // POSIX: CodeLLDB emits DAP output events itself (LLDB holds the pipes)
      const linux = asSpawn(
        RustAdapterPolicy.getAdapterSpawnConfig(basePayload, 'linux', 'x64')
      );
      expect(linux.forwardStdio).toBeUndefined();
    });
  });

  it('handles reverse requests via DAP client behavior', async () => {
    const behavior = RustAdapterPolicy.getDapClientBehavior!();
    const responses: DebugProtocol.Response[] = [];
    const context = {
      sendResponse: (_req: DebugProtocol.Request, response: DebugProtocol.Response) => {
        responses.push(response);
      }
    } as any;

    const request: DebugProtocol.Request = {
      seq: 1,
      type: 'request',
      command: 'runInTerminal',
      arguments: {}
    };

    const result = await behavior.handleReverseRequest!(request, context);
    expect(result.handled).toBe(true);
    expect(responses).toHaveLength(1);
  });

  it('throws when building child session args', () => {
    expect(() => RustAdapterPolicy.buildChildStartArgs!()).toThrow();
  });

  describe('stack frame filtering (issue #369)', () => {
    const frame = (name: string, file: string, id = 1) =>
      ({ id, name, file, line: 1, column: 1 });

    const cases: Array<{ desc: string; name: string; file: string; internal: boolean }> = [
      { desc: 'LLDB-synthesized unnamed symbol', name: '___lldb_unnamed_symbol123', file: '<unknown_source>', internal: true },
      { desc: 'unnamed symbol with leading @ sigil', name: '@___lldb_unnamed_symbol3688', file: '<unknown_source>', internal: true },
      { desc: 'glibc __GI_ alias', name: '__GI___clock_nanosleep', file: '../sysdeps/unix/sysv/linux/clock_nanosleep.c', internal: true },
      { desc: 'glibc __GI_ alias without source', name: '__GI___clock_nanosleep', file: '<unknown_source>', internal: true },
      { desc: 'syscall wrapper without source', name: 'clock_nanosleep', file: '<unknown_source>', internal: true },
      { desc: 'syscall wrapper with empty source', name: 'nanosleep', file: '', internal: true },
      { desc: 'syscall wrapper under system path', name: 'poll', file: '/usr/lib/debug/libc.so.6', internal: true },
      { desc: 'libc start under glibc build path', name: '__libc_start_main', file: './nptl/libc_start_call_main.c', internal: true },
      { desc: 'CRT entry point without source', name: '_start', file: '<unknown_source>', internal: true },
      { desc: 'clone3 without source', name: 'clone3', file: '<unknown_source>', internal: true },
      { desc: 'user function NAMED nanosleep with workspace source', name: 'nanosleep', file: '/home/user/project/src/timing.rs', internal: false },
      { desc: 'user function named read with workspace source', name: 'read', file: '/home/user/project/src/io.rs', internal: false },
      { desc: 'normal user frame', name: 'app::run', file: '/home/user/project/src/main.rs', internal: false },
      { desc: 'rust std frame with /rustc/ source but non-wrapper name', name: 'std::thread::sleep', file: '/rustc/abc123/library/std/src/thread/mod.rs', internal: false },
      { desc: 'user frame with no source but non-matching name', name: 'stripped_user_fn', file: '<unknown_source>', internal: false },
      // glibc's `__` aliases of the syscall wrappers (issue #1131): the same
      // name-plus-no-user-source rule as the wrapper itself.
      { desc: 'glibc __ alias of a syscall wrapper with an @symbol label', name: '__nanosleep', file: '@__nanosleep', internal: true },
      { desc: 'glibc __ alias of a syscall wrapper without source', name: '__clock_nanosleep', file: '<unknown_source>', internal: true },
      { desc: 'glibc __ alias under the glibc build path', name: '__poll', file: './nptl/poll.c', internal: true },
      { desc: 'user function named __read with workspace source', name: '__read', file: '/home/user/project/src/io.rs', internal: false },
      { desc: 'a __ name that is no syscall wrapper, without source', name: '__my_helper', file: '<unknown_source>', internal: false },
      // Windows (issue #824): CodeLLDB's path-less frames carry '@symbol' in `file`.
      { desc: 'Windows: ntdll syscall stub with @symbol source', name: 'NtWaitForSingleObject', file: '@NtWaitForSingleObject', internal: true },
      { desc: 'Windows: MinGW CRT start-up with @symbol source', name: '__tmainCRTStartup', file: '@__tmainCRTStartup', internal: true },
      { desc: 'Windows: kernel32 thread start thunk', name: 'BaseThreadInitThunk', file: '@BaseThreadInitThunk', internal: true },
      { desc: 'Windows: ntdll thread start', name: 'RtlUserThreadStart', file: '@RtlUserThreadStart', internal: true },
      { desc: 'Windows: MSVC CRT invoke_main under the vctools source tree', name: 'invoke_main', file: 'D:\\a\\_work\\1\\s\\src\\vctools\\crt\\vcstartup\\src\\startup\\exe_common.inl', internal: true },
      { desc: 'Windows: kernel32 SleepEx without source', name: 'SleepEx', file: '', internal: true },
      { desc: 'Windows: user function named Sleep with workspace source', name: 'Sleep', file: 'C:\\proj\\src\\timer.rs', internal: false },
      { desc: 'glibc nptl pthread frame under the build path', name: 'pthread_cond_wait', file: './nptl/pthread_cond_wait.c', internal: true },
      { desc: 'glibc internal __pthread_ name under the build path', name: '__pthread_mutex_lock', file: './nptl/pthread_mutex_lock.c', internal: true },
      { desc: 'syscall wrapper under the distro lib root', name: 'poll', file: '/lib/x86_64-linux-gnu/libc.so.6', internal: true },
      { desc: 'user function named pthread_helper with workspace source', name: 'pthread_helper', file: '/home/user/project/src/sync.rs', internal: false },
      { desc: 'rust std frame with a /rustc/ source and a non-wrapper name stays', name: 'std::sys::pal::windows::thread::sleep', file: '/rustc/abc123/library/std/src/sys/pal/windows/thread.rs', internal: false },
    ];

    it.each(cases)('isInternalFrame: $desc -> $internal', ({ name, file, internal }) => {
      expect(RustAdapterPolicy.isInternalFrame!(frame(name, file))).toBe(internal);
    });

    it('filterStackFrames hides internal frames and keeps user frames in order', () => {
      const frames = [
        frame('app::run', '/home/user/project/src/main.rs', 1),
        frame('__GI___clock_nanosleep', '../sysdeps/unix/sysv/linux/clock_nanosleep.c', 2),
        frame('main', '/home/user/project/src/main.rs', 3),
        frame('__libc_start_main', '<unknown_source>', 4),
        frame('_start', '<unknown_source>', 5),
      ];
      const filtered = RustAdapterPolicy.filterStackFrames!(frames, false);
      expect(filtered.map((f) => f.id)).toEqual([1, 3]);
    });

    it('filterStackFrames returns every frame when includeInternals is set', () => {
      const frames = [
        frame('@___lldb_unnamed_symbol3688', '<unknown_source>', 1),
        frame('__libc_start_main', '<unknown_source>', 2),
      ];
      expect(RustAdapterPolicy.filterStackFrames!(frames, true)).toEqual(frames);
    });

    it('filterStackFrames has no empty-result fallback of its own (central #346 guarantee)', () => {
      const frames = [
        frame('@___lldb_unnamed_symbol3688', '<unknown_source>', 1),
        frame('__libc_start_main', '<unknown_source>', 2),
      ];
      expect(RustAdapterPolicy.filterStackFrames!(frames, false)).toEqual([]);
    });
  });
});
