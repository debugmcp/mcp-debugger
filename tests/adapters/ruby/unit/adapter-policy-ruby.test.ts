/**
 * Unit tests for RubyAdapterPolicy and the rdbg invocation helper.
 *
 * Covers the spawn-config matrix introduced with the direct-connect redesign:
 * - attach => { mode: 'connect' } with validated host/port
 * - launch => { mode: 'spawn' } echoing the adapter-built command
 * - error paths: invalid attach port, missing launch adapterCommand
 * plus the Ruby-specific policy hooks (evaluate context, post-attach pause,
 * local scope extraction) and Windows .bat invocation handling.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RubyAdapterPolicy, getPolicyForLanguage, DebugLanguage } from '@debugmcp/shared';
import { buildRdbgInvocation } from '@debugmcp/adapter-ruby';
import type { DebugProtocol } from '@vscode/debugprotocol';
import type { Variable } from '@debugmcp/shared';

/**
 * extractLocalVariables takes the DOMAIN Variable (models/index.ts), which
 * carries `expandable` alongside name/value/type — rdbg's scalars are all
 * leaves here.
 */
const rubyVar = (name: string, value: string, type: string): Variable =>
  ({ name, value, type, expandable: false });

const basePayload = {
  executablePath: '/usr/bin/ruby',
  adapterHost: '127.0.0.1',
  adapterPort: 4711,
  logDir: '/tmp/logs',
  scriptPath: '/workspace/app.rb'
};

describe('RubyAdapterPolicy.getAdapterSpawnConfig', () => {
  it('returns a connect config for attach with discrete host and port', () => {
    const config = RubyAdapterPolicy.getAdapterSpawnConfig!({
      ...basePayload,
      scriptPath: 'attach://remote',
      launchConfig: { request: 'attach', host: '10.0.0.5', port: 12345 }
    });

    // With what should be listening there, for the answer of an attach that
    // reaches something else (issue #1139).
    expect(config).toEqual({
      mode: 'connect',
      host: '10.0.0.5',
      port: 12345,
      logDir: '/tmp/logs',
      listener: 'an rdbg debug server (rdbg --open --port 12345 …)'
    });
  });

  it('defaults attach host to 127.0.0.1', () => {
    const config = RubyAdapterPolicy.getAdapterSpawnConfig!({
      ...basePayload,
      launchConfig: { request: 'attach', port: 9229 }
    });

    expect(config).toMatchObject({ mode: 'connect', host: '127.0.0.1', port: 9229 });
  });

  it.each([
    ['missing', undefined],
    ['zero', 0],
    ['negative', -5],
    ['out of range', 70000],
    ['non-numeric', '12345']
  ])('throws a clear error when the attach port is %s', (_label, port) => {
    expect(() =>
      RubyAdapterPolicy.getAdapterSpawnConfig!({
        ...basePayload,
        launchConfig: { request: 'attach', port } as Record<string, unknown>
      })
    ).toThrow(/Ruby attach requires a valid TCP port/);
  });

  it('never falls back to the proxy adapterPort on attach', () => {
    // Regression: the imported code silently used payload.adapterPort when
    // the attach port failed to parse, producing a confusing connect timeout.
    expect(() =>
      RubyAdapterPolicy.getAdapterSpawnConfig!({
        ...basePayload,
        launchConfig: { request: 'attach' }
      })
    ).toThrow();
  });

  it('returns a spawn config echoing the adapter command for launch', () => {
    const config = RubyAdapterPolicy.getAdapterSpawnConfig!({
      ...basePayload,
      launchConfig: { request: 'launch' },
      adapterCommand: {
        command: '/usr/bin/rdbg',
        args: ['--open', '--host', '127.0.0.1', '--port', '4711'],
        env: { FOO: 'bar' }
      }
    });

    expect(config).toEqual({
      mode: 'spawn',
      command: '/usr/bin/rdbg',
      args: ['--open', '--host', '127.0.0.1', '--port', '4711'],
      host: '127.0.0.1',
      port: 4711,
      logDir: '/tmp/logs',
      env: { FOO: 'bar' },
      forwardStdio: { excludeStderrLinePattern: /^DEBUGGER: / },
      adapterExitCodeIsDebuggeeExitCode: true
    });
  });

  it('opts launch mode into stdio forwarding with an rdbg banner exclusion (issue #222)', () => {
    const config = RubyAdapterPolicy.getAdapterSpawnConfig!({
      ...basePayload,
      launchConfig: { request: 'launch' },
      adapterCommand: { command: '/usr/bin/rdbg', args: ['--open'] }
    });

    expect(config.mode).toBe('spawn');
    const pattern = (config as { forwardStdio?: { excludeStderrLinePattern?: RegExp } })
      .forwardStdio?.excludeStderrLinePattern;
    expect(pattern).toBeInstanceOf(RegExp);
    // rdbg's own banners are excluded...
    expect(pattern!.test('DEBUGGER: Debugger can attach via TCP/IP (127.0.0.1:4711)')).toBe(true);
    expect(pattern!.test('DEBUGGER: wait for debugger connection...')).toBe(true);
    // ...but program output is not, even when it mentions the prefix mid-line
    expect(pattern!.test('6: Fizz')).toBe(false);
    expect(pattern!.test('log: DEBUGGER: mentioned mid-line')).toBe(false);
  });

  it('routes the adapter command cwd into the spawn config (issue #320)', () => {
    const config = RubyAdapterPolicy.getAdapterSpawnConfig!({
      ...basePayload,
      launchConfig: { request: 'launch' },
      adapterCommand: {
        command: '/usr/bin/rdbg',
        args: ['--open'],
        cwd: '/workspace/subdir'
      }
    });

    expect(config.mode).toBe('spawn');
    expect((config as { cwd?: string }).cwd).toBe('/workspace/subdir');
  });

  it('does not enable stdio forwarding for attach (no adapter process exists)', () => {
    const config = RubyAdapterPolicy.getAdapterSpawnConfig!({
      ...basePayload,
      launchConfig: { request: 'attach', port: 9229 }
    });

    expect(config.mode).toBe('connect');
    expect('forwardStdio' in config).toBe(false);
  });

  it('throws for launch without an adapter command (no silent fallback)', () => {
    expect(() =>
      RubyAdapterPolicy.getAdapterSpawnConfig!({
        ...basePayload,
        launchConfig: { request: 'launch' }
      })
    ).toThrow(/adapter command/i);
  });
});

describe('RubyAdapterPolicy hooks', () => {
  it('matches rdbg adapter commands', () => {
    expect(RubyAdapterPolicy.matchesAdapter!({ command: '/usr/bin/rdbg', args: [] })).toBe(true);
    expect(RubyAdapterPolicy.matchesAdapter!({
      command: 'C:\\Ruby34-x64\\bin\\ruby.exe',
      args: ['C:\\Ruby34-x64\\bin\\rdbg', '--open']
    })).toBe(true);
    expect(RubyAdapterPolicy.matchesAdapter!({ command: 'python', args: ['-m', 'debugpy.adapter'] })).toBe(false);
  });

  it('uses the repl evaluate context (rdbg rejects "variables")', () => {
    expect(RubyAdapterPolicy.getEvaluateContext?.()).toBe('repl');
  });

  it('requests an explicit pause after attach', () => {
    expect(RubyAdapterPolicy.getAttachBehavior?.()).toEqual({ pauseAfterAttach: true });
  });

  it('extracts locals from the rdbg "Local variables" scope', () => {
    const frames = [{ id: 1, name: 'block in main', file: 'app.rb', line: 10 }];
    const scopes: Record<number, DebugProtocol.Scope[]> = {
      1: [
        { name: 'Local variables', presentationHint: 'locals', variablesReference: 7, expensive: false },
        { name: 'Global variables', presentationHint: 'globals', variablesReference: 8, expensive: false }
      ]
    };
    const variables = {
      7: [rubyVar('counter', '3', 'Integer')],
      8: [rubyVar('$stdout', 'IO', 'IO')]
    };

    const locals = RubyAdapterPolicy.extractLocalVariables!(frames, scopes, variables);
    expect(locals.variables).toEqual([rubyVar('counter', '3', 'Integer')]);
    // Only the local scope is reported — the Global scope on the same
    // frame contributed nothing and must not be attributed.
    expect(locals.scopeRefs).toEqual([7]);
  });

  it('filters rdbg pseudo-variables unless includeSpecial is requested (issue #549)', () => {
    const frames = [{ id: 1, name: '[C] Kernel#sleep', file: 'app.rb', line: 10 }];
    const scopes: Record<number, DebugProtocol.Scope[]> = {
      1: [
        { name: 'Local variables', presentationHint: 'locals', variablesReference: 7, expensive: false }
      ]
    };
    const variables = {
      7: [
        rubyVar('%self', 'main', 'Object'),
        rubyVar('counter', '3', 'Integer')
      ]
    };

    expect(RubyAdapterPolicy.extractLocalVariables!(frames, scopes, variables).variables)
      .toEqual([rubyVar('counter', '3', 'Integer')]);
    expect(RubyAdapterPolicy.extractLocalVariables!(frames, scopes, variables, true).variables)
      .toEqual(variables[7]);
  });

  it('keeps rdbg %return and %raised visible while hiding %self (issue #549 review)', () => {
    const frames = [{ id: 1, name: 'Object#compute', file: 'app.rb', line: 12 }];
    const scopes: Record<number, DebugProtocol.Scope[]> = {
      1: [
        { name: 'Local variables', presentationHint: 'locals', variablesReference: 9, expensive: false }
      ]
    };
    const variables = {
      9: [
        rubyVar('%self', 'main', 'Object'),
        rubyVar('%return', '42', 'Integer'),
        rubyVar('%raised', '#<RuntimeError: boom>', 'RuntimeError')
      ]
    };

    // The value the user stepped out (or was thrown) to see must not be
    // filtered away — and a %return-only frame must not count as empty.
    expect(RubyAdapterPolicy.extractLocalVariables!(frames, scopes, variables).variables)
      .toEqual([variables[9][1], variables[9][2]]);
  });

  it('filters Ruby-internal and gem frames', () => {
    const frames = [
      { id: 1, name: 'block in main', file: '/workspace/app.rb', line: 5 },
      { id: 2, name: 'Kernel#sleep', file: '<internal:kernel>', line: 1 },
      { id: 3, name: 'Rack::Server#start', file: '/usr/lib/gems/rack/server.rb', line: 99 }
    ];

    const visible = RubyAdapterPolicy.filterStackFrames!(frames, false);
    expect(visible.map(f => f.id)).toEqual([1]);
    expect(RubyAdapterPolicy.filterStackFrames!(frames, true)).toHaveLength(3);
  });
});

describe('RubyAdapterPolicy behavior surface', () => {
  it('exposes static debugger configuration', () => {
    expect(RubyAdapterPolicy.getDapAdapterConfiguration?.()).toEqual({ type: 'rdbg' });
    expect(RubyAdapterPolicy.getDebuggerConfiguration?.()).toMatchObject({
      requiresStrictHandshake: false,
      supportsVariableType: true
    });
    expect(RubyAdapterPolicy.getInitializationBehavior?.()).toEqual({
      sendLaunchBeforeConfig: true,
      // only rdbg's attach handler honours nonstop (issue #798): a per-launch choice
      launchRequestCommand: expect.any(Function),
      // rdbg can emit 'initialized' yet never send the initialize response;
      // the proxy must not park on the response forever (issue #492)
      initializeResponseOptional: true,
      exceptionFilters: {
        uncaught: [],
        all: ['any']
      }
    });
    expect(RubyAdapterPolicy.requiresCommandQueueing()).toBe(false);
    // The verdict is constant — rdbg never queues, so the policy's
    // implementation takes no command or state at all.
    expect(RubyAdapterPolicy.shouldQueueCommand()).toMatchObject({
      shouldQueue: false,
      shouldDefer: false
    });
    expect(RubyAdapterPolicy.isChildReadyEvent({ event: 'initialized' } as never)).toBe(true);
    expect(RubyAdapterPolicy.isChildReadyEvent({ event: 'stopped' } as never)).toBe(false);
    expect(() => RubyAdapterPolicy.buildChildStartArgs()).toThrow(/child sessions/);
  });

  it('resolves the ruby executable from explicit path or env', () => {
    expect(RubyAdapterPolicy.resolveExecutablePath?.('/custom/ruby')).toBe('/custom/ruby');
    vi.stubEnv('RUBY_PATH', '/env/ruby');
    expect(RubyAdapterPolicy.resolveExecutablePath?.()).toBe('/env/ruby');
  });

  it('tracks adapter-specific state through commands and events', () => {
    const state = RubyAdapterPolicy.createInitialState();
    expect(RubyAdapterPolicy.isInitialized(state)).toBe(false);
    expect(RubyAdapterPolicy.isConnected(state)).toBe(false);

    RubyAdapterPolicy.updateStateOnEvent('initialized', undefined, state);
    expect(RubyAdapterPolicy.isInitialized(state)).toBe(true);
    expect(RubyAdapterPolicy.isConnected(state)).toBe(true);

    RubyAdapterPolicy.updateStateOnCommand('configurationDone', undefined, state);
    expect(state.configurationDone).toBe(true);
  });

  // Issue #798: rdbg's DAP `launch` handler goes nonstop unconditionally
  // (server_dap.rb: `when 'launch' … @nonstop = true`) and only `attach`
  // reads `nonstop`, so a launch can never stop at entry as a `launch`
  // request. The policy therefore sends the launch as `attach`; with
  // stopOnEntry rdbg answers configurationDone with `stopped reason: 'pause'`
  // at the script's first line, and without it rdbg continues by itself.
  it('sends a launch that asks for an entry stop as a DAP attach request, and any other as launch (issue #798)', () => {
    const choose = RubyAdapterPolicy.getInitializationBehavior().launchRequestCommand as (launch: { stopOnEntry: boolean }) => string;
    expect(choose({ stopOnEntry: true })).toBe('attach');
    // Byte for byte what shipped before, and safe on debug gems older than
    // 1.7.0 whose attach handler ignores nonstop and would hold the pause.
    expect(choose({ stopOnEntry: false })).toBe('launch');
  });

  it('reports rdbg\'s load-time pause as the entry stop only for a launch that asked for one (issue #798)', () => {
    const body = { reason: 'pause', threadId: 1, allThreadsStopped: true } as DebugProtocol.StoppedEvent['body'];
    const counts = { lineBreakpointCount: 0, functionBreakpointCount: 0 };
    const entry = { pausePending: false, sessionMode: 'launch' as const, firstStop: true, stopOnEntry: true, ...counts };
    // The stop-at-load pause of a stopOnEntry launch: nothing asked for it, first stop, a launch.
    expect(RubyAdapterPolicy.normalizeStopReason?.('pause', body, entry)).toBe('entry');
    // The user's own pause_execution, or the post-attach pause, stays a pause.
    expect(RubyAdapterPolicy.normalizeStopReason?.('pause', body, { ...entry, pausePending: true, pauseSource: 'user' })).toBeUndefined();
    expect(RubyAdapterPolicy.normalizeStopReason?.('pause', body, { ...entry, pausePending: true, pauseSource: 'attach' })).toBeUndefined();
    // A real attach's load-time pause is not an entry stop.
    expect(RubyAdapterPolicy.normalizeStopReason?.('pause', body, { ...entry, sessionMode: 'attach' })).toBeUndefined();
    // A later pause (a signal delivered to the target) is not the entry stop —
    // relabelling it would hand it to the stopOnEntry:false auto-continue.
    expect(RubyAdapterPolicy.normalizeStopReason?.('pause', body, { ...entry, firstStop: false })).toBeUndefined();
    expect(RubyAdapterPolicy.normalizeStopReason?.('pause', body, { ...entry, stopOnEntry: false })).toBeUndefined();
    // A context that says nothing about the mode maps nothing.
    expect(RubyAdapterPolicy.normalizeStopReason?.('pause', body, { pausePending: false, ...counts })).toBeUndefined();
    // Other reasons are untouched.
    expect(RubyAdapterPolicy.normalizeStopReason?.('breakpoint', { ...body, reason: 'breakpoint' }, entry)).toBeUndefined();
    expect(RubyAdapterPolicy.normalizeStopReason?.('step', { ...body, reason: 'step' }, entry)).toBeUndefined();
  });

  it('answers runInTerminal reverse requests and ignores others', async () => {
    const behavior = RubyAdapterPolicy.getDapClientBehavior();
    const sendResponse = (await import('vitest')).vi.fn();
    const handled = await behavior.handleReverseRequest!(
      { command: 'runInTerminal', seq: 1, type: 'request' } as never,
      { sendResponse } as never
    );
    expect(handled).toEqual({ handled: true });
    expect(sendResponse).toHaveBeenCalled();

    const unhandled = await behavior.handleReverseRequest!(
      { command: 'startDebugging', seq: 2, type: 'request' } as never,
      { sendResponse } as never
    );
    expect(unhandled).toEqual({ handled: false });
  });

  it('validates executables by spawning --version', async () => {
    await expect(RubyAdapterPolicy.validateExecutable!(process.execPath)).resolves.toBe(true);
    await expect(RubyAdapterPolicy.validateExecutable!('/definitely/not/ruby')).resolves.toBe(false);
  });

  it('classifies internal frames', () => {
    expect(RubyAdapterPolicy.isInternalFrame!({ id: 1, name: 'x', file: '<internal:kernel>', line: 1 })).toBe(true);
    expect(RubyAdapterPolicy.isInternalFrame!({ id: 2, name: 'y', file: '/usr/lib/gems/rack/server.rb', line: 1 })).toBe(true);
    expect(RubyAdapterPolicy.isInternalFrame!({ id: 3, name: 'z', file: '/workspace/app.rb', line: 1 })).toBe(false);
  });

  it('returns empty locals when frames or scopes are missing', () => {
    expect(RubyAdapterPolicy.extractLocalVariables!([], {}, {})).toEqual({ variables: [], scopeRefs: [] });
    const frames = [{ id: 1, name: 'f', file: 'a.rb', line: 1 }];
    expect(RubyAdapterPolicy.extractLocalVariables!(frames, { 1: [] }, {})).toEqual({ variables: [], scopeRefs: [] });
    expect(RubyAdapterPolicy.extractLocalVariables!(
      frames,
      { 1: [{ name: 'Global variables', variablesReference: 9, expensive: false }] },
      {}
    )).toEqual({ variables: [], scopeRefs: [] });
  });
});

describe('getPolicyForLanguage', () => {
  it('maps ruby to RubyAdapterPolicy', () => {
    expect(getPolicyForLanguage(DebugLanguage.RUBY)).toBe(RubyAdapterPolicy);
    expect(getPolicyForLanguage('ruby')).toBe(RubyAdapterPolicy);
  });

  it('returns the default policy for unknown languages', () => {
    expect(getPolicyForLanguage('fortran').name).toBe('default');
  });
});

describe('buildRdbgInvocation', () => {
  let tmpDir: string | null = null;

  afterEach(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = null;
    }
  });

  it('passes through unchanged on non-Windows platforms', () => {
    expect(buildRdbgInvocation('/usr/bin/rdbg', ['--open'], undefined, 'linux')).toEqual({
      command: '/usr/bin/rdbg',
      args: ['--open']
    });
  });

  it('runs the sibling rdbg script via ruby for a .bat shim (RubyInstaller layout)', () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdbg-test-'));
    const batPath = path.join(tmpDir, 'rdbg.bat');
    const scriptPath = path.join(tmpDir, 'rdbg');
    fs.writeFileSync(batPath, '@echo off');
    fs.writeFileSync(scriptPath, '#!/usr/bin/env ruby');

    expect(buildRdbgInvocation(batPath, ['--open'], 'C:\\Ruby34-x64\\bin\\ruby.exe', 'win32')).toEqual({
      command: 'C:\\Ruby34-x64\\bin\\ruby.exe',
      args: [scriptPath, '--open']
    });
  });

  it('throws with RDBG_PATH guidance when no sibling script exists', () => {
    expect(() => buildRdbgInvocation('rdbg.bat', ['--open', '--port', '1'], undefined, 'win32'))
      .toThrow(/Set RDBG_PATH to the rdbg Ruby script/);
  });
});

describe('RubyAdapterPolicy logpoint verdict (issue #469)', () => {
  it('declares logpoints.supported false so logMessage is rejected up front', () => {
    // rdbg does not advertise supportsLogPoints and silently downgrades a
    // logpoint into a pausing breakpoint. An undefined verdict here defers
    // to a launch-time validation whose answer the caller never used to
    // receive — the policy must say false so set_breakpoint fails fast.
    expect(RubyAdapterPolicy.logpoints.supported).toBe(false);
  });
});

describe('RubyAdapterPolicy.describeUnboundBreakpoint (issues #357, #1320)', () => {
  const EXPECTED_HINT =
    "Hint: attach sessions send breakpoint paths to the remote debugger verbatim; the path must be valid on the debug target's filesystem. Use target-side paths, or pass localfsMap in the attach config to map local paths to remote ones.";

  it('returns the verbatim localfsMap hint on attach when a breakpoint sync fails with "is not available"', () => {
    expect(
      RubyAdapterPolicy.describeUnboundBreakpoint({
        outcome: 'syncFailed',
        message: '/host/path/app.rb is not available',
        attachMode: true
      })
    ).toBe(EXPECTED_HINT);
  });

  it('returns undefined on an unverified reply, on launch, or for unrelated messages', () => {
    expect(
      RubyAdapterPolicy.describeUnboundBreakpoint({
        outcome: 'unverified',
        message: '/host/path/app.rb is not available',
        attachMode: true
      })
    ).toBeUndefined();
    expect(
      RubyAdapterPolicy.describeUnboundBreakpoint({
        outcome: 'syncFailed',
        message: '/host/path/app.rb is not available',
        attachMode: false
      })
    ).toBeUndefined();
    expect(
      RubyAdapterPolicy.describeUnboundBreakpoint({
        outcome: 'syncFailed',
        message: 'Breakpoint in file that does not exist.',
        attachMode: true
      })
    ).toBeUndefined();
    expect(
      RubyAdapterPolicy.describeUnboundBreakpoint({
        outcome: 'syncFailed',
        message: 'Connection lost',
        attachMode: true
      })
    ).toBeUndefined();
  });
});
