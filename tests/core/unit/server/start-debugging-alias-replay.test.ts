/**
 * Full-stack intake + restart replay + dry-run verification for top-level
 * dapLaunchArgs aliases on start_debugging (issue #1524).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockAdapterPolicy, type AdapterPolicy } from '@debugmcp/shared';
import { program, requireScheduleBuild, StopSchedule } from '../../../test-utils/helpers/stop-schedule.js';
import { overridePolicy } from '../session/session-manager-test-utils.js';

vi.mock('../../../../src/utils/logger.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/utils/logger.js')>(),
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
}));

beforeAll(() => requireScheduleBuild('scripted'));

describe('start_debugging top-level dapLaunchArgs aliases end-to-end (#1524)', () => {
  let s: StopSchedule;

  beforeEach(() => {
    s = new StopSchedule();
  });

  afterEach(async () => {
    await s.close();
  });

  function setPolicy(overrides: Partial<AdapterPolicy>): void {
    s.policy = { ...MockAdapterPolicy, ...overrides };
    overridePolicy(s.manager, overrides);
    vi.spyOn(s.manager as unknown as { selectPolicy(): AdapterPolicy }, 'selectPolicy').mockReturnValue(s.policy);
  }

  it('forwards top-level stopOnEntry and justMyCode on launch and replays them on restart_debugging', async () => {
    await s.open();

    const startReply = JSON.parse(await s.call('start_debugging', {
      scriptPath: program,
      stopOnEntry: true,
      justMyCode: false
    }));

    expect(startReply.success).toBe(true);
    expect(startReply.state).toBe('paused');
    expect(startReply.warning).toBe(
      'Read top-level stopOnEntry as dapLaunchArgs.stopOnEntry=true. Pass it inside dapLaunchArgs.; ' +
      'Read top-level justMyCode as dapLaunchArgs.justMyCode=false. Pass it inside dapLaunchArgs.'
    );

    const launchesAfterStart = s.dap.requests.filter((r) => r.command === 'launch');
    expect(launchesAfterStart).toHaveLength(1);
    expect(launchesAfterStart[0].arguments).toMatchObject({
      stopOnEntry: true,
      justMyCode: false
    });

    const restartReply = JSON.parse(await s.call('restart_debugging'));

    expect(restartReply.success).toBe(true);
    expect(restartReply.state).toBe('paused');
    // Intake normalized once at start_debugging, so restart replays cleanly with no alias warning.
    expect(restartReply.warning).toBeUndefined();

    const launchesAfterRestart = s.dap.requests.filter((r) => r.command === 'launch');
    expect(launchesAfterRestart).toHaveLength(2);
    expect(launchesAfterRestart[1].arguments).toMatchObject({
      stopOnEntry: true,
      justMyCode: false
    });
  });

  it('replays top-level noDebug on restart_debugging under an honoring policy with breakpoints gated off', async () => {
    await s.open();
    setPolicy({ honoursNoDebug: true });
    s.dap.initial = '';

    await s.call('set_breakpoint', { file: program, line: 10 });

    const startReply = JSON.parse(await s.call('start_debugging', {
      scriptPath: program,
      noDebug: true
    }));

    expect(startReply.success).toBe(true);
    expect(startReply.state).toBe('running');
    expect(startReply.warning).toContain(
      'Read top-level noDebug as dapLaunchArgs.noDebug=true. Pass it inside dapLaunchArgs.'
    );
    expect(startReply.warning).toMatch(/noDebug/i);
    expect(startReply.message).toMatch(/debugger is off/i);

    const launchesAfterStart = s.dap.requests.filter((r) => r.command === 'launch');
    expect(launchesAfterStart).toHaveLength(1);
    expect(launchesAfterStart[0].arguments).toMatchObject({ noDebug: true, stopOnEntry: false });

    const restartReply = JSON.parse(await s.call('restart_debugging'));

    expect(restartReply.success).toBe(true);
    expect(restartReply.state).toBe('running');
    expect(restartReply.message).toMatch(/debugger is off/i);
    expect(restartReply.warning).not.toContain('Read top-level noDebug');

    const launchesAfterRestart = s.dap.requests.filter((r) => r.command === 'launch');
    expect(launchesAfterRestart).toHaveLength(2);
    expect(launchesAfterRestart[1].arguments).toMatchObject({ noDebug: true, stopOnEntry: false });
  });

  it('keeps the alias warning truthful when adapterLaunchConfig overrides noDebug back to false', async () => {
    await s.open();
    setPolicy({ honoursNoDebug: true });

    const startReply = JSON.parse(await s.call('start_debugging', {
      scriptPath: program,
      noDebug: true,
      adapterLaunchConfig: { noDebug: false }
    }));

    expect(startReply.success).toBe(true);
    expect(startReply.state).toBe('paused');
    expect(startReply.warning).toBe(
      'Read top-level noDebug as dapLaunchArgs.noDebug=true. Pass it inside dapLaunchArgs.'
    );
    expect(startReply.warning).not.toContain('honored');

    const launches = s.dap.requests.filter((r) => r.command === 'launch');
    expect(launches).toHaveLength(1);
    expect(launches[0].arguments).toMatchObject({ noDebug: false });
  });

  it('carries the alias warning on a dryRunSpawn answer without launching', async () => {
    await s.open();

    const dryRunReply = JSON.parse(await s.call('start_debugging', {
      scriptPath: program,
      dryRunSpawn: true,
      stopOnEntry: true
    }));

    expect(dryRunReply.success).toBe(true);
    expect(dryRunReply.data?.dryRun).toBe(true);
    expect(dryRunReply.warning).toContain(
      'Read top-level stopOnEntry as dapLaunchArgs.stopOnEntry=true. Pass it inside dapLaunchArgs.'
    );
    expect(s.dap.requests.filter((r) => r.command === 'launch')).toHaveLength(0);
  });
});
