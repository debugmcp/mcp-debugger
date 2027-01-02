import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { GoDebugAdapter } from '../../src/index.js';
import type { AdapterDependencies, GenericLaunchConfig } from '@debugmcp/shared';

const deps = {
  logger: {
    info: () => {},
    error: () => {},
    debug: () => {},
    warn: () => {}
  }
} as unknown as AdapterDependencies;

describe('GoDebugAdapter launch and attach configuration', () => {
  let adapter: GoDebugAdapter;

  beforeEach(() => {
    adapter = new GoDebugAdapter(deps);
  });

  it('supports PID attach and detach and drains one output notice', () => {
    expect(adapter.supportsAttach()).toBe(true);
    expect(adapter.supportsDetach()).toBe(true);
    expect(adapter.transformAttachConfig({ request: 'attach', processId: '123' })).toEqual({
      request: 'attach', type: 'go', mode: 'local', processId: 123, stopOnEntry: true,
      stackTraceDepth: 50, showGlobalVariables: false, hideSystemGoroutines: true
    });
    expect(adapter.consumeLaunchConfigDiagnostics()).toEqual([
      { key: 'output', scope: 'launch', message: expect.stringMatching(/stdout and stderr.*get_output/) }
    ]);
    expect(adapter.consumeLaunchConfigDiagnostics()).toEqual([]);
  });

  it.each([undefined, 0, -1, 1.5, 'abc'])('refuses invalid PID %s', processId => {
    expect(() => adapter.transformAttachConfig({ request: 'attach', processId })).toThrow(/processId/);
  });

  // A pid_t is 32 bits: a larger number reaches ptrace truncated to another
  // process. Only a safe-integer number or a string of decimal digits names a
  // PID; Number() would read true as 1, '0x10' as 16, '1e2' as 100.
  it.each([
    true, false, null, 2147483648, 4294967296, 4294967296 + 1234, Number.MAX_SAFE_INTEGER, 1e20,
    Number.NaN, Number.POSITIVE_INFINITY, '0x10', '1e2', '123.0', '+123', '-5', '', '2147483648',
    [123], { pid: 123 }
  ])('refuses processId %j by name, with the range', processId => {
    expect(() => adapter.transformAttachConfig({ request: 'attach', processId } as never))
      .toThrow(/processId.*1 to 2147483647/);
  });

  it('normalizes padded decimal digits without accepting exponents (#1656)', () => {
    expect(adapter.transformAttachConfig({ request: 'attach', processId: ' 042 ' }).processId).toBe(42);
    expect(() => adapter.transformAttachConfig({ request: 'attach', processId: '1e3' })).toThrow(/processId/);
  });

  it.each([
    [1, 1], ['1', 1], [2147483647, 2147483647], ['2147483647', 2147483647], ['0042', 42]
  ] as const)('accepts processId %j as %d', (processId, expected) => {
    expect(adapter.transformAttachConfig({ request: 'attach', processId }).processId).toBe(expected);
  });

  it('takes only a boolean stopOnEntry; anything else is the default (true), and says so', () => {
    expect(adapter.transformAttachConfig({ request: 'attach', processId: 7, stopOnEntry: false }).stopOnEntry).toBe(false);
    adapter.consumeLaunchConfigDiagnostics();
    const result = adapter.transformAttachConfig({ request: 'attach', processId: 7, stopOnEntry: 'false' } as never);
    expect(result.stopOnEntry).toBe(true);
    expect(adapter.consumeLaunchConfigDiagnostics()).toEqual(expect.arrayContaining([
      { key: 'stopOnEntry', scope: 'launch', message: expect.stringMatching(/boolean.*default/) }
    ]));
  });

  it('recognizes stopOnEntry and processId as attach keys', () => {
    expect(adapter.supportedAttachKeys).toEqual(expect.arrayContaining(['stopOnEntry', 'processId']));
  });

  it('copies only own keys, never one inherited through the prototype', () => {
    const config = Object.create({ backend: 'rr' }) as Record<string, unknown>;
    Object.assign(config, { request: 'attach', processId: 7 });
    expect(adapter.transformAttachConfig(config as never)).not.toHaveProperty('backend');
  });

  it('forwards only supported Delve attach options', () => {
    const options = {
      backend: 'native', stackTraceDepth: 12, showGlobalVariables: true, hideSystemGoroutines: false,
      goroutineFilters: ['user'], substitutePath: [{ from: '/src', to: '/app' }]
    };
    const result = adapter.transformAttachConfig({
      request: 'attach', processId: 12, stopOnEntry: false, mode: 'remote', outputMode: 'remote',
      buildFlags: '-v', program: 'other', ...options
    });
    expect(result).toEqual({ request: 'attach', type: 'go', mode: 'local', processId: 12, stopOnEntry: false, ...options });
    expect(adapter.supportedAttachKeys).toEqual(expect.arrayContaining(Object.keys(options)));
  });

  it('infers mode "debug" for a .go source file', async () => {
    const cfg = await adapter.transformLaunchConfig({
      program: '/proj/main.go'
    } as unknown as GenericLaunchConfig);

    expect(cfg.mode).toBe('debug');
    expect(cfg.type).toBe('go');
    expect(cfg.request).toBe('launch');
  });

  it('infers mode "exec" for a Windows .exe binary', async () => {
    const cfg = await adapter.transformLaunchConfig({
      program: 'C:\\proj\\hello.exe'
    } as unknown as GenericLaunchConfig);

    expect(cfg.mode).toBe('exec');
  });

  it('infers mode "exec" for a bare Linux binary path with no extension', async () => {
    const cfg = await adapter.transformLaunchConfig({
      program: '/tmp/myapp'
    } as unknown as GenericLaunchConfig);

    expect(cfg.mode).toBe('exec');
  });

  it('treats uppercase .GO extension as source (case-insensitive)', async () => {
    const cfg = await adapter.transformLaunchConfig({
      program: 'C:\\proj\\HELLO.GO'
    } as unknown as GenericLaunchConfig);

    expect(cfg.mode).toBe('debug');
  });

  // Issue #1036: a package directory is a `dlv debug` target — `exec` can never
  // run a directory, and the "not an executable file" it answered said nothing
  // about why. Only a directory that exists is inferred; a bare path that cannot
  // be read stays a binary.
  describe('a package directory as the program', () => {
    const packageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'go-pkg-'));
    afterAll(() => fs.rmSync(packageDir, { recursive: true, force: true }));

    it('infers mode "debug" for a directory that exists', async () => {
      const cfg = await adapter.transformLaunchConfig({ program: packageDir } as unknown as GenericLaunchConfig);
      expect(cfg.mode).toBe('debug');
    });

    it('still lets an explicit mode win over the directory inference', async () => {
      const cfg = await adapter.transformLaunchConfig({ program: packageDir, mode: 'test' } as unknown as GenericLaunchConfig);
      expect(cfg.mode).toBe('test');
    });
  });

  it('preserves explicit mode "test" against a _test.go program', async () => {
    const cfg = await adapter.transformLaunchConfig({
      program: '/proj/foo_test.go',
      mode: 'test'
    } as unknown as GenericLaunchConfig);

    expect(cfg.mode).toBe('test');
  });

  it('preserves explicit mode "exec" even when program is .go (user override wins)', async () => {
    const cfg = await adapter.transformLaunchConfig({
      program: '/proj/main.go',
      mode: 'exec'
    } as unknown as GenericLaunchConfig);

    expect(cfg.mode).toBe('exec');
  });

  it('preserves explicit mode "replay" with no program', async () => {
    const cfg = await adapter.transformLaunchConfig({
      mode: 'replay'
    } as unknown as GenericLaunchConfig);

    expect(cfg.mode).toBe('replay');
  });

  it('falls through to "exec" when program is undefined and no explicit mode is set', async () => {
    const cfg = await adapter.transformLaunchConfig(
      {} as unknown as GenericLaunchConfig
    );

    expect(cfg.mode).toBe('exec');
  });

  it('preserves the existing transform behavior alongside mode inference', async () => {
    const cfg = await adapter.transformLaunchConfig({
      program: '/proj/main.go',
      cwd: '/proj',
      args: ['--verbose'],
      env: { FOO: 'bar' },
      stopOnEntry: true
    } as unknown as GenericLaunchConfig);

    expect(cfg.mode).toBe('debug');
    expect(cfg.dlvCwd).toBe('/proj');
    expect(cfg.args).toEqual(['--verbose']);
    expect(cfg.env).toEqual({ FOO: 'bar' });
    expect(cfg.stopOnEntry).toBe(true);
    expect(cfg.stackTraceDepth).toBe(50);
    expect(cfg.showGlobalVariables).toBe(false);
    expect(cfg.hideSystemGoroutines).toBe(true);
  });

  it('defaults stopOnEntry to false when not provided', async () => {
    const cfg = await adapter.transformLaunchConfig({
      program: '/proj/main.go'
    } as unknown as GenericLaunchConfig);

    expect(cfg.stopOnEntry).toBe(false);
  });

  it('defaults outputMode to "remote" so target stdio arrives as DAP output events (issue #225)', async () => {
    const cfg = await adapter.transformLaunchConfig({
      program: '/proj/main.go'
    } as unknown as GenericLaunchConfig);

    expect(cfg.outputMode).toBe('remote');
  });

  it('preserves a user-supplied outputMode override', async () => {
    const cfg = await adapter.transformLaunchConfig({
      program: '/proj/main.go',
      outputMode: 'local'
    } as unknown as GenericLaunchConfig);

    expect(cfg.outputMode).toBe('local');
  });
});
