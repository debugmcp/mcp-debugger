/**
 * Real-engine C/C++ integration test for issue #1593:
 * CodeLLDB keeps one source breakpoint per file and line, so a second
 * `set_breakpoint` on a line that already holds one is refused by name with the
 * existing breakpoint id before mutating the store or sending anything on the
 * wire (pre-launch and live alike). The first logpoint keeps printing, and
 * remove-then-set cleanly switches to the new message with no lines from the
 * removed logpoint.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hasCppToolchain } from '../../../e2e/cpp-example-utils.js';
import { skipIfSpawnBlocked } from '../../../test-utils/helpers/adapter-spawn.js';
import {
  startStdioClient,
  type StdioClientHandle,
  type ToolAnswer
} from '../../../test-utils/helpers/mcp-stdio-client.js';

const SKIP_CPP = !hasCppToolchain();

interface BpAnswer extends ToolAnswer {
  breakpointId?: string;
  existingBreakpointId?: string;
  verified?: boolean;
  line?: number;
  logMessage?: string;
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

describe.skipIf(SKIP_CPP)('C/C++ one source breakpoint per line (issue #1593) @requires-cpp', () => {
  let tmpDir: string;
  let loopCpp: string;
  let hookHeader: string;
  const TARGET_LINE = 7; // `sum += i;`
  const HOOK_LINE = 5;   // `std::cout << "HOOK " << tag << std::endl;`

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-debugger-1593-cpp-'));
    hookHeader = path.join(tmpDir, 'pause_hook.h');
    loopCpp = path.join(tmpDir, 'loop.cpp');
    fs.writeFileSync(
      hookHeader,
      [
        '#pragma once',
        '#include <iostream>',
        '',
        '__attribute__((noinline)) inline void pause_hook(int tag) {',
        '    std::cout << "HOOK " << tag << std::endl;',
        '}',
        ''
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      loopCpp,
      [
        '#include "pause_hook.h"',
        '',
        'int main() {',
        '    int sum = 0;',
        '    pause_hook(0);',
        '    for (int i = 1; i <= 4; ++i) {',
        '        sum += i;',
        '        pause_hook(i);',
        '    }',
        '    std::cout << "DONE sum=" << sum << std::endl;',
        '    return 0;',
        '}',
        ''
      ].join('\n'),
      'utf8'
    );
  });

  afterAll(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('refuses a second same-line breakpoint pre-launch and live, keeps the first printing, and swaps cleanly after remove', async (ctx) => {
    const server = await startStdioClient({ name: 'cpp-1593-one-per-line', callTimeoutMs: 60_000 });
    try {
      await server.createSession('cpp', 'cpp-1593-one-per-line');

      // Pre-launch: set LP1 on line 7
      const lp1 = await server.call<BpAnswer>('set_breakpoint', {
        file: loopCpp,
        line: TARGET_LINE,
        logMessage: 'LP1 i={i}'
      });
      expect(lp1.success).toBe(true);
      expect(lp1.breakpointId).toBeTruthy();

      // Pre-launch: second logpoint on the same line is refused with LP1's id
      const preDup = await server.call<BpAnswer>('set_breakpoint', {
        file: loopCpp,
        line: TARGET_LINE,
        logMessage: 'LP2 i={i}'
      });
      expect(preDup.success).toBe(false);
      expect(preDup.existingBreakpointId).toBe(lp1.breakpointId);
      expect(String(preDup.error)).toContain(lp1.breakpointId!);

      // Pause hook in separate header
      const hookBp = await server.call<BpAnswer>('set_breakpoint', {
        file: hookHeader,
        line: HOOK_LINE
      });
      expect(hookBp.success).toBe(true);

      const launch = await server.call<ToolAnswer>('start_debugging', { scriptPath: loopCpp });
      if (!launch.success) {
        if (skipIfSpawnBlocked(ctx, String(launch.error ?? launch.message ?? ''), 'CodeLLDB')) return;
        throw new Error(`start_debugging failed: ${JSON.stringify(launch)}`);
      }
      if (launch.state !== 'paused') {
        await server.call('wait_for_stop', { timeout: 30_000 });
      }

      // Live: second same-line set_breakpoint is also refused with LP1's id
      const liveDup = await server.call<BpAnswer>('set_breakpoint', {
        file: loopCpp,
        line: TARGET_LINE,
        logMessage: 'LP2 i={i}'
      });
      expect(liveDup.success).toBe(false);
      expect(liveDup.existingBreakpointId).toBe(lp1.breakpointId);
      expect(String(liveDup.error)).toContain(lp1.breakpointId!);

      // Pass 1 (i=1): LP1 keeps printing
      let cursor = 0;
      await continueAndWait(server);
      const out1 = await server.call<OutputAnswer>('get_output', { since: cursor });
      cursor = out1.nextSince;
      const pass1Lines = out1.entries.map((e) => e.output.trim()).filter((s) => s.startsWith('LP'));
      expect(pass1Lines).toEqual(['LP1 i=1']);

      // Remove LP1, then set LP2 on the same line
      const removed = await server.call<ToolAnswer>('remove_breakpoint', { breakpointId: lp1.breakpointId });
      expect(removed.success).toBe(true);

      const lp2 = await server.call<BpAnswer>('set_breakpoint', {
        file: loopCpp,
        line: TARGET_LINE,
        logMessage: 'LP2 i={i}'
      });
      expect(lp2.success).toBe(true);
      expect(lp2.verified).toBe(true);

      // Pass 2 (i=2) and remaining passes (i=3,4): ONLY LP2 prints, ZERO lines from removed LP1
      await continueAndWait(server);
      const out2 = await server.call<OutputAnswer>('get_output', { since: cursor });
      cursor = out2.nextSince;
      const pass2Lines = out2.entries.map((e) => e.output.trim()).filter((s) => s.startsWith('LP'));
      expect(pass2Lines).toEqual(['LP2 i=2']);

      await server.call('remove_breakpoint', { breakpointId: hookBp.breakpointId });
      await continueAndWait(server);
      const outRest = await server.call<OutputAnswer>('get_output', { since: cursor });
      const restLines = outRest.entries.map((e) => e.output.trim()).filter((s) => s.startsWith('LP'));
      expect(restLines).toEqual(['LP2 i=3', 'LP2 i=4']);
    } finally {
      await server.close();
    }
  }, 60_000);
});
