import { expect, it } from 'vitest';
import { startStdioClient } from '../../../test-utils/helpers/mcp-stdio-client.js';
import { skipIfSpawnBlocked } from '../../../test-utils/helpers/adapter-spawn.js';
import { canAttachGo, withGoAttachTarget } from '../../../test-utils/helpers/go-attach-target.js';

it.skipIf(!canAttachGo)('Go PID attach stops at entry and releases after a step @requires-go', async ctx => {
  await withGoAttachTarget(async ({ processId, file, line, nextTick }) => {
    const server = await startStdioClient({ name: 'go-attach', callTimeoutMs: 30_000 });
    try {
      await server.createSession('go', 'pid');
      const attached = await server.call('attach_to_process', { processId });
      if (!attached.success) skipIfSpawnBlocked(ctx, attached, 'Go');
      expect(attached).toMatchObject({ success: true, state: 'paused', location: { file } });
      expect(attached.warning).toContain('get_output');
      expect(await server.call('set_breakpoint', { file, line })).toMatchObject({ success: true });
      expect(await server.call('continue_execution')).toMatchObject({ success: true });
      expect(await server.call('wait_for_stop', { timeout: 5000 })).toMatchObject({ state: 'paused', location: { file, line } });
      expect(await server.call('step_over')).toMatchObject({ success: true, state: 'paused' });
      expect(await server.call('detach_from_process')).toMatchObject({ success: true, released: true });
      await nextTick();
    } finally {
      await server.close();
    }
  });
}, 120_000);
