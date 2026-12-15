/**
 * The dry run's answer: the adapter spawn command the launch would run,
 * computed in the parent process from the policy, the way the proxy worker
 * used to log it before it exited (issue #812). Pinned here because the string
 * is the one thing a dry run exists to report.
 */
import { afterEach, describe, it, expect, vi } from 'vitest';
import os from 'node:os';
import { MockAdapterPolicy, PythonAdapterPolicy, RubyAdapterPolicy, type AdapterCommand, type AdapterPolicy } from '@debugmcp/shared';
import { describeAdapterRuntime, describeSpawnCommand } from '../../../../../src/session/launch/spawn-command.js';

const base = {
  executablePath: '/usr/bin/python',
  adapterHost: '127.0.0.1',
  adapterPort: 5678,
  logDir: '/tmp/logs',
  scriptPath: '/work/app.py'
};

describe('describeSpawnCommand', () => {
  it('formats a spawn-mode answer as the command followed by its arguments', () => {
    const command = describeSpawnCommand(MockAdapterPolicy, {
      ...base,
      adapterCommand: { command: 'node', args: ['fake-adapter.js', '--port', '5678'] }
    });
    expect(command).toBe('node fake-adapter.js --port 5678');
  });

  it('formats a connect-mode answer as [connect] host:port', () => {
    const command = describeSpawnCommand(PythonAdapterPolicy, {
      ...base,
      launchConfig: { request: 'attach', connect: { host: '10.0.0.5', port: 5679 } } as never
    });
    expect(command).toBe('[connect] 10.0.0.5:5679');
  });

  it('names the policy when it cannot say what it would spawn', () => {
    // The mock policy answers nothing without an adapter command.
    expect(() => describeSpawnCommand(MockAdapterPolicy, base)).toThrow(
      /Cannot determine adapter command .*\(policy: mock\)/
    );
  });

  it('names a policy that has no spawn-config method at all', () => {
    const bare = { name: 'bare' } as unknown as AdapterPolicy;
    expect(() =>
      describeSpawnCommand(bare, { ...base, adapterCommand: { command: 'x', args: [] } })
    ).toThrow(/\(policy: bare\)/);
  });
});

/** Where a launch's logpoint checker runs: where its adapter runs (issue #1334). */
describe('describeAdapterRuntime', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("runs where the adapter runs: a policy's own working directory wins over the container's workspace root", () => {
    vi.stubEnv('MCP_WORKSPACE_ROOT', os.tmpdir());
    // Ruby's adapter runs in the launch's cwd, which the debuggee inherits (issue #320): the adapter's
    // buildAdapterCommand gives it, and the proxy configuration carries that object as it is.
    const rdbg: AdapterCommand = { command: '/usr/bin/ruby', args: ['rdbg', '-c', '--', 'app.rb'], cwd: '/work/project' };
    expect(describeAdapterRuntime(RubyAdapterPolicy, { ...base, adapterCommand: rdbg })).toEqual({ command: '/usr/bin/ruby', cwd: '/work/project' });
    // A policy that names none: the workspace root, as the worker gives the adapter.
    expect(describeAdapterRuntime(PythonAdapterPolicy, base)).toEqual({ command: '/usr/bin/python', cwd: os.tmpdir() });
  });

  it('gives no runtime, rather than throwing, for a policy that cannot describe its adapter for this launch: the launch fails or not on its own', () => {
    // Ruby's launch needs the adapter command its adapter builds; without it the policy throws.
    expect(() => RubyAdapterPolicy.getAdapterSpawnConfig!({ ...base, executablePath: base.executablePath })).toThrow(/requires an adapter command/);
    expect(describeAdapterRuntime(RubyAdapterPolicy, base)).toBeUndefined();
  });
});
