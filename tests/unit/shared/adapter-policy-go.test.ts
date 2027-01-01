import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';
import { spawn } from 'child_process';
import { GoAdapterPolicy } from '../../../packages/shared/src/interfaces/adapter-policy-go.js';
import { commandNamed } from '../../test-utils/helpers/command-name.js';

// validateExecutable dynamically imports child_process — mock it so no real
// process is ever spawned (hermetic; no dependency on installed tools or load).
vi.mock('child_process', () => ({ spawn: vi.fn() }));

/** Fake child whose stdout/exit/error behavior is scripted per test. */
function mockSpawnChild(script: (child: EventEmitter & { stdout: EventEmitter }) => void): void {
  vi.mocked(spawn).mockImplementationOnce(() => {
    const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter };
    child.stdout = new EventEmitter();
    // Emit after validateExecutable has attached its listeners
    setImmediate(() => script(child));
    return child as unknown as ReturnType<typeof spawn>;
  });
}

describe('GoAdapterPolicy', () => {
  // ===== Identity =====

  it('has name "go"', () => {
    expect(GoAdapterPolicy.name).toBe('go');
  });

  it('does not support reverse start debugging', () => {
    expect(GoAdapterPolicy.supportsReverseStartDebugging).toBe(false);
  });

  it('has child session strategy "none"', () => {
    expect(GoAdapterPolicy.childSessionStrategy).toBe('none');
  });

  // ===== Child sessions =====

  it('rejects child session support', () => {
    expect(() => GoAdapterPolicy.buildChildStartArgs()).toThrow(/does not support child sessions/);
  });

  it('isChildReadyEvent returns true for initialized event', () => {
    expect(GoAdapterPolicy.isChildReadyEvent({ event: 'initialized', seq: 1, type: 'event' } as any)).toBe(true);
  });

  it('isChildReadyEvent returns false for other events', () => {
    expect(GoAdapterPolicy.isChildReadyEvent({ event: 'stopped', seq: 1, type: 'event' } as any)).toBe(false);
  });

  // ===== Local variable extraction =====

  it('extracts local variables from Locals scope', () => {
    const frames = [{ id: 1 }];
    const scopes = {
      1: [{ name: 'Locals', variablesReference: 10 }]
    };
    const variables = {
      10: [
        { name: 'x', value: '42' },
        { name: 'y', value: 'hello' }
      ]
    };

    const locals = GoAdapterPolicy.extractLocalVariables(
      frames as any, scopes as any, variables as any
    );

    expect(locals.variables).toEqual([
      { name: 'x', value: '42' },
      { name: 'y', value: 'hello' }
    ]);
    expect(locals.scopeRefs).toEqual([10]);
  });

  it('also accepts "Local" scope name', () => {
    const frames = [{ id: 1 }];
    const scopes = {
      1: [{ name: 'Local', variablesReference: 10 }]
    };
    const variables = {
      10: [{ name: 'x', value: '1' }]
    };

    const locals = GoAdapterPolicy.extractLocalVariables(
      frames as any, scopes as any, variables as any
    );

    expect(locals.variables).toEqual([{ name: 'x', value: '1' }]);
  });

  it('extracts locals when Delve appends the optimized-function warning to the scope name', () => {
    const frames = [{ id: 1 }];
    const scopes = {
      1: [{ name: 'Locals (warning: optimized function)', variablesReference: 10 }]
    };
    const variables = {
      10: [{ name: 'counter', value: '7' }]
    };

    const locals = GoAdapterPolicy.extractLocalVariables(
      frames as any, scopes as any, variables as any
    );

    expect(locals.variables).toEqual([{ name: 'counter', value: '7' }]);
  });

  it('does not match unrelated scope names that merely start with "Local"', () => {
    const locals = GoAdapterPolicy.extractLocalVariables(
      [{ id: 1 }] as any,
      { 1: [{ name: 'Localization', variablesReference: 10 }] } as any,
      { 10: [{ name: 'x', value: '1' }] } as any
    );
    expect(locals).toEqual({ variables: [], scopeRefs: [] });
  });

  it('filters underscore-prefixed variables but keeps blank identifier _', () => {
    const frames = [{ id: 1 }];
    const scopes = {
      1: [{ name: 'Locals', variablesReference: 10 }]
    };
    const variables = {
      10: [
        { name: 'x', value: '42' },
        { name: '_internal', value: 'hidden' },
        { name: '__dunder', value: 'hidden' },
        { name: '_', value: 'blank' }
      ]
    };

    const locals = GoAdapterPolicy.extractLocalVariables(
      frames as any, scopes as any, variables as any
    );

    expect(locals.variables).toEqual([
      { name: 'x', value: '42' },
      { name: '_', value: 'blank' }
    ]);
  });

  it('includes all variables when includeSpecial is true', () => {
    const frames = [{ id: 1 }];
    const scopes = {
      1: [{ name: 'Locals', variablesReference: 10 }]
    };
    const variables = {
      10: [
        { name: 'x', value: '42' },
        { name: '_internal', value: 'hidden' }
      ]
    };

    const locals = GoAdapterPolicy.extractLocalVariables(
      frames as any, scopes as any, variables as any, true
    );

    expect(locals.variables).toHaveLength(2);
  });

  it('returns empty array when no stack frames', () => {
    const locals = GoAdapterPolicy.extractLocalVariables(
      [], {} as any, {} as any
    );
    expect(locals).toEqual({ variables: [], scopeRefs: [] });
  });

  it('returns empty array when no scopes for frame', () => {
    const locals = GoAdapterPolicy.extractLocalVariables(
      [{ id: 1 }] as any, {} as any, {} as any
    );
    expect(locals).toEqual({ variables: [], scopeRefs: [] });
  });

  it('returns empty array when scopes array is empty', () => {
    const locals = GoAdapterPolicy.extractLocalVariables(
      [{ id: 1 }] as any, { 1: [] } as any, {} as any
    );
    expect(locals).toEqual({ variables: [], scopeRefs: [] });
  });

  it('returns empty array when no Locals scope found', () => {
    const locals = GoAdapterPolicy.extractLocalVariables(
      [{ id: 1 }] as any,
      { 1: [{ name: 'Globals', variablesReference: 10 }] } as any,
      { 10: [{ name: 'x', value: '1' }] } as any
    );
    expect(locals).toEqual({ variables: [], scopeRefs: [] });
  });

  it('returns empty array when variables for scope are missing', () => {
    const locals = GoAdapterPolicy.extractLocalVariables(
      [{ id: 1 }] as any,
      { 1: [{ name: 'Locals', variablesReference: 99 }] } as any,
      {} as any
    );
    expect(locals).toEqual({ variables: [], scopeRefs: [] });
  });

  // ===== Scope and configuration =====

  it('getLocalScopeName returns ["Locals", "Arguments"]', () => {
    expect(GoAdapterPolicy.getLocalScopeName()).toEqual(['Locals', 'Arguments']);
  });

  it('getDapAdapterConfiguration returns dlv-dap type', () => {
    expect(GoAdapterPolicy.getDapAdapterConfiguration()).toEqual({ type: 'dlv-dap' });
  });

  it('getDebuggerConfiguration returns expected values', () => {
    const config = GoAdapterPolicy.getDebuggerConfiguration();
    expect(config.requiresStrictHandshake).toBe(false);
    expect(config.skipConfigurationDone).toBe(false);
    expect(config.supportsVariableType).toBe(true);
  });

  // ===== Executable resolution =====

  it('resolves executable from provided path', () => {
    expect(GoAdapterPolicy.resolveExecutablePath('/custom/dlv')).toBe('/custom/dlv');
  });

  it('resolves executable from DLV_PATH env var', () => {
    vi.stubEnv('DLV_PATH', '/env/dlv');
    expect(GoAdapterPolicy.resolveExecutablePath()).toBe('/env/dlv');
  });

  it('defaults to "dlv" when no path or env var', () => {
    vi.stubEnv('DLV_PATH', undefined);
    expect(GoAdapterPolicy.resolveExecutablePath()).toBe('dlv');
  });

  // ===== Command queueing =====

  it('does not require command queueing', () => {
    expect(GoAdapterPolicy.requiresCommandQueueing()).toBe(false);
  });

  it('shouldQueueCommand returns shouldQueue false', () => {
    const result = GoAdapterPolicy.shouldQueueCommand();
    expect(result.shouldQueue).toBe(false);
    expect(result.shouldDefer).toBe(false);
  });

  // ===== State management =====

  it('creates initial state with initialized and configurationDone false', () => {
    const state = GoAdapterPolicy.createInitialState();
    expect(state.initialized).toBe(false);
    expect(state.configurationDone).toBe(false);
  });

  it('updateStateOnCommand sets configurationDone', () => {
    const state = GoAdapterPolicy.createInitialState();
    GoAdapterPolicy.updateStateOnCommand('configurationDone', {}, state);
    expect(state.configurationDone).toBe(true);
  });

  it('updateStateOnCommand ignores other commands', () => {
    const state = GoAdapterPolicy.createInitialState();
    GoAdapterPolicy.updateStateOnCommand('continue', {}, state);
    expect(state.configurationDone).toBe(false);
  });

  it('updateStateOnEvent sets initialized on initialized event', () => {
    const state = GoAdapterPolicy.createInitialState();
    GoAdapterPolicy.updateStateOnEvent('initialized', {}, state);
    expect(state.initialized).toBe(true);
  });

  it('updateStateOnEvent ignores other events', () => {
    const state = GoAdapterPolicy.createInitialState();
    GoAdapterPolicy.updateStateOnEvent('stopped', {}, state);
    expect(state.initialized).toBe(false);
  });

  it('isInitialized reflects state', () => {
    const state = GoAdapterPolicy.createInitialState();
    expect(GoAdapterPolicy.isInitialized(state)).toBe(false);
    state.initialized = true;
    expect(GoAdapterPolicy.isInitialized(state)).toBe(true);
  });

  it('isConnected reflects initialized state', () => {
    const state = GoAdapterPolicy.createInitialState();
    expect(GoAdapterPolicy.isConnected(state)).toBe(false);
    state.initialized = true;
    expect(GoAdapterPolicy.isConnected(state)).toBe(true);
  });

  // ===== Adapter matching =====

  it('matches adapter command "dlv"', () => {
    expect(GoAdapterPolicy.matchesAdapter({
      command: 'dlv', args: ['dap']
    })).toBe(true);
  });

  it('matches adapter command path ending with /dlv', () => {
    expect(GoAdapterPolicy.matchesAdapter({
      command: '/usr/local/bin/dlv', args: ['dap']
    })).toBe(true);
  });

  it('matches adapter args containing "dlv dap"', () => {
    expect(GoAdapterPolicy.matchesAdapter({
      command: 'some-wrapper', args: ['dlv dap', '--listen=:0']
    })).toBe(true);
  });

  it('matches adapter args containing "delve"', () => {
    expect(GoAdapterPolicy.matchesAdapter({
      command: 'some-wrapper', args: ['run', 'delve']
    })).toBe(true);
  });

  it('does not match unrelated adapter commands', () => {
    expect(GoAdapterPolicy.matchesAdapter({
      command: 'python', args: ['-m', 'debugpy.adapter']
    })).toBe(false);
  });

  // ===== Initialization behavior =====

  it('getInitializationBehavior returns expected defaults', () => {
    const policy: import('@debugmcp/shared').AdapterPolicy = GoAdapterPolicy;
    const behavior = policy.getInitializationBehavior();
    expect(behavior.deferConfigDone).toBe(false);
    expect('defaultStopOnEntry' in behavior).toBe(false);
    expect(behavior.sendAttachBeforeInitialized).toBe(true);
    expect(policy.getAttachBehavior?.()?.pauseAfterAttach).toBeFalsy();
    expect(policy.getAttachBehavior?.()?.resumeBeforeDetach).toBeFalsy();
    expect(behavior.sendLaunchBeforeConfig).toBe(true);
  });

  // ===== DAP client behavior =====

  it('getDapClientBehavior returns expected defaults', () => {
    const behavior = GoAdapterPolicy.getDapClientBehavior();
    expect(behavior.mirrorBreakpointsToChild).toBe(false);
    expect(behavior.pauseAfterChildAttach).toBe(false);
    expect(behavior.suppressPostAttachConfigDone).toBe(false);
    expect(behavior.childInitTimeout).toBe(5000);
  });

  it('getDapClientBehavior handles runInTerminal reverse request', async () => {
    const behavior = GoAdapterPolicy.getDapClientBehavior();
    const sendResponse = vi.fn();
    const context = { sendResponse } as any;
    const request = { command: 'runInTerminal', seq: 1, type: 'request' } as any;

    const result = await behavior.handleReverseRequest!(request, context);

    expect(result.handled).toBe(true);
    expect(sendResponse).toHaveBeenCalledWith(request, {});
  });

  it('getDapClientBehavior does not handle unknown reverse requests', async () => {
    const behavior = GoAdapterPolicy.getDapClientBehavior();
    const context = { sendResponse: vi.fn() } as any;
    const request = { command: 'unknown', seq: 1, type: 'request' } as any;

    const result = await behavior.handleReverseRequest!(request, context);

    expect(result.handled).toBe(false);
  });

  // ===== Stack frame filtering =====

  it('filterStackFrames removes runtime and testing frames', () => {
    const frames = [
      { id: 1, name: 'main.Run', file: '/app/main.go', line: 10, column: 0 },
      { id: 2, name: 'runtime.goexit', file: '/usr/local/go/src/runtime/asm_amd64.s', line: 1, column: 0 },
      { id: 3, name: 'testing.tRunner', file: '/usr/local/go/src/testing/testing.go', line: 1, column: 0 },
      { id: 4, name: 'helper.Do', file: '/app/helper.go', line: 20, column: 0 }
    ];

    const filtered = GoAdapterPolicy.filterStackFrames!(frames as any, false);

    expect(filtered).toHaveLength(2);
    expect(filtered[0].name).toBe('main.Run');
    expect(filtered[1].name).toBe('helper.Do');
  });

  it('filterStackFrames returns all frames when includeInternals is true', () => {
    const frames = [
      { id: 1, name: 'main.Run', file: '/app/main.go', line: 10, column: 0 },
      { id: 2, name: 'runtime.goexit', file: '/usr/local/go/src/runtime/asm_amd64.s', line: 1, column: 0 }
    ];

    const filtered = GoAdapterPolicy.filterStackFrames!(frames as any, true);

    expect(filtered).toHaveLength(2);
  });

  it('filterStackFrames handles frames with empty file path', () => {
    const frames = [
      { id: 1, name: 'main.Run', file: '/app/main.go', line: 10, column: 0 },
      { id: 2, name: 'unknown', file: '', line: 0, column: 0 }
    ];

    const filtered = GoAdapterPolicy.filterStackFrames!(frames as any, false);

    // Empty file path does not match /runtime/ or /testing/, so it's kept
    expect(filtered).toHaveLength(2);
  });

  // ===== isInternalFrame =====

  it('isInternalFrame returns true for runtime frames', () => {
    expect(GoAdapterPolicy.isInternalFrame!({ id: 1, name: 'runtime.goexit', file: '/usr/local/go/src/runtime/asm.s', line: 1, column: 0 } as any)).toBe(true);
  });

  it('isInternalFrame returns true for testing frames', () => {
    expect(GoAdapterPolicy.isInternalFrame!({ id: 1, name: 'testing.tRunner', file: '/usr/local/go/src/testing/testing.go', line: 1, column: 0 } as any)).toBe(true);
  });

  it('isInternalFrame returns false for user frames', () => {
    expect(GoAdapterPolicy.isInternalFrame!({ id: 1, name: 'main.Run', file: '/app/main.go', line: 10, column: 0 } as any)).toBe(false);
  });

  // ===== Adapter spawn config =====

  it('getAdapterSpawnConfig uses adapterCommand when provided', () => {
    const payload = {
      adapterCommand: { command: 'custom-dlv', args: ['dap'], env: { GOPATH: '/go' } },
      adapterHost: '127.0.0.1',
      adapterPort: 9876,
      logDir: '/logs'
    };

    const config = GoAdapterPolicy.getAdapterSpawnConfig!(payload as any);

    expect(config.command).toBe('custom-dlv');
    expect(config.args).toEqual(['dap']);
    expect(config.host).toBe('127.0.0.1');
    expect(config.port).toBe(9876);
    expect(config.env).toEqual({ GOPATH: '/go' });
  });

  it('getAdapterSpawnConfig builds default dlv dap command', () => {
    const payload = {
      executablePath: '/usr/local/bin/dlv',
      adapterHost: '127.0.0.1',
      adapterPort: 5678,
      logDir: '/logs'
    };

    const config = GoAdapterPolicy.getAdapterSpawnConfig!(payload as any);

    expect(config.command).toBe('/usr/local/bin/dlv');
    expect(config.args).toContain('dap');
    expect(config.args).toContain('--listen');
    expect(config.args).toContain('127.0.0.1:5678');
    expect(config.args).toContain('--log');
    expect(config.args).toContain('--log-dest');
    expect(config.args).toContain('/logs');
  });

  it('getAdapterSpawnConfig defaults to "dlv" when no executable specified', () => {
    const payload = {
      adapterHost: '127.0.0.1',
      adapterPort: 4444,
      logDir: '/logs'
    };

    const config = GoAdapterPolicy.getAdapterSpawnConfig!(payload as any);

    expect(config.command).toBe('dlv');
  });

  // ===== validateExecutable =====

  // ===== Function-breakpoint name hints (issue #308) =====

  describe('normalizeStopReason: an attach\'s own first stop is a pause (issue #1537)', () => {
    const base = { pausePending: false, lineBreakpointCount: 0, functionBreakpointCount: 0 };
    const attachFirst = { ...base, sessionMode: 'attach' as const, firstStop: true, stopOnEntry: true };
    const normalize = (reason: string, context: Record<string, unknown>) =>
      GoAdapterPolicy.normalizeStopReason?.(reason, { reason, threadId: 1, allThreadsStopped: true }, context as never);

    it("reports Delve's entry stop on an attach as the attach's pause, the raw reason kept by the core", () => {
      expect(normalize('entry', attachFirst)).toBe('pause');
    });

    it.each([
      ['a launch (its entry stop stays entry, as on main)', { ...attachFirst, sessionMode: 'launch' }],
      ['a later stop', { ...attachFirst, firstStop: false }],
      ['an attach that opted out of stopOnEntry', { ...attachFirst, stopOnEntry: false }],
      ['a pause in flight', { ...attachFirst, pausePending: true }],
      ['no session mode', { ...attachFirst, sessionMode: undefined }]
    ])('keeps the raw reason on %s', (_label, context) => {
      expect(normalize('entry', context)).toBeUndefined();
    });

    it.each(['breakpoint', 'step', 'pause', 'exception', 'function breakpoint'])('never touches a %s stop', reason => {
      expect(normalize(reason, attachFirst)).toBeUndefined();
    });
  });

  describe('functionBreakpointNameHint', () => {
    const hint = GoAdapterPolicy.functionBreakpointNameHint!;

    it('warns for a bare identifier (never binds in Delve)', () => {
      expect(hint('main')).toMatch(/package-qualified/);
      expect(hint('main')).toContain("'main.main'");
      expect(hint('helper')).toMatch(/will never bind/);
    });

    it('accepts package-qualified names silently', () => {
      expect(hint('main.main')).toBeUndefined();
      expect(hint('mypkg.Process')).toBeUndefined();
      expect(hint('(*mypkg.T).Method')).toBeUndefined();
    });
  });

  describe('validateExecutable', () => {
    it('resolves true when the command produces output and exits 0', async () => {
      mockSpawnChild((child) => {
        child.stdout.emit('data', 'Delve Debugger Version: 1.0.0');
        child.emit('exit', 0);
      });
      const result = await GoAdapterPolicy.validateExecutable!('dlv');
      expect(result).toBe(true);
      expect(spawn).toHaveBeenCalledWith(commandNamed('dlv'), ['version'], expect.anything());
    });

    it('resolves false when the command does not exist (spawn error)', async () => {
      mockSpawnChild((child) => {
        child.emit('error', new Error('spawn ENOENT'));
      });
      const result = await GoAdapterPolicy.validateExecutable!('nonexistent_command_that_does_not_exist_12345');
      expect(result).toBe(false);
    });

    it('resolves false when the command exits non-zero', async () => {
      mockSpawnChild((child) => {
        child.stdout.emit('data', 'some error text');
        child.emit('exit', 1);
      });
      const result = await GoAdapterPolicy.validateExecutable!('dlv');
      expect(result).toBe(false);
    });

    it('resolves false when the command exits 0 without output', async () => {
      mockSpawnChild((child) => {
        child.emit('exit', 0);
      });
      const result = await GoAdapterPolicy.validateExecutable!('dlv');
      expect(result).toBe(false);
    });
  });
  // ===== Exit code from Delve's console line (issue #753) =====

  describe('debuggeeExitCodeFromOutput', () => {
    const read = (category: string, text: string) => GoAdapterPolicy.debuggeeExitCodeFromOutput(category, text);

    it.each([
      ['Process 26436 has exited with status 0\n', 0],
      ['Process 26436 has exited with status 7\n', 7],
      ['Process 1 has exited with status 3221225781\n', 3221225781],
      ['Process 26436 has exited with status 0\r\n', 0]
    ])('reads the status out of %j', (text, expected) => {
      expect(read('console', text)).toBe(expected);
    });

    it('ignores the same words on the debuggee\'s own stdout', () => {
      expect(read('stdout', 'Process 1 has exited with status 7\n')).toBeUndefined();
    });

    it.each([
      'Detaching\n',
      'Detaching and terminating target process\n',
      "Type 'dlv help' for list of commands.\n",
      'Process 1 has exited with status 0 and more\n',
      'Hello, World!\n'
    ])('returns undefined for other console text: %j', (text) => {
      expect(read('console', text)).toBeUndefined();
    });

    it('declares that Delve reports the status only in reply to disconnect', () => {
      expect(GoAdapterPolicy.exitStatusReportedOnDisconnect).toBe(true);
    });

    it('treats a negative status (signal kill) as no exit code', () => {
      expect(read('console', 'Process 1 has exited with status -1\n')).toBeUndefined();
    });
  });
});
