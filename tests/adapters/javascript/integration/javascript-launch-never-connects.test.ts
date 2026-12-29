/**
 * Real js-debug integration test for issue #1464:
 * A JavaScript launch whose program never connects to js-debug (reproduced
 * without any sandbox via a tiny runtimeExecutable shim that unsets
 * VSCODE_INSPECTOR_OPTIONS so js-debug's bootloader returns without opening
 * the inspector) must state that no program target ever connected to the
 * debugger and that no breakpoint, entry stop, or logpoint could take effect.
 *
 * Negative cases (also required by #1464):
 * - A `noDebug: true` launch (no target is expected) must not get the message.
 * - An `attach_to_process` session must not get the message.
 * - A normal launch whose program connects and runs to completion must not get
 *   the message.
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { startStdioClient, type StdioClientHandle, type ToolAnswer } from '../../../test-utils/helpers/mcp-stdio-client.js';

type LaunchAnswer = ToolAnswer & {
  pending?: boolean;
  exitCode?: number;
  data?: {
    message?: string;
    warning?: string;
    exitCode?: number;
  };
};

type ListBreakpointsAnswer = ToolAnswer & {
  breakpoints: Array<{ id: string; file: string; line: number; verified: boolean; message?: string; logMessage?: string }>;
  count: number;
};

type GetOutputAnswer = ToolAnswer & {
  entries: Array<{ category: string; output: string }>;
  note?: string;
  warning?: string;
};

type SetBreakpointAnswer = ToolAnswer & {
  breakpointId?: string;
  verified?: boolean;
  note?: string;
};

function createNoConnectFixtures(): {
  dir: string;
  scriptPath: string;
  runtimeExecutable: string;
  runtimeArgs: string[];
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-js-no-connect-'));
  const scriptPath = path.join(dir, 'app.js');
  fs.writeFileSync(
    scriptPath,
    [
      'const x = 1;',
      'const y = x + 2;',
      "console.log('app ran:', y);",
      ''
    ].join('\n'),
    'utf8'
  );

  if (process.platform === 'win32') {
    const shimPath = path.join(dir, 'run-no-inspector.cmd');
    // Unset VSCODE_INSPECTOR_OPTIONS so js-debug's bootloader returns before
    // opening the inspector, while keeping NODE_OPTIONS so exitcode-shim.cjs
    // still records exit code 0 (matching the measured AppContainer behavior).
    fs.writeFileSync(
      shimPath,
      `@echo off\r\nset VSCODE_INSPECTOR_OPTIONS=\r\n"${process.execPath}" %*\r\n`,
      'utf8'
    );
    return {
      dir,
      scriptPath,
      runtimeExecutable: process.env.ComSpec || 'cmd.exe',
      runtimeArgs: ['/d', '/c', shimPath]
    };
  }

  const shimPath = path.join(dir, 'run-no-inspector.sh');
  fs.writeFileSync(
    shimPath,
    `#!/bin/sh\nunset VSCODE_INSPECTOR_OPTIONS\nexec "${process.execPath}" "$@"\n`,
    { encoding: 'utf8', mode: 0o755 }
  );
  return {
    dir,
    scriptPath,
    runtimeExecutable: '/bin/sh',
    runtimeArgs: [shimPath]
  };
}

function startInspectTarget(scriptPath: string): Promise<{ child: ChildProcess; port: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--inspect=127.0.0.1:0', scriptPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Timed out waiting for inspector URL. stderr: ${stderr}`));
    }, 15_000);
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      const match = /Debugger listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(stderr);
      if (match) {
        clearTimeout(timer);
        resolve({ child, port: Number(match[1]) });
      }
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Inspect target exited early with code ${code}. stderr: ${stderr}`));
    });
  });
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidExit(pid: number, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !isPidAlive(pid);
}

describe('JavaScript launch whose program never connects to js-debug (issue #1464) @requires-node', () => {
  let server: StdioClientHandle | undefined;
  let tempDir: string | undefined;
  let inspectChild: ChildProcess | undefined;
  let fixturePid: number | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
    if (inspectChild && !inspectChild.killed) {
      inspectChild.kill();
    }
    inspectChild = undefined;
    if (fixturePid !== undefined && isPidAlive(fixturePid)) {
      try {
        process.kill(fixturePid, 'SIGKILL');
      } catch {
        // Already exited.
      }
    }
    fixturePid = undefined;
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  it('reports that no program target connected on start_debugging, list_breakpoints, get_output, and a later set_breakpoint', async () => {
    const fixtures = createNoConnectFixtures();
    tempDir = fixtures.dir;

    server = await startStdioClient({ name: 'js-launch-never-connects' });
    await server.createSession('javascript', 'js-launch-never-connects');

    // Plain breakpoint on line 2, logpoint on line 3, and stopOnEntry: true
    const bp = await server.call<SetBreakpointAnswer>('set_breakpoint', {
      file: fixtures.scriptPath,
      line: 2
    });
    expect(bp.success, JSON.stringify(bp)).toBe(true);

    const lp = await server.call<SetBreakpointAnswer>('set_breakpoint', {
      file: fixtures.scriptPath,
      line: 3,
      logMessage: 'y={y}'
    });
    expect(lp.success, JSON.stringify(lp)).toBe(true);

    const started = await server.call<LaunchAnswer>('start_debugging', {
      scriptPath: fixtures.scriptPath,
      dapLaunchArgs: { stopOnEntry: true },
      adapterLaunchConfig: {
        runtimeExecutable: fixtures.runtimeExecutable,
        runtimeArgs: fixtures.runtimeArgs
      }
    });
    expect(started.success, JSON.stringify(started)).toBe(true);

    const ended = started.pending
      ? await server.call<LaunchAnswer>('wait_for_stop', { timeout: 20_000 })
      : started;

    expect(ended.state, JSON.stringify({ started, ended })).toBe('stopped');
    expect(ended.exitCode, JSON.stringify(ended)).toBe(0);

    // 1. start_debugging / end answer must say no program target connected, name the consequence, and point to the run's adapter log
    expect(ended.message, JSON.stringify(ended)).toContain(
      'No program target ever connected to the debug adapter, so no breakpoint, entry stop or logpoint could take effect in this run.'
    );
    expect(ended.message, JSON.stringify(ended)).not.toMatch(/undebugged/i);
    expect(ended.message, JSON.stringify(ended)).toMatch(/The adapter's log for this run: .*proxy-.*\.log\./);
    // Must not carry the misleading "without stopping there" warning about a logpoint
    expect(started.warning ?? '', JSON.stringify(started)).not.toMatch(/without stopping there/i);

    // 2. list_breakpoints must carry the no-target-connected fact instead of an unexplained verified: false (without repeating the log pointer)
    const listed = await server.call<ListBreakpointsAnswer>('list_breakpoints', {});
    expect(listed.success, JSON.stringify(listed)).toBe(true);
    expect(listed.count).toBe(2);
    expect(listed.breakpoints.every((b) => b.verified === false)).toBe(true);
    expect(listed.warning, JSON.stringify(listed)).toContain(
      'No program target ever connected to the debug adapter, so no breakpoint, entry stop or logpoint could take effect in this run.'
    );
    expect(listed.warning, JSON.stringify(listed)).not.toContain("The adapter's log for this run:");

    // 3. get_output returns stdout AND explains that no target connected (logpoints could not run)
    const output = await server.call<GetOutputAnswer>('get_output', {});
    expect(output.success, JSON.stringify(output)).toBe(true);
    const stdoutText = output.entries.filter((e) => e.category === 'stdout').map((e) => e.output).join('');
    expect(stdoutText, JSON.stringify(output)).toContain('app ran: 3');
    const outputNotice = output.warning ?? output.note ?? '';
    expect(outputNotice, JSON.stringify(output)).toContain(
      'No program target ever connected to the debug adapter, so no breakpoint, entry stop or logpoint could take effect in this run.'
    );
    expect(outputNotice, JSON.stringify(output)).not.toContain("The adapter's log for this run:");

    // 4. set_breakpoint after the run ended still stores for the next launch, and notes that the last run ended without a target connecting
    const lateBp = await server.call<SetBreakpointAnswer>('set_breakpoint', {
      file: fixtures.scriptPath,
      line: 1
    });
    expect(lateBp.success, JSON.stringify(lateBp)).toBe(true);
    expect(lateBp.verified).toBe(false);
    expect(lateBp.warning ?? lateBp.note ?? '', JSON.stringify(lateBp)).toMatch(/no (?:program )?target.*connect/i);
    expect(lateBp.warning ?? lateBp.note ?? '', JSON.stringify(lateBp)).toMatch(/next launch/i);

    // 5. continue_execution on the ended session keeps Session is terminated error and explains no target connected
    const cont = await server.call<ToolAnswer>('continue_execution', {});
    expect(cont.success, JSON.stringify(cont)).toBe(false);
    expect(cont.error, JSON.stringify(cont)).toContain('Session is terminated:');
    expect(cont.message ?? '', JSON.stringify(cont)).toMatch(/no (?:program )?target.*connect/i);

    // 6. list_debug_sessions row carries endNote
    const sessions = await server.call<ToolAnswer & { sessions: Array<{ id: string; state: string; endNote?: string }> }>(
      'list_debug_sessions',
      {}
    );
    const row = sessions.sessions.find((s) => s.id === server!.sessionId);
    expect(row?.state).toBe('stopped');
    expect(row?.endNote ?? '', JSON.stringify(row)).toMatch(/no (?:program )?target.*connect/i);

    // 7. output resource carries the explanation ahead of stdout
    const resource = await server.client.readResource({
      uri: `debug://sessions/${server.sessionId}/output`
    });
    const resourceText = (resource.contents[0] as { text?: string }).text ?? '';
    expect(resourceText).toMatch(/no (?:program )?target.*connect/i);
    expect(resourceText).toContain('app ran: 3');
  }, 60_000);

  it('does not report no-target-connected when a normal program connects and runs to completion', async () => {
    const fixtures = createNoConnectFixtures();
    tempDir = fixtures.dir;

    server = await startStdioClient({ name: 'js-launch-connects-normal' });
    await server.createSession('javascript', 'js-launch-connects-normal');

    const started = await server.call<LaunchAnswer>('start_debugging', {
      scriptPath: fixtures.scriptPath,
      dapLaunchArgs: { stopOnEntry: false }
    });
    expect(started.success, JSON.stringify(started)).toBe(true);
    const ended = started.pending
      ? await server.call<LaunchAnswer>('wait_for_stop', { timeout: 20_000 })
      : started;

    expect(ended.state, JSON.stringify({ started, ended })).toBe('stopped');
    expect(ended.exitCode, JSON.stringify(ended)).toBe(0);
    expect(ended.message ?? '', JSON.stringify(ended)).not.toMatch(/no (?:program )?target.*connect/i);
    expect(ended.warning ?? '', JSON.stringify(ended)).not.toMatch(/no (?:program )?target.*connect/i);

    const output = await server.call<GetOutputAnswer>('get_output', {});
    expect(output.warning ?? output.note ?? '', JSON.stringify(output)).not.toMatch(/no (?:program )?target.*connect/i);
  }, 60_000);

  it('does not report no-target-connected on a noDebug launch', async () => {
    const fixtures = createNoConnectFixtures();
    tempDir = fixtures.dir;

    server = await startStdioClient({ name: 'js-launch-nodebug' });
    await server.createSession('javascript', 'js-launch-nodebug');

    const started = await server.call<LaunchAnswer>('start_debugging', {
      scriptPath: fixtures.scriptPath,
      dapLaunchArgs: { noDebug: true }
    });
    expect(started.success, JSON.stringify(started)).toBe(true);
    const ended = started.pending
      ? await server.call<LaunchAnswer>('wait_for_stop', { timeout: 20_000 })
      : started;

    expect(ended.state, JSON.stringify({ started, ended })).toBe('stopped');
    expect(ended.message ?? '', JSON.stringify(ended)).not.toMatch(/no (?:program )?target.*connect/i);
    expect(ended.warning ?? '', JSON.stringify(ended)).not.toMatch(/no (?:program )?target.*connect/i);

    const output = await server.call<GetOutputAnswer>('get_output', {});
    expect(output.warning ?? output.note ?? '', JSON.stringify(output)).not.toMatch(/no (?:program )?target.*connect/i);
  }, 60_000);

  it('does not report no-target-connected on an attach session after the target exits', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-js-attach-end-'));
    tempDir = dir;
    const attachScript = path.join(dir, 'attach-target.js');
    fs.writeFileSync(
      attachScript,
      [
        'process.stdin.resume();',
        'process.stdin.once("data", () => {',
        "  console.log('attach target exiting');",
        '  process.exit(0);',
        '});',
        ''
      ].join('\n'),
      'utf8'
    );

    const { child, port } = await startInspectTarget(attachScript);
    inspectChild = child;

    server = await startStdioClient({ name: 'js-attach-normal-end' });
    await server.createSession('javascript', 'js-attach-normal-end');

    const attached = await server.call<LaunchAnswer>('attach_to_process', {
      port,
      stopOnEntry: false
    });
    expect(attached.success, JSON.stringify(attached)).toBe(true);

    child.stdin?.end('exit\n');
    const ended = await server.call<LaunchAnswer>('wait_for_stop', { timeout: 20_000 });
    expect(ended.state, JSON.stringify(ended)).toBe('stopped');
    expect(ended.message ?? '', JSON.stringify(ended)).not.toMatch(/no (?:program )?target.*connect/i);
    expect(ended.warning ?? '', JSON.stringify(ended)).not.toMatch(/no (?:program )?target.*connect/i);

    const output = await server.call<GetOutputAnswer>('get_output', {});
    expect(output.warning ?? output.note ?? '', JSON.stringify(output)).not.toMatch(/no (?:program )?target.*connect/i);
  }, 60_000);

  it('reports no program target connected yet on start_debugging and wait_for_stop while a never-connecting program stays alive (issue #1585)', async () => {
    const fixtures = createNoConnectFixtures();
    tempDir = fixtures.dir;
    const pidFile = path.join(fixtures.dir, 'fixture.pid');
    fs.writeFileSync(
      fixtures.scriptPath,
      [
        "const fs = require('node:fs');",
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');`,
        'const timer = setInterval(() => {}, 1000);',
        'setTimeout(() => { clearInterval(timer); process.exit(0); }, 120_000);',
        ''
      ].join('\n'),
      'utf8'
    );

    server = await startStdioClient({ name: 'js-launch-never-connects-live', callTimeoutMs: 60_000 });
    await server.createSession('javascript', 'js-launch-never-connects-live');

    const bp = await server.call<SetBreakpointAnswer>('set_breakpoint', {
      file: fixtures.scriptPath,
      line: 3
    });
    expect(bp.success, JSON.stringify(bp)).toBe(true);

    const started = await server.call<LaunchAnswer>('start_debugging', {
      scriptPath: fixtures.scriptPath,
      dapLaunchArgs: { stopOnEntry: false },
      adapterLaunchConfig: {
        runtimeExecutable: fixtures.runtimeExecutable,
        runtimeArgs: fixtures.runtimeArgs
      }
    });
    expect(started.success, JSON.stringify(started)).toBe(true);
    expect(started.state, JSON.stringify(started)).toBe('initializing');
    expect(started.message, JSON.stringify(started)).toContain(
      'No program target has connected to the debug adapter yet'
    );
    expect(started.message, JSON.stringify(started)).toContain(
      'so breakpoints, the entry stop and logpoints cannot take effect until one does.'
    );

    expect(fs.existsSync(pidFile), 'fixture process should have started and written its PID').toBe(true);
    fixturePid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    expect(Number.isInteger(fixturePid) && fixturePid > 0).toBe(true);
    expect(isPidAlive(fixturePid), `fixture process ${fixturePid} should still be alive after readiness ceiling`).toBe(true);

    const waited = await server.call<LaunchAnswer>('wait_for_stop', { timeout: 2_000 });
    expect(waited.success, JSON.stringify(waited)).toBe(true);
    expect(waited.pending, JSON.stringify(waited)).toBe(true);
    expect(waited.state, JSON.stringify(waited)).toBe('initializing');
    expect(waited.message, JSON.stringify(waited)).toContain(
      'No program target has connected to the debug adapter yet'
    );
    expect(waited.message, JSON.stringify(waited)).toContain(
      'so breakpoints, the entry stop and logpoints cannot take effect until one does.'
    );

    const closed = await server.call<ToolAnswer>('close_debug_session', {});
    server.sessionId = undefined;
    expect(closed.success, JSON.stringify(closed)).toBe(true);
    expect(
      await waitForPidExit(fixturePid, 5_000),
      `fixture process ${fixturePid} should be gone after close_debug_session`
    ).toBe(true);
  }, 90_000);
});
