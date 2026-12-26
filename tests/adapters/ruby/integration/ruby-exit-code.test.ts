import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startStdioClient, type StdioClientHandle } from '../../../test-utils/helpers/mcp-stdio-client.js';
import { findRubyExecutable, findRdbgExecutable } from '@debugmcp/adapter-ruby';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const scriptPath = path.join(root, 'tests/fixtures/debug-scripts/ruby-clean-exit.rb');

interface Result { success: boolean; state?: string }
interface Listed { id: string; state: string; exitCode?: number }

const hasRuby = await (async () => {
  try {
    await findRubyExecutable();
    await findRdbgExecutable();
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!hasRuby)('Ruby exit status through rdbg', () => {
  let server: StdioClientHandle;

  const call = <T extends Result = Result>(name: string, args: Record<string, unknown> = {}): Promise<T> => server.call<T>(name, args);

  async function listedSession(): Promise<Listed | undefined> {
    const listed = await call<Result & { sessions: Listed[] }>('list_debug_sessions');
    return listed.sessions.find(session => session.id === server.sessionId);
  }

  beforeEach(async () => {
    server = await startStdioClient({ name: 'ruby-exit-code-integration', callTimeoutMs: 60_000, closeTimeoutMs: 10_000 });
    await server.createSession('ruby', 'exit-code');
  });

  afterEach(async () => {
    await server?.close();
  }, 20_000);

  it('reports the clean program exit through the real adapter', async () => {
    const launch = await call('start_debugging', { scriptPath, dapLaunchArgs: { stopOnEntry: false } });
    expect(launch.success, JSON.stringify(launch)).toBe(true);
    if (launch.state !== 'stopped') await call('wait_for_stop', { timeout: 20_000 });
    expect(await listedSession()).toMatchObject({ state: 'stopped', exitCode: 0 });
  }, 60_000);
});
