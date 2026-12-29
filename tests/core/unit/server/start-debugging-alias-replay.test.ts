/**
 * Full-stack intake + restart replay verification for top-level dapLaunchArgs
 * aliases on start_debugging (issue #1524).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { program, requireScheduleBuild, StopSchedule } from '../../../test-utils/helpers/stop-schedule.js';

vi.mock('../../../../src/utils/logger.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/utils/logger.js')>(),
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
}));

beforeAll(() => requireScheduleBuild('scripted'));

describe('start_debugging top-level dapLaunchArgs aliases replay on restart_debugging (#1524)', () => {
  let s: StopSchedule;

  beforeEach(() => {
    s = new StopSchedule();
  });

  afterEach(async () => {
    await s.close();
  });

  it('sends honored top-level stopOnEntry and justMyCode to the adapter on launch and replays them on restart_debugging', async () => {
    await s.open();

    const startReply = JSON.parse(await s.call('start_debugging', {
      scriptPath: program,
      stopOnEntry: true,
      justMyCode: false
    }));

    expect(startReply.success).toBe(true);
    expect(startReply.state).toBe('paused');
    expect(startReply.warning).toContain('stopOnEntry is a dapLaunchArgs key on start_debugging');
    expect(startReply.warning).toContain('justMyCode is a dapLaunchArgs key on start_debugging');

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
});
