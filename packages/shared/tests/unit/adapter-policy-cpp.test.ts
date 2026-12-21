import { describe, it, expect } from 'vitest';
import type { DebugProtocol } from '@vscode/debugprotocol';
import * as path from 'path';
import { CppAdapterPolicy } from '../../src/interfaces/adapter-policy-cpp.js';
import type { StopReasonContext } from '../../src/interfaces/adapter-policy.js';
import type { StackFrame, Variable } from '../../src/models/index.js';

const baseContext: StopReasonContext = {
  pausePending: false,
  lineBreakpointCount: 0,
  functionBreakpointCount: 0
};

describe('CppAdapterPolicy', () => {
  it('identifies as the cpp policy with LLDB capabilities', () => {
    expect(CppAdapterPolicy.name).toBe('cpp');
    expect(CppAdapterPolicy.logpoints.supported).toBe(true);
    expect(CppAdapterPolicy.supportsFunctionBreakpoints).toBe(true);
    expect(CppAdapterPolicy.supportsReverseStartDebugging).toBe(false);
    expect(CppAdapterPolicy.childSessionStrategy).toBe('none');
    expect(CppAdapterPolicy.getDapAdapterConfiguration!()).toEqual({ type: 'lldb' });
  });

  // Unlike Rust (issue #303), a bare 'main' in C/C++ IS the user's function —
  // no CRT-trampoline hint must fire.
  it('does not define a function-breakpoint name hint', () => {
    // The policy does not declare the hook at all, so assert on absence
    // rather than on an undefined read.
    expect('functionBreakpointNameHint' in CppAdapterPolicy).toBe(false);
  });

  // CodeLLDB reports a frame without debug info as `@symbol` with a non-zero
  // sourceReference and no path (measured: `{name: '@NtWaitForSingleObject',
  // sourceReference: 1004}`); the stack note must say what that is under
  // this debugger, not offer js-debug's sourceMaps switch (issue #816).
  it("explains unresolvedSource frames as native frames without debug info, never as source maps", () => {
    const files = ['@NtWaitForSingleObject', '@WaitForSingleObjectEx', '@BaseThreadInitThunk'];
    const text = CppAdapterPolicy.describeUnresolvedSource({ count: 3, files, attachMode: true });
    expect(text).toMatch(/They are native frames without debug info/);
    expect(text).toMatch(/program's own frames/);
    expect(text).not.toMatch(/sourceMaps|source-mapped|\.js/);
    // Singular for one frame; the mode changes nothing (no remedy names a key).
    expect(
      CppAdapterPolicy.describeUnresolvedSource({ count: 1, files: ['@RtlUserThreadStart'], attachMode: false })
    ).toMatch(/It is a native frame without debug info/);
  });

  // The kept paused frame of a step into glibc carries a relative build path
  // (../sysdeps/…, issue #672): it has debug info, the file is just not here.
  it('does not call a frame with a relative runtime path "without debug info"', () => {
    const text = CppAdapterPolicy.describeUnresolvedSource({
      count: 1, files: ['../sysdeps/unix/sysv/linux/clock_nanosleep.c'], attachMode: false
    });
    expect(text).toMatch(/It is a frame whose source CodeLLDB could not place on this host/);
    expect(text).toMatch(/relative path/);
    expect(text).not.toMatch(/without debug info/);
    // A mix keeps the wider wording.
    expect(
      CppAdapterPolicy.describeUnresolvedSource({ count: 2, files: ['@_start', '../sysdeps/x.c'], attachMode: false })
    ).toMatch(/They are frames whose source CodeLLDB could not place/);
  });

  describe('normalizeStopReason (shared CodeLLDB quirks)', () => {
    const normalize = CppAdapterPolicy.normalizeStopReason!;

    it("relabels internal-breakpoint hits disjoint from user breakpoints as 'exception'", () => {
      const result = normalize(
        'breakpoint',
        { reason: 'breakpoint', hitBreakpointIds: [99] },
        { ...baseContext, userBreakpointIds: new Set([1, 2]) }
      );
      expect(result).toBe('exception');
    });

    it("relabels all-function-breakpoint hits as 'function breakpoint'", () => {
      const result = normalize(
        'breakpoint',
        { reason: 'breakpoint', hitBreakpointIds: [5] },
        {
          ...baseContext,
          userBreakpointIds: new Set([5]),
          functionBreakpointIds: new Set([5])
        }
      );
      expect(result).toBe('function breakpoint');
    });

    it('keeps the raw reason when hit ids are missing', () => {
      expect(
        normalize('breakpoint', { reason: 'breakpoint' }, { ...baseContext, userBreakpointIds: new Set([1]) })
      ).toBeUndefined();
    });

    it("maps SIGSTOP exception stops to 'pause'", () => {
      expect(
        normalize('exception', { reason: 'exception', description: 'signal SIGSTOP' }, baseContext)
      ).toBe('pause');
    });

    it("maps Windows 0x80000003 to 'pause' only while a pause is pending", () => {
      const body = { reason: 'exception', description: 'Exception 0x80000003 encountered at address 0x7ff6' };
      expect(normalize('exception', body, baseContext)).toBeUndefined();
      expect(normalize('exception', body, { ...baseContext, pausePending: true })).toBe('pause');
    });

    // An attach's own initial stop (issue #817): CodeLLDB stops the target
    // itself, so no pause intent exists to arm; on Windows the
    // DebugBreakProcess break-in is reported as 0x80000003 on a helper thread
    // (measured body: {allThreadsStopped, description, reason, threadId}).
    describe("the attach's initial stop (issue #817)", () => {
      const breakIn = {
        reason: 'exception',
        description: 'Exception 0x80000003 encountered at address 0x7ff958103ab0'
      };
      const attachFirst: StopReasonContext = {
        ...baseContext,
        sessionMode: 'attach',
        firstStop: true,
        stopOnEntry: true
      };

      it("maps the break-in of a default attach to 'pause'", () => {
        expect(normalize('exception', breakIn, attachFirst)).toBe('pause');
      });

      it('keeps a break-in when the attach opted out of the initial stop (a real __debugbreak came first)', () => {
        expect(normalize('exception', breakIn, { ...attachFirst, stopOnEntry: false })).toBeUndefined();
      });

      it('keeps a break-in on a later stop of the attach session', () => {
        expect(normalize('exception', breakIn, { ...attachFirst, firstStop: false })).toBeUndefined();
      });

      it("keeps a launch's first-stop break-in (a launch entry stop arrives as 'entry', not as an exception)", () => {
        expect(normalize('exception', breakIn, { ...attachFirst, sessionMode: 'launch' })).toBeUndefined();
      });

      it('keeps a first-stop exception whose detail is not the break-in code', () => {
        expect(
          normalize(
            'exception',
            { reason: 'exception', description: 'Exception 0xc0000005 encountered at address 0x1' },
            attachFirst
          )
        ).toBeUndefined();
      });
    });
  });

  describe('extractLocalVariables (shared LLDB scope handling)', () => {
    // extractLocalVariables takes the DOMAIN StackFrame/Variable (models/index.ts),
    // not the wire types: it is called with what the session layer already mapped.
    const frame: StackFrame = { id: 1, name: 'main', file: '/src/main.cpp', line: 1, column: 1 };

    it('reads the Local/Locals scope and filters LLDB internals', () => {
      const scopes: Record<number, DebugProtocol.Scope[]> = {
        1: [{ name: 'Local', variablesReference: 9, expensive: false }]
      };
      const vars: Record<number, Variable[]> = {
        9: [
          { name: '$0', value: 'skip', type: 'int', expandable: false },
          { name: '__vec_ptr', value: 'skip', type: 'void *', expandable: false },
          { name: 'count', value: '42', type: 'int', expandable: false }
        ]
      };
      const filtered = CppAdapterPolicy.extractLocalVariables!([frame], scopes, vars);
      expect(filtered.variables.map((v) => v.name)).toEqual(['count']);
      // The scope that supplied them is named, so the session layer can
      // report the adapter's own label and attribute truncation to it.
      expect(filtered.scopeRefs).toEqual([9]);
    });
  });

  describe('getInitializationBehavior (C++ exception filters)', () => {
    it('sends attach before the initialized event (CodeLLDB emits initialized only after launch/attach)', () => {
      const behavior = CppAdapterPolicy.getInitializationBehavior!();
      expect(behavior.sendAttachBeforeInitialized).toBe(true);
    });

    it("maps 'uncaught' to no filters and 'all' to cpp_throw", () => {
      const behavior = CppAdapterPolicy.getInitializationBehavior!();
      // LLDB has no uncaught-only C++ filter: cpp_throw fires on EVERY throw,
      // and an uncaught exception reaches std::terminate -> SIGABRT, which
      // LLDB stops on natively. So the 'uncaught' launch default sends no
      // filters at all instead of the noisy cpp_throw.
      expect(behavior.exceptionFilters?.uncaught).toEqual([]);
      expect(behavior.exceptionFilters?.all).toEqual(['cpp_throw']);
      expect(behavior.defaultExceptionBreakMode).toBe('uncaught');
    });
  });

  describe('getAdapterSpawnConfig', () => {
    const payload = {
      executablePath: '',
      adapterHost: '127.0.0.1',
      adapterPort: 4711,
      logDir: '/tmp/logs',
      scriptPath: 'main.cpp'
    };

    it('uses a provided adapterCommand verbatim with win32 stdio forwarding', () => {
      const config = CppAdapterPolicy.getAdapterSpawnConfig!(
        {
          ...payload,
          adapterCommand: { command: 'C:/vendor/codelldb.exe', args: ['--port', '4711'], env: { FOO: '1' } }
        },
        'win32',
        'x64'
      );
      expect(config).toMatchObject({
        mode: 'spawn',
        command: 'C:/vendor/codelldb.exe',
        args: ['--port', '4711'],
        port: 4711
      });
      // CodeLLDB outlives the debuggee, so its pipes never close with it (issue #856).
      expect((config as { forwardStdio?: unknown }).forwardStdio).toEqual({ adapterOutlivesDebuggee: true });
    });

    it('omits stdio forwarding on POSIX', () => {
      const config = CppAdapterPolicy.getAdapterSpawnConfig!(
        { ...payload, adapterCommand: { command: 'codelldb', args: [] } },
        'linux',
        'x64'
      );
      expect((config as { forwardStdio?: unknown }).forwardStdio).toBeUndefined();
    });

    // The adapter resolves CodeLLDB and hands the path in; nothing is guessed under the
    // working directory, which may not be this account's and from which the result is run.
    it('refuses to guess where CodeLLDB is when no path was resolved', () => {
      expect(() => CppAdapterPolicy.getAdapterSpawnConfig!(payload, 'linux', 'x64')).toThrow(/CodeLLDB executable path was not resolved/);
    });

    it('spawns the CodeLLDB it is handed', () => {
      const resolved = path.join('/opt', 'codelldb', 'adapter', 'codelldb');
      const config = CppAdapterPolicy.getAdapterSpawnConfig!({ ...payload, executablePath: resolved }, 'linux', 'x64');
      expect((config as { command: string }).command).toBe(resolved);
    });

    it('enables the native PDB reader in the win32 env', () => {
      const config = CppAdapterPolicy.getAdapterSpawnConfig!({ ...payload, executablePath: 'C:\\codelldb\\adapter\\codelldb.exe' }, 'win32', 'x64');
      const env = (config as { env?: NodeJS.ProcessEnv }).env;
      expect(env?.LLDB_USE_NATIVE_PDB_READER).toBe('1');
    });

    it('defaults platform/arch to the host when omitted', () => {
      const config = CppAdapterPolicy.getAdapterSpawnConfig!({ ...payload, executablePath: path.join('/opt', 'codelldb') });
      expect((config as { command: string }).command).toBeTruthy();
      expect((config as { args: string[] }).args).toEqual(['--port', '4711']);
    });
  });

  describe('matchesAdapter', () => {
    it('matches CodeLLDB command shapes', () => {
      expect(CppAdapterPolicy.matchesAdapter!({ command: '/opt/codelldb', args: [] })).toBe(true);
      expect(CppAdapterPolicy.matchesAdapter!({ command: 'node', args: ['debugpy'] })).toBe(false);
    });
  });

  it('throws when building child session args', () => {
    expect(() => CppAdapterPolicy.buildChildStartArgs()).toThrow(
      'CppAdapterPolicy does not support child sessions'
    );
  });

  it("treats only 'initialized' as the child-ready event", () => {
    const event = (name: string): DebugProtocol.Event => ({ seq: 1, type: 'event', event: name });
    expect(CppAdapterPolicy.isChildReadyEvent!(event('initialized'))).toBe(true);
    expect(CppAdapterPolicy.isChildReadyEvent!(event('stopped'))).toBe(false);
  });

  it('reads locals from the shared LLDB scope names', () => {
    expect(CppAdapterPolicy.getLocalScopeName!()).toEqual(['Local', 'Locals']);
  });

  it('resolves executable path from inputs only, deferring to the adapter otherwise', () => {
    expect(CppAdapterPolicy.resolveExecutablePath!('/custom/codelldb')).toBe('/custom/codelldb');
    // CODELLDB_PATH env var is handled in codelldb-resolver.ts, not here
    expect(CppAdapterPolicy.resolveExecutablePath!()).toBeUndefined();
  });

  it('reports CodeLLDB debugger capabilities', () => {
    expect(CppAdapterPolicy.getDebuggerConfiguration!()).toEqual({
      requiresStrictHandshake: false,
      skipConfigurationDone: false,
      supportsVariableType: true,
      supportsValueFormat: true,
      supportsMemoryReferences: true
    });
  });

  it('never queues commands', () => {
    expect(CppAdapterPolicy.requiresCommandQueueing()).toBe(false);
    // The verdict is constant — the policy's shouldQueueCommand ignores the
    // command name and state entirely.
    const handling = CppAdapterPolicy.shouldQueueCommand();
    expect(handling).toEqual({
      shouldQueue: false,
      shouldDefer: false,
      reason: 'C++/CodeLLDB adapter does not queue commands'
    });
  });

  it('tracks initialization state via the shared LLDB state helpers', () => {
    const state = CppAdapterPolicy.createInitialState!();
    expect(CppAdapterPolicy.isInitialized!(state)).toBe(false);
    CppAdapterPolicy.updateStateOnEvent!('initialized', undefined, state);
    expect(CppAdapterPolicy.isInitialized!(state)).toBe(true);
    CppAdapterPolicy.updateStateOnCommand!('configurationDone', undefined, state);
    expect(state.configurationDone).toBe(true);
  });

  describe('stack frame filtering (issue #369)', () => {
    const frame = (name: string, file: string, id = 1) =>
      ({ id, name, file, line: 1, column: 1 });

    const cases: Array<{ desc: string; name: string; file: string; internal: boolean }> = [
      { desc: 'LLDB-synthesized unnamed symbol', name: '___lldb_unnamed_symbol123', file: '<unknown_source>', internal: true },
      { desc: 'unnamed symbol with leading @ sigil', name: '@___lldb_unnamed_symbol3688', file: '<unknown_source>', internal: true },
      { desc: 'glibc __GI_ alias', name: '__GI___clock_nanosleep', file: '../sysdeps/unix/sysv/linux/clock_nanosleep.c', internal: true },
      { desc: 'syscall wrapper without source', name: 'clock_nanosleep', file: '<unknown_source>', internal: true },
      { desc: 'syscall wrapper with empty source', name: 'nanosleep', file: '', internal: true },
      { desc: 'syscall wrapper under system path', name: 'epoll_wait', file: '/usr/lib/x86_64-linux-gnu/libc.so.6', internal: true },
      { desc: 'libc start under glibc build path', name: '__libc_start_main', file: './nptl/libc_start_call_main.c', internal: true },
      { desc: 'CRT entry point without source', name: '_start', file: '<unknown_source>', internal: true },
      { desc: 'user function NAMED nanosleep with workspace source', name: 'nanosleep', file: '/home/user/project/src/timing.cpp', internal: false },
      { desc: 'user function named select with workspace source', name: 'select', file: '/home/user/project/src/picker.cpp', internal: false },
      { desc: 'normal user frame', name: 'busy_wait()', file: '/home/user/project/pause_test.cpp', internal: false },
      { desc: 'plain user main', name: 'main', file: '/home/user/project/main.cpp', internal: false },
      { desc: 'user frame with no source but non-matching name', name: 'stripped_user_fn', file: '<unknown_source>', internal: false },
      // Windows (issue #824). CodeLLDB's path-less frames reach the filter with
      // the source *name* in `file` — '@symbol' — so "no user source" must
      // recognise that label; the CRT start-up and the NT / kernel32 /
      // winpthreads wait plumbing hide under the same name + no-user-source rule.
      { desc: 'Windows: ntdll syscall stub with @symbol source', name: 'NtWaitForSingleObject', file: '@NtWaitForSingleObject', internal: true },
      { desc: 'Windows: kernel32 wait with @symbol source', name: 'WaitForSingleObjectEx', file: '@WaitForSingleObjectEx', internal: true },
      { desc: 'Windows: winpthreads frame with @symbol source', name: 'pthread_cond_timedwait_relative_np', file: '@pthread_cond_timedwait_relative_np', internal: true },
      { desc: 'Windows: MinGW CRT start-up', name: '__tmainCRTStartup', file: '@__tmainCRTStartup', internal: true },
      { desc: 'Windows: CRT entry whose source label is .l_start', name: 'mainCRTStartup', file: '@.l_start', internal: true },
      { desc: 'Windows: kernel32 thread start thunk', name: 'BaseThreadInitThunk', file: '@BaseThreadInitThunk', internal: true },
      { desc: 'Windows: ntdll thread start', name: 'RtlUserThreadStart', file: '@RtlUserThreadStart', internal: true },
      { desc: 'Windows: break-in thread top frame (a pause lands here)', name: 'DbgBreakPoint', file: '@DbgBreakPoint', internal: true },
      { desc: 'Windows: break-in thread entry', name: 'DbgUiRemoteBreakin', file: '@DbgUiRemoteBreakin', internal: true },
      { desc: 'Windows: MSVC CRT start-up under the vctools source tree', name: '__scrt_common_main_seh', file: 'D:\\a\\_work\\1\\s\\src\\vctools\\crt\\vcstartup\\src\\startup\\exe_common.inl', internal: true },
      { desc: 'Windows: kernel32 Sleep without source', name: 'Sleep', file: '<unknown_source>', internal: true },
      { desc: 'Windows: nanosleep from the MinGW system header', name: 'nanosleep', file: 'C:\\msys64\\mingw64\\include\\pthread_time.h', internal: true },
      { desc: 'Windows: nanosleep from a MinGW-w64 sysroot header (w64devkit, llvm-mingw)', name: 'nanosleep', file: 'C:\\w64devkit\\x86_64-w64-mingw32\\include\\pthread_time.h', internal: true },
      { desc: 'Windows: user poll() under a project lib folder is kept (the lib root is anchored)', name: 'poll', file: 'C:\\proj\\lib\\net.cpp', internal: false },
      { desc: 'glibc 2.34 internal pthread name under the nptl build path', name: '___pthread_cond_wait', file: './nptl/pthread_cond_wait.c', internal: true },
      { desc: 'user poll() under a project lib folder on Linux is kept too', name: 'poll', file: '/home/user/project/lib/net.c', internal: false },
      { desc: 'Windows: user function named Sleep with workspace source', name: 'Sleep', file: 'C:\\proj\\src\\timer.cpp', internal: false },
      { desc: 'Windows: user main with a path', name: 'main', file: 'C:\\work\\examples\\cpp\\pause_test.cpp', internal: false },
      { desc: 'Windows: std sleep_for from the MinGW C++ header (name not matched)', name: 'std::this_thread::sleep_for<long long, std::ratio<1, 1000>>', file: 'C:\\msys64\\mingw64\\include\\c++\\15.2.0\\bits\\this_thread_sleep.h', internal: false },
      { desc: 'stripped user frame with an @symbol label but a non-matching name', name: 'stripped_user_fn', file: '@stripped_user_fn', internal: false },
    ];

    it.each(cases)('isInternalFrame: $desc -> $internal', ({ name, file, internal }) => {
      expect(CppAdapterPolicy.isInternalFrame!(frame(name, file))).toBe(internal);
    });

    it('filterStackFrames reduces the measured Windows pause stack to the program (issue #824)', () => {
      // examples/cpp/pause_test.cpp paused in its sleep loop, as CodeLLDB 1.11.8
      // reports it on Windows 11 with MSYS2 g++ (the issue's measurement).
      const frames = [
        frame('NtWaitForSingleObject', '@NtWaitForSingleObject', 1),
        frame('WaitForSingleObjectEx', '@WaitForSingleObjectEx', 2),
        frame('pthread_cond_timedwait_relative_np', '@pthread_cond_timedwait_relative_np', 3),
        frame('pthread_testcancel', '@pthread_testcancel', 4),
        frame('pthread_mutexattr_setprioceiling', '@pthread_mutexattr_setprioceiling', 5),
        frame('nanosleep', 'C:\\msys64\\mingw64\\include\\pthread_time.h', 6),
        frame('std::this_thread::sleep_for<long long, std::ratio<1, 1000>>', 'C:\\msys64\\mingw64\\include\\c++\\15.2.0\\bits\\this_thread_sleep.h', 7),
        frame('main', 'C:\\work\\examples\\cpp\\pause_test.cpp', 8),
        frame('__tmainCRTStartup', '@__tmainCRTStartup', 9),
        frame('mainCRTStartup', '@.l_start', 10),
        frame('BaseThreadInitThunk', '@BaseThreadInitThunk', 11),
        frame('RtlUserThreadStart', '@RtlUserThreadStart', 12),
      ];
      const filtered = CppAdapterPolicy.filterStackFrames!(frames, false);
      expect(filtered.map((f) => f.id)).toEqual([7, 8]);
    });

    it('filterStackFrames hides internal frames and keeps user frames in order', () => {
      const frames = [
        frame('busy_wait()', '/home/user/project/pause_test.cpp', 1),
        frame('__GI___clock_nanosleep', '../sysdeps/unix/sysv/linux/clock_nanosleep.c', 2),
        frame('main', '/home/user/project/pause_test.cpp', 3),
        frame('__libc_start_main', '<unknown_source>', 4),
        frame('_start', '<unknown_source>', 5),
      ];
      const filtered = CppAdapterPolicy.filterStackFrames!(frames, false);
      expect(filtered.map((f) => f.id)).toEqual([1, 3]);
    });

    it('filterStackFrames returns every frame when includeInternals is set', () => {
      const frames = [
        frame('@___lldb_unnamed_symbol3688', '<unknown_source>', 1),
        frame('__libc_start_main', '<unknown_source>', 2),
      ];
      expect(CppAdapterPolicy.filterStackFrames!(frames, true)).toEqual(frames);
    });

    it('filterStackFrames has no empty-result fallback of its own (central #346 guarantee)', () => {
      const frames = [
        frame('@___lldb_unnamed_symbol3688', '<unknown_source>', 1),
        frame('__libc_start_main', '<unknown_source>', 2),
      ];
      expect(CppAdapterPolicy.filterStackFrames!(frames, false)).toEqual([]);
    });
  });
});
