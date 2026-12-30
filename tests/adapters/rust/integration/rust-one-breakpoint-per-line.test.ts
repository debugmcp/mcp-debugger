/**
 * Real-engine Rust integration test for issue #1593:
 * Confirms on CodeLLDB + Rust that:
 *  - a second same-line `set_breakpoint` is refused with `existingBreakpointId`
 *    pre-launch and live,
 *  - a logpoint on a comment line (17) and one on the next line (18) both bind
 *    to 18, keep distinct adapter IDs, both print, survive `restart_debugging`,
 *    and leave zero ghost output after `clear_breakpoints`.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { prepareRustExample } from '../../../e2e/rust-example-utils.js';
import { skipIfSpawnBlocked } from '../../../test-utils/helpers/adapter-spawn.js';
import {
  startStdioClient,
  type StdioClientHandle,
  type ToolAnswer
} from '../../../test-utils/helpers/mcp-stdio-client.js';

function hasRustToolchain(): boolean {
  try {
    return spawnSync('cargo', ['--version'], { stdio: 'ignore', timeout: 5_000, windowsHide: true }).status === 0;
  } catch {
    return false;
  }
}

const SKIP_RUST = !hasRustToolchain();

interface BpAnswer extends ToolAnswer {
  breakpointId?: string;
  existingBreakpointId?: string;
  verified?: boolean;
  line?: number;
}

interface ListBpAnswer extends ToolAnswer {
  breakpoints: Array<{
    id: string;
    file: string;
    line: number;
    verified: boolean;
    adapterId?: number;
    logMessage?: string;
  }>;
}

interface OutputAnswer extends ToolAnswer {
  entries: Array<{ seq: number; category: string; output: string }>;
  nextSince: number;
}

async function continueAndWait(client: StdioClientHandle): Promise<ToolAnswer> {
  const res = await client.call<ToolAnswer>('continue_execution');
  if (res.state === 'paused' || res.state === 'stopped') return res;
  return client.call<ToolAnswer>('wait_for_stop', { timeout: 30_000 });
}

describe.skipIf(SKIP_RUST)('Rust one source breakpoint per line (issue #1593) @requires-rust', () => {
  let sourcePath: string;
  let binaryPath: string;

  // examples/rust/hello_world/src/main.rs:
  //   line 10: println!("Hello, MCP Debugger!");
  //   line 17: // Simple calculation  (comment -> binds to 18)
  //   line 18: let result = calculate_sum(5, 10);
  const STOP_LINE = 10;
  const COMMENT_LINE = 17;
  const CODE_LINE = 18;

  beforeAll(async () => {
    const example = await prepareRustExample('hello_world');
    sourcePath = example.sourcePath;
    binaryPath = example.binaryPath;
  }, 120_000);

  it('refuses same-line duplicates and keeps comment/code lines independent across restart and clear', async (ctx) => {
    const server = await startStdioClient({ name: 'rust-1593-one-per-line', callTimeoutMs: 60_000 });
    try {
      await server.createSession('rust', 'rust-1593-one-per-line');

      await server.call<BpAnswer>('set_breakpoint', { file: sourcePath, line: STOP_LINE });
      const lpComment = await server.call<BpAnswer>('set_breakpoint', {
        file: sourcePath,
        line: COMMENT_LINE,
        logMessage: 'rust-comment'
      });
      const lpCode = await server.call<BpAnswer>('set_breakpoint', {
        file: sourcePath,
        line: CODE_LINE,
        logMessage: 'rust-code'
      });
      expect(lpComment.success).toBe(true);
      expect(lpCode.success).toBe(true);

      // Pre-launch same-line duplicate refused
      const preDup = await server.call<BpAnswer>('set_breakpoint', {
        file: sourcePath,
        line: CODE_LINE,
        logMessage: 'rust-dup'
      });
      expect(preDup.success).toBe(false);
      expect(preDup.existingBreakpointId).toBe(lpCode.breakpointId);

      // Launch and pause at line 10
      const launch = await server.call<ToolAnswer>('start_debugging', { scriptPath: binaryPath });
      if (!launch.success) {
        if (skipIfSpawnBlocked(ctx, String(launch.error ?? launch.message ?? ''), 'CodeLLDB')) return;
        throw new Error(`start_debugging failed: ${JSON.stringify(launch)}`);
      }
      if (launch.state !== 'paused') await server.call('wait_for_stop', { timeout: 30_000 });

      const list1 = await server.call<ListBpAnswer>('list_breakpoints', { file: sourcePath });
      expect(new Set(list1.breakpoints.map((b) => b.adapterId)).size).toBe(3);

      // Live duplicate on comment line (even though bound to line 18) is refused naming lpComment
      const liveDup = await server.call<BpAnswer>('set_breakpoint', {
        file: sourcePath,
        line: COMMENT_LINE,
        logMessage: 'rust-again'
      });
      expect(liveDup.success).toBe(false);
      expect(liveDup.existingBreakpointId).toBe(lpComment.breakpointId);

      // Run 1: both logpoints print
      await continueAndWait(server);
      const out1 = await server.call<OutputAnswer>('get_output', { since: 0 });
      const lines1 = out1.entries.map((e) => e.output.trim());
      expect(lines1).toContain('rust-comment');
      expect(lines1).toContain('rust-code');

      // Run 2 (restart + clear): zero ghost output
      const restart = await server.call<ToolAnswer>('restart_debugging', {});
      expect(restart.success).toBe(true);
      if (restart.state !== 'paused') await server.call('wait_for_stop', { timeout: 30_000 });

      const list2 = await server.call<ListBpAnswer>('list_breakpoints', { file: sourcePath });
      expect(new Set(list2.breakpoints.map((b) => b.adapterId)).size).toBe(3);

      await server.call('clear_breakpoints', {});
      await continueAndWait(server);
      const out2 = await server.call<OutputAnswer>('get_output', { since: 0 });
      const lines2 = out2.entries.map((e) => e.output.trim());
      expect(lines2).not.toContain('rust-comment');
      expect(lines2).not.toContain('rust-code');
    } finally {
      await server.close();
    }
  }, 60_000);
});
