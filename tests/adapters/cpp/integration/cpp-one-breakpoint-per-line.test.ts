/**
 * Real-engine C/C++ integration tests for issue #1593:
 * 1. Second same-line `set_breakpoint` is refused pre-launch and live naming
 *    `existingBreakpointId`, the first logpoint keeps printing, and
 *    remove-then-set switches cleanly with zero lines from the removed one.
 * 2. Ghost / dual-bind regression: a logpoint requested on a comment line (4)
 *    and one on the next line (5) both bind to line 5, keep distinct adapter
 *    IDs, both print, survive `restart_debugging`, refuse a second request on
 *    4, and produce zero output after `clear_breakpoints`.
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

interface ListBpAnswer extends ToolAnswer {
  breakpoints: Array<{
    id: string;
    file: string;
    line: number;
    requestedLine?: number;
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

describe.skipIf(SKIP_CPP)('C/C++ one source breakpoint per line (issue #1593) @requires-cpp', () => {
  let tmpDir: string;
  let loopCpp: string;
  let hookHeader: string;
  let ghostCpp: string;
  let caseDirLower: string;
  let caseDirUpper: string;
  let caseCppLower: string;
  let caseCppUpper: string;
  const TARGET_LINE = 7; // `sum += i;`
  const HOOK_LINE = 5;   // `std::cout << "HOOK " << tag << std::endl;`

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-debugger-1593-cpp-'));
    hookHeader = path.join(tmpDir, 'pause_hook.h');
    loopCpp = path.join(tmpDir, 'loop.cpp');
    ghostCpp = path.join(tmpDir, 'ghost.cpp');
    caseDirLower = path.join(tmpDir, 'case_sub');
    caseDirUpper = path.join(tmpDir, 'CASE_SUB');
    fs.mkdirSync(caseDirLower, { recursive: true });
    caseCppLower = path.join(caseDirLower, 'two_case.cpp');
    caseCppUpper = path.join(caseDirUpper, 'two_case.cpp');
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
    fs.writeFileSync(
      ghostCpp,
      [
        '#include <cstdio>',
        'int main() {',
        '  int x = 1;',
        '  // blank',
        '  x++;',
        '  printf("%d\\n", x);',
        '  return 0;',
        '}',
        ''
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      caseCppLower,
      [
        '#include <cstdio>',
        'int main() {',
        '  int x = 1;',
        '  // blank',
        '  x++;',
        '  printf("%d\\n", x);',
        '  return 0;',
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

      const lp1 = await server.call<BpAnswer>('set_breakpoint', {
        file: loopCpp,
        line: TARGET_LINE,
        logMessage: 'LP1 i={i}'
      });
      expect(lp1.success).toBe(true);
      expect(lp1.breakpointId).toBeTruthy();

      const preDup = await server.call<BpAnswer>('set_breakpoint', {
        file: loopCpp,
        line: TARGET_LINE,
        logMessage: 'LP2 i={i}'
      });
      expect(preDup.success).toBe(false);
      expect(preDup.existingBreakpointId).toBe(lp1.breakpointId);
      expect(preDup.error).toBe(
        `A source breakpoint already exists at ${loopCpp}:${TARGET_LINE}. Remove ${lp1.breakpointId} with remove_breakpoint before setting a replacement.`
      );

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

      const liveDup = await server.call<BpAnswer>('set_breakpoint', {
        file: loopCpp,
        line: TARGET_LINE,
        logMessage: 'LP2 i={i}'
      });
      expect(liveDup.success).toBe(false);
      expect(liveDup.existingBreakpointId).toBe(lp1.breakpointId);
      expect(String(liveDup.error)).toContain(lp1.breakpointId!);

      let cursor = 0;
      await continueAndWait(server);
      const out1 = await server.call<OutputAnswer>('get_output', { since: cursor });
      cursor = out1.nextSince;
      expect(out1.entries.map((e) => e.output.trim()).filter((s) => s.startsWith('LP'))).toEqual(['LP1 i=1']);

      const removed = await server.call<ToolAnswer>('remove_breakpoint', { breakpointId: lp1.breakpointId });
      expect(removed.success).toBe(true);

      const lp2 = await server.call<BpAnswer>('set_breakpoint', {
        file: loopCpp,
        line: TARGET_LINE,
        logMessage: 'LP2 i={i}'
      });
      expect(lp2.success).toBe(true);
      expect(lp2.verified).toBe(true);

      await continueAndWait(server);
      const out2 = await server.call<OutputAnswer>('get_output', { since: cursor });
      cursor = out2.nextSince;
      expect(out2.entries.map((e) => e.output.trim()).filter((s) => s.startsWith('LP'))).toEqual(['LP2 i=2']);

      await server.call('remove_breakpoint', { breakpointId: hookBp.breakpointId });
      await continueAndWait(server);
      const outRest = await server.call<OutputAnswer>('get_output', { since: cursor });
      expect(outRest.entries.map((e) => e.output.trim()).filter((s) => s.startsWith('LP'))).toEqual(['LP2 i=3', 'LP2 i=4']);
    } finally {
      await server.close();
    }
  }, 60_000);

  it('keeps comment line 4 and code line 5 independent when both bind to 5: both print, restart keeps distinct IDs, and clear leaves zero ghosts', async (ctx) => {
    const server = await startStdioClient({ name: 'cpp-1593-ghost', callTimeoutMs: 60_000 });
    try {
      await server.createSession('cpp', 'cpp-1593-ghost');

      await server.call<BpAnswer>('set_breakpoint', { file: ghostCpp, line: 3 });
      const lpComment = await server.call<BpAnswer>('set_breakpoint', {
        file: ghostCpp,
        line: 4,
        logMessage: 'comment'
      });
      const lpCode = await server.call<BpAnswer>('set_breakpoint', {
        file: ghostCpp,
        line: 5,
        logMessage: 'code'
      });
      expect(lpComment.success).toBe(true);
      expect(lpCode.success).toBe(true);

      // Run 1: pause at 3, verify distinct IDs and line 4 still blocked, then continue -> BOTH print
      const launch = await server.call<ToolAnswer>('start_debugging', { scriptPath: ghostCpp });
      if (!launch.success) {
        if (skipIfSpawnBlocked(ctx, String(launch.error ?? launch.message ?? ''), 'CodeLLDB')) return;
        throw new Error(`start_debugging failed: ${JSON.stringify(launch)}`);
      }
      if (launch.state !== 'paused') await server.call('wait_for_stop', { timeout: 30_000 });

      const list1 = await server.call<ListBpAnswer>('list_breakpoints', { file: ghostCpp });
      const ids1 = list1.breakpoints.map((b) => b.adapterId);
      expect(new Set(ids1).size).toBe(3);

      // Re-requesting line 4 after it bound to 5 must STILL be refused naming lpComment
      const dupLine4 = await server.call<BpAnswer>('set_breakpoint', {
        file: ghostCpp,
        line: 4,
        logMessage: 'again'
      });
      expect(dupLine4.success).toBe(false);
      expect(dupLine4.existingBreakpointId).toBe(lpComment.breakpointId);

      await continueAndWait(server);
      const out1 = await server.call<OutputAnswer>('get_output', { since: 0 });
      const lines1 = out1.entries.map((e) => e.output.trim());
      expect(lines1).toContain('comment');
      expect(lines1).toContain('code');

      // Run 2 (restart): pause at 3, confirm distinct IDs again, clear all, continue -> ZERO logpoint output
      const restart = await server.call<ToolAnswer>('restart_debugging', {});
      expect(restart.success).toBe(true);
      if (restart.state !== 'paused') await server.call('wait_for_stop', { timeout: 30_000 });

      const list2 = await server.call<ListBpAnswer>('list_breakpoints', { file: ghostCpp });
      const ids2 = list2.breakpoints.map((b) => b.adapterId);
      expect(new Set(ids2).size).toBe(3);

      const cleared = await server.call<ToolAnswer>('clear_breakpoints', {});
      expect(cleared.success).toBe(true);

      await continueAndWait(server);
      const out2 = await server.call<OutputAnswer>('get_output', { since: 0 });
      const lines2 = out2.entries.map((e) => e.output.trim());
      expect(lines2).not.toContain('comment');
      expect(lines2).not.toContain('code');
    } finally {
      await server.close();
    }
  }, 60_000);

  it('restarts a logpoint-only program without pausing and prints both comment-line and code-line logpoints (F2, kills Mutant 26)', async (ctx) => {
    const server = await startStdioClient({ name: 'cpp-1593-nostop', callTimeoutMs: 60_000 });
    try {
      await server.createSession('cpp', 'cpp-1593-nostop');

      const lpComment = await server.call<BpAnswer>('set_breakpoint', {
        file: ghostCpp,
        line: 4,
        logMessage: 'comment'
      });
      const lpCode = await server.call<BpAnswer>('set_breakpoint', {
        file: ghostCpp,
        line: 5,
        logMessage: 'code'
      });
      expect(lpComment.success).toBe(true);
      expect(lpCode.success).toBe(true);

      // Run 1: no pausing breakpoint -> runs straight to exit
      const launch = await server.call<ToolAnswer>('start_debugging', { scriptPath: ghostCpp });
      if (!launch.success) {
        if (skipIfSpawnBlocked(ctx, String(launch.error ?? launch.message ?? ''), 'CodeLLDB')) return;
        throw new Error(`start_debugging failed: ${JSON.stringify(launch)}`);
      }
      if (launch.state !== 'stopped') {
        await server.call('wait_for_stop', { timeout: 30_000 });
      }
      const out1 = await server.call<OutputAnswer>('get_output', { since: 0 });
      const lines1 = out1.entries.map((e) => e.output.trim());
      expect(lines1).toContain('comment');
      expect(lines1).toContain('code');

      // Run 2: restart_debugging without pausing -> BOTH must still print (initialBreakpoints must carry asked-for lines)
      const restart = await server.call<ToolAnswer>('restart_debugging', {});
      expect(restart.success).toBe(true);
      if (restart.state !== 'stopped') {
        await server.call('wait_for_stop', { timeout: 30_000 });
      }
      const out2 = await server.call<OutputAnswer>('get_output', { since: 0 });
      const lines2 = out2.entries.map((e) => e.output.trim());
      expect(lines2).toContain('comment');
      expect(lines2).toContain('code');

      const list2 = await server.call<ListBpAnswer>('list_breakpoints', { file: ghostCpp });
      expect(list2.breakpoints.every((b) => b.verified)).toBe(true);
      expect(new Set(list2.breakpoints.map((b) => b.adapterId)).size).toBe(2);
    } finally {
      await server.close();
    }
  }, 60_000);

  it.skipIf(process.platform !== 'win32')(
    'keeps one engine breakpoint table across two directory-case spellings on Windows: live set, clear, remove by id, and pre-launch (F1)',
    async (ctx) => {
      // Scenario 1: live set under alternate directory case -> each prints ONCE; restart + clear -> nothing prints
      const s1 = await startStdioClient({ name: 'cpp-1593-case-clear', callTimeoutMs: 60_000 });
      try {
        await s1.createSession('cpp', 'cpp-1593-case-clear');
        await s1.call<BpAnswer>('set_breakpoint', { file: caseCppLower, line: 3 });
        await s1.call<BpAnswer>('set_breakpoint', { file: caseCppLower, line: 5, logMessage: 'A-line5' });

        const launch = await s1.call<ToolAnswer>('start_debugging', { scriptPath: caseCppLower });
        if (!launch.success) {
          if (skipIfSpawnBlocked(ctx, String(launch.error ?? launch.message ?? ''), 'CodeLLDB')) return;
          throw new Error(`start_debugging failed: ${JSON.stringify(launch)}`);
        }
        if (launch.state !== 'paused') await s1.call('wait_for_stop', { timeout: 30_000 });

        const bpB = await s1.call<BpAnswer>('set_breakpoint', {
          file: caseCppUpper,
          line: 6,
          logMessage: 'B-line6'
        });
        expect(bpB.success).toBe(true);

        await continueAndWait(s1);
        const outKeep = await s1.call<OutputAnswer>('get_output', { since: 0 });
        const linesKeep = outKeep.entries.map((e) => e.output.trim());
        expect(linesKeep.filter((l) => l === 'A-line5')).toHaveLength(1);
        expect(linesKeep.filter((l) => l === 'B-line6')).toHaveLength(1);

        const restart = await s1.call<ToolAnswer>('restart_debugging', {});
        expect(restart.success).toBe(true);
        if (restart.state !== 'paused') await s1.call('wait_for_stop', { timeout: 30_000 });

        const cleared = await s1.call<ToolAnswer>('clear_breakpoints', {});
        expect(cleared.success).toBe(true);
        await continueAndWait(s1);
        const outCleared = await s1.call<OutputAnswer>('get_output', { since: 0 });
        const linesCleared = outCleared.entries.map((e) => e.output.trim());
        expect(linesCleared).not.toContain('A-line5');
        expect(linesCleared).not.toContain('B-line6');
      } finally {
        await s1.close();
      }

      // Scenario 2: live set under alternate case, then remove both by id -> nothing prints
      const s2 = await startStdioClient({ name: 'cpp-1593-case-removeids', callTimeoutMs: 60_000 });
      try {
        await s2.createSession('cpp', 'cpp-1593-case-removeids');
        await s2.call<BpAnswer>('set_breakpoint', { file: caseCppLower, line: 3 });
        const bpA = await s2.call<BpAnswer>('set_breakpoint', {
          file: caseCppLower,
          line: 5,
          logMessage: 'A-line5'
        });
        const launch = await s2.call<ToolAnswer>('start_debugging', { scriptPath: caseCppLower });
        if (!launch.success) throw new Error(`start_debugging failed: ${JSON.stringify(launch)}`);
        if (launch.state !== 'paused') await s2.call('wait_for_stop', { timeout: 30_000 });

        const bpB = await s2.call<BpAnswer>('set_breakpoint', {
          file: caseCppUpper,
          line: 6,
          logMessage: 'B-line6'
        });
        await s2.call('remove_breakpoint', { breakpointId: bpB.breakpointId });
        await s2.call('remove_breakpoint', { breakpointId: bpA.breakpointId });

        await continueAndWait(s2);
        const out2 = await s2.call<OutputAnswer>('get_output', { since: 0 });
        const lines2 = out2.entries.map((e) => e.output.trim());
        expect(lines2).not.toContain('A-line5');
        expect(lines2).not.toContain('B-line6');
      } finally {
        await s2.close();
      }

      // Scenario 3: set under alternate case BEFORE launch, then remove both by id -> nothing prints
      const s3 = await startStdioClient({ name: 'cpp-1593-case-prelaunch', callTimeoutMs: 60_000 });
      try {
        await s3.createSession('cpp', 'cpp-1593-case-prelaunch');
        await s3.call<BpAnswer>('set_breakpoint', { file: caseCppLower, line: 3 });
        const bpA = await s3.call<BpAnswer>('set_breakpoint', {
          file: caseCppLower,
          line: 5,
          logMessage: 'A-line5'
        });
        const bpB = await s3.call<BpAnswer>('set_breakpoint', {
          file: caseCppUpper,
          line: 6,
          logMessage: 'B-line6'
        });
        const launch = await s3.call<ToolAnswer>('start_debugging', { scriptPath: caseCppLower });
        if (!launch.success) throw new Error(`start_debugging failed: ${JSON.stringify(launch)}`);
        if (launch.state !== 'paused') await s3.call('wait_for_stop', { timeout: 30_000 });

        await s3.call('remove_breakpoint', { breakpointId: bpB.breakpointId });
        await s3.call('remove_breakpoint', { breakpointId: bpA.breakpointId });

        await continueAndWait(s3);
        const out3 = await s3.call<OutputAnswer>('get_output', { since: 0 });
        const lines3 = out3.entries.map((e) => e.output.trim());
        expect(lines3).not.toContain('A-line5');
        expect(lines3).not.toContain('B-line6');
      } finally {
        await s3.close();
      }
    },
    120_000
  );
});
