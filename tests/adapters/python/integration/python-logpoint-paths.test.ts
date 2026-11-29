/**
 * Where a checked logpoint goes, on real debugpy (issues #1334, #1349).
 *
 * The DAP trace of the worker (DAP_TRACE_FILE) is read for every
 * setBreakpoints request that reached the adapter. Asserted:
 *
 * - the four paths a stored logpoint leaves by carry the wire to the adapter:
 *   the launch's initial set, a live set and the re-sends of its file, a child
 *   session's adoption, and a restart — which checks again with a new checker;
 * - a message that runs is sent as written and adds nothing to any answer;
 * - not checked, and sent as written, with the reason in the answer: a launch
 *   that names its own interpreter (`python`, `pythonPath`), an attach (before
 *   and after it), and a child on another interpreter (when one is named);
 * - the checker ends with its run, is gone when close_debug_session returns,
 *   and ends by itself when the process that owns it is killed outright.
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PYTHON_LOGPOINT_CHECKER } from '@debugmcp/shared';
import { startStdioClient, type StdioClientHandle, type ToolAnswer } from '../../../test-utils/helpers/mcp-stdio-client.js';
import { interpretersUnderTest } from './logpoint-interpreters.js';

const interpreters = interpretersUnderTest().filter((i) => i.version !== undefined);
const python = interpreters[0];
const other = interpreters.find((i) => i.version !== python?.version);
const WIRE = "{f'{x!r}'}";

const FIXTURE = [
  'import os, subprocess, sys, time',
  '',
  '',
  'def work():',
  '    x = "café"',
  '    step = 0',
  '    step += 1  # LP_A',
  '    step += 1  # LP_B',
  '    return step',
  '',
  '',
  'def main():',
  '    mode = sys.argv[1] if len(sys.argv) > 1 else "plain"',
  '    if mode == "wait":',
  '        print("LOGPOINT_FIXTURE_READY", flush=True)',
  '        deadline = time.time() + 60',
  '        while not os.path.exists(sys.argv[2]) and time.time() < deadline:',
  '            time.sleep(0.05)',
  '    work()',
  '    if mode == "child":',
  '        subprocess.run([sys.argv[2] if len(sys.argv) > 2 else sys.executable, os.path.abspath(__file__), "plain"], check=True)',
  '    time.sleep(0.5)',
  '',
  '',
  'if __name__ == "__main__":',
  '    main()',
  ''
].join('\n');
const LP_A = 7;
const LP_B = 8;

type Answer = ToolAnswer & Record<string, unknown> & {
  data?: { logMessageChecks?: Array<{ line: number; logMessage: string; logMessageSent?: string; status: string; logMessageCheck: string }> };
};

/** The setBreakpoints requests the worker sent, per connection, with the messages they carried. */
function sentLogMessages(trace: string, file: string): Array<{ conn: string; messages: Array<string | undefined> }> {
  if (!fs.existsSync(trace)) return [];
  return fs.readFileSync(trace, 'utf8').split('\n').filter(Boolean)
    .map((line) => JSON.parse(line) as { conn: string; direction?: string; payload?: { type?: string; command?: string; arguments?: { source?: { path?: string }; breakpoints?: Array<{ logMessage?: string }> } } })
    .filter((r) => r.direction === 'out' && r.payload?.type === 'request' && r.payload.command === 'setBreakpoints' &&
      path.resolve(r.payload.arguments?.source?.path ?? '').toLowerCase() === path.resolve(file).toLowerCase())
    .map((r) => ({ conn: r.conn, messages: (r.payload!.arguments!.breakpoints ?? []).map((bp) => bp.logMessage) }));
}

/** Where startStdioClient's servers log: `<name>-<this process's pid>-<time>.log`. */
const STDIO_LOGS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../logs/tests/stdio');

/**
 * The pids of the checkers the named test's server started, read from its log
 * ("[LogMessageCheckers] Started checker … (pid N)"): not from a process-table
 * query, which WMI refuses ("Call cancelled") on a loaded Windows host.
 */
function startedCheckers(name: string): number[] {
  let files: string[];
  try {
    files = fs.readdirSync(STDIO_LOGS).filter((file) => file.startsWith(`${name}-${process.pid}-`));
  } catch {
    return [];
  }
  const pids = new Set<number>();
  for (const file of files) {
    for (const match of fs.readFileSync(path.join(STDIO_LOGS, file), 'utf8').matchAll(/\[LogMessageCheckers\] Started checker [^"]*?\(pid (\d+)\)/g)) {
      pids.add(Number(match[1]));
    }
  }
  return [...pids];
}

/** At least `count` checkers of the named test's server, once its log shows them. */
async function checkersOf(name: string, count = 1): Promise<number[]> {
  await until(() => startedCheckers(name).length >= count, 5_000);
  return startedCheckers(name);
}

/**
 * Whether the process still runs. One that exited and that nobody has reaped
 * yet is not running: an orphan's exit waits for its new parent to reap it,
 * and in a container whose first process reaps nothing it stays a zombie.
 */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    // /proc/<pid>/stat: "pid (comm) state ..."; the command may hold spaces and parentheses.
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch {
    return true;
  }
}

/** Every process a test here started, killed after each test if it still runs. */
const started: ChildProcess[] = [];

/** A port the kernel just handed out (it can be taken again before debugpy binds it: startListeningTarget retries). */
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => (typeof address === 'object' && address ? resolve(address.port) : reject(new Error('no free port'))));
    });
  });
}

const PORT_IN_USE = /Address already in use|EADDRINUSE|10048/i;

/**
 * The fixture under `python -m debugpy --listen`, once its READY line is out:
 * debugpy runs the script only after its listener is up. Not a TCP probe of
 * the port: a connect with no DAP session behind it ends the adapter's
 * listening on Linux (docs/python/spike-notes-subprocess.md), so the attach
 * after it found nothing there. A port taken between freePort() and debugpy's
 * bind is retried, as python-subprocess-attach.test.ts does (ed7373cb).
 */
async function startListeningTarget(command: string, script: string, go: string): Promise<{ port: number }> {
  for (let attempt = 1; ; attempt++) {
    const port = await freePort();
    const target = spawn(command, ['-m', 'debugpy', '--listen', `127.0.0.1:${port}`, script, 'wait', go], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    started.push(target);
    let output = '';
    const ready = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 30_000);
      const onData = (chunk: Buffer): void => {
        output += chunk.toString();
        if (output.includes('LOGPOINT_FIXTURE_READY')) {
          clearTimeout(timer);
          resolve(true);
        }
      };
      target.stdout!.on('data', onData);
      target.stderr!.on('data', onData);
      target.once('exit', () => {
        clearTimeout(timer);
        resolve(false);
      });
    });
    if (ready) return { port };
    target.kill();
    if (attempt >= 4 || !PORT_IN_USE.test(output)) {
      throw new Error(`the debugpy target did not come up (attempt ${attempt}): ${output.slice(-2000)}`);
    }
  }
}

async function until(predicate: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return predicate();
}

describe.skipIf(!python)('Python logpoints: the paths, the authority, the checker\'s life @requires-python', () => {
  let server: StdioClientHandle | undefined;
  let scratch: string;
  let trace: string;
  let fixture: string;

  async function open(name: string): Promise<StdioClientHandle> {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-logpoint-paths-'));
    trace = path.join(scratch, 'dap-trace.ndjson');
    fixture = path.join(scratch, 'logpoint_paths.py');
    fs.writeFileSync(fixture, FIXTURE, 'utf8');
    server = await startStdioClient({ name, env: { PYTHON_PATH: python!.command, DAP_TRACE_FILE: trace }, callTimeoutMs: 120_000 });
    await server.createSession('python', name);
    return server;
  }

  async function runToEnd(s: StdioClientHandle, launch: Answer): Promise<void> {
    if (launch.state !== 'stopped') {
      const ended = await s.call('wait_for_stop', { timeout: 60_000 });
      expect(ended.state, JSON.stringify(ended)).toBe('stopped');
    }
  }

  afterEach(async () => {
    await server?.close();
    server = undefined;
    for (const child of started.splice(0)) {
      if (child.pid !== undefined && alive(child.pid)) child.kill();
    }
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  });

  it('path 2, the launch: the initial set carries the wire, the store and the list keep what was written, and a message that runs adds nothing', async () => {
    const s = await open('logpoint-path-launch');
    const rewritten = await s.call<Answer>('set_breakpoint', { file: fixture, line: LP_A, logMessage: 'a={x!r}' });
    const plain = await s.call<Answer>('set_breakpoint', { file: fixture, line: LP_B, logMessage: 'b={x}' });
    for (const answer of [rewritten, plain]) {
      expect(answer.logMessageSent).toBeUndefined();
      expect(answer.logMessageCheck).toBeUndefined();
    }
    const launch = await s.call<Answer>('start_debugging', { scriptPath: fixture });
    await runToEnd(s, launch);

    expect(sentLogMessages(trace, fixture)[0]).toEqual({ conn: 'parent', messages: [`a=${WIRE}`, 'b={x}'] });
    expect(launch.data?.logMessageChecks).toEqual([
      expect.objectContaining({ line: LP_A, logMessage: 'a={x!r}', logMessageSent: `a=${WIRE}`, status: 'rewritten' })
    ]);
    expect(launch.data?.logMessageChecks?.[0].logMessageCheck).toMatch(/^debugpy reads `\{x!r\}` as a plain Python expression.*this check did not execute a hit\.$/);
    const list = await s.call<ToolAnswer & { breakpoints: Array<Record<string, unknown>> }>('list_breakpoints');
    expect(list.breakpoints.map((bp) => [bp.logMessage, bp.logMessageSent])).toEqual([['a={x!r}', `a=${WIRE}`], ['b={x}', undefined]]);
    expect(Object.keys(list.breakpoints[1])).not.toContain('logMessageCheck');
    const output = await s.call<ToolAnswer & { entries: Array<{ output: string }> }>('get_output', { since: 0 });
    expect(output.entries.map((e) => e.output.trim())).toEqual(["a='café'", 'b=café']);
  }, 120_000);

  it('path 1, a live set and the re-sends of its file carry the wire; close stops the checker before it answers', async () => {
    const s = await open('logpoint-path-live');
    const go = path.join(scratch, 'go');
    const launch = await s.call<Answer>('start_debugging', { scriptPath: fixture, args: ['wait', go] });
    expect(launch.state).toBe('running');

    const set = await s.call<Answer>('set_breakpoint', { file: fixture, line: LP_A, logMessage: '{x!r}' });
    expect(set.logMessage).toBe('{x!r}');
    expect(set.logMessageSent).toBe(WIRE);
    expect(set.logMessageCheck).toMatch(/Sent as `\{f'\{x!r\}'\}`/);
    const runs = await s.call<Answer>('set_breakpoint', { file: fixture, line: LP_B, logMessage: '{x}' });
    expect(runs.logMessageSent).toBeUndefined();
    expect(runs.logMessageCheck).toBeUndefined();
    expect(sentLogMessages(trace, fixture).slice(-2)).toEqual([
      { conn: 'parent', messages: [WIRE] },
      { conn: 'parent', messages: [WIRE, '{x}'] }
    ]);

    const checkers = await checkersOf('logpoint-path-live');
    expect(checkers.length).toBeGreaterThan(0);
    expect(checkers.filter(alive)).toEqual(checkers);
    await s.call('close_debug_session');
    s.sessionId = undefined;
    // Gone when the close answered: the close awaits the checker's stop.
    expect(checkers.filter(alive)).toEqual([]);
  }, 120_000);

  it('path 3, a child session: its adoption carries the wire its own check produced; the checker ends with the run', async () => {
    const s = await open('logpoint-path-child');
    await s.call('set_breakpoint', { file: fixture, line: LP_A, logMessage: '{x!r}' });
    const launch = await s.call<Answer>('start_debugging', { scriptPath: fixture, args: ['child'] });
    await runToEnd(s, launch);

    const sent = sentLogMessages(trace, fixture);
    const child = sent.find((r) => r.conn.startsWith('child:'));
    expect(sent[0]).toEqual({ conn: 'parent', messages: [WIRE] });
    expect(child, JSON.stringify(sent)).toEqual({ conn: expect.stringMatching(/^child:/), messages: [WIRE] });
    const sessions = await s.call<ToolAnswer & { sessions: Array<{ id: string; parentSessionId?: string }> }>('list_debug_sessions');
    const childSession = sessions.sessions.find((row) => row.parentSessionId === s.sessionId);
    expect(childSession).toBeDefined();
    const childList = await s.call<ToolAnswer & { breakpoints: Array<Record<string, unknown>> }>('list_breakpoints', { sessionId: childSession!.id });
    expect(childList.breakpoints[0]).toMatchObject({ logMessage: '{x!r}', logMessageSent: WIRE });
    expect(childList.breakpoints[0].logMessageCheck).toMatch(/the interpreter this child runs on/);
    const childOutput = await s.call<ToolAnswer & { entries: Array<{ output: string }> }>('get_output', { sessionId: childSession!.id, since: 0 });
    expect(childOutput.entries.map((e) => e.output.trim())).toContain("'café'");
    // The run ended: no checker of it is left (it was stopped when the root's state went terminal).
    const checkers = await checkersOf('logpoint-path-child');
    expect(checkers.length).toBeGreaterThan(0);
    expect(await until(() => checkers.every((pid) => !alive(pid)), 5_000)).toBe(true);
  }, 120_000);

  it.skipIf(!other)('a child on another interpreter gets the message as written, and says why', async () => {
    const s = await open('logpoint-path-other-child');
    await s.call('set_breakpoint', { file: fixture, line: LP_A, logMessage: '{x!r}' });
    // By absolute path: a bare `python` started by a Windows interpreter resolves in that interpreter's own directory first.
    const launch = await s.call<Answer>('start_debugging', { scriptPath: fixture, args: ['child', other!.executable ?? other!.command] });
    await runToEnd(s, launch);

    const child = sentLogMessages(trace, fixture).find((r) => r.conn.startsWith('child:'));
    expect(child?.messages).toEqual(['{x!r}']);
    const sessions = await s.call<ToolAnswer & { sessions: Array<{ id: string; parentSessionId?: string }> }>('list_debug_sessions');
    const childSession = sessions.sessions.find((row) => row.parentSessionId === s.sessionId)!;
    const childList = await s.call<ToolAnswer & { breakpoints: Array<Record<string, unknown>> }>('list_breakpoints', { sessionId: childSession.id });
    expect(childList.breakpoints[0].logMessageSent).toBeUndefined();
    expect(childList.breakpoints[0].logMessageCheck).toMatch(/^Not checked \(the child runs on .*, not on the interpreter that was checked\); sent as written\.$/);
  }, 120_000);

  it('path 4, a restart: checked again by a new checker, and the relaunch carries the wire', async () => {
    const s = await open('logpoint-path-restart');
    await s.call('set_breakpoint', { file: fixture, line: LP_A, logMessage: '{x!r}' });
    const go = path.join(scratch, 'go');
    const launch = await s.call<Answer>('start_debugging', { scriptPath: fixture, args: ['wait', go] });
    expect(launch.data?.logMessageChecks?.[0]).toMatchObject({ logMessageSent: WIRE });
    const first = await checkersOf('logpoint-path-restart');
    expect(first.length).toBeGreaterThan(0);

    const restarted = await s.call<Answer>('restart_debugging');
    expect(restarted.success, JSON.stringify(restarted)).toBe(true);
    expect(restarted.data?.logMessageChecks?.[0]).toMatchObject({ logMessage: '{x!r}', logMessageSent: WIRE, status: 'rewritten' });
    const second = (await checkersOf('logpoint-path-restart', first.length + 1)).filter((pid) => !first.includes(pid));
    expect(second.length).toBeGreaterThan(0);
    expect(second.filter(alive)).toEqual(second);
    expect(first.filter(alive)).toEqual([]);
    const sent = sentLogMessages(trace, fixture).filter((r) => r.conn === 'parent');
    expect(sent.length).toBeGreaterThanOrEqual(2);
    expect(sent.at(-1)?.messages).toEqual([WIRE]);
    fs.writeFileSync(go, '');
    const ended = await s.call('wait_for_stop', { timeout: 60_000 });
    expect(ended.state).toBe('stopped');
    // The run ended: its checker stops with it (stdin closed; killed after 1 s at most).
    expect(await until(() => second.every((pid) => !alive(pid)), 5_000)).toBe(true);
  }, 120_000);

  it.each([
    ['python', (interpreter: string) => ({ python: interpreter })],
    ['pythonPath', (interpreter: string) => ({ pythonPath: interpreter })]
  ])('a launch that names its own interpreter (%s) is not checked: sent as written, the answer says why', async (key, args) => {
    const s = await open(`logpoint-identity-${key}`);
    await s.call('set_breakpoint', { file: fixture, line: LP_A, logMessage: '{x!r}' });
    const launch = await s.call<Answer>('start_debugging', { scriptPath: fixture, dapLaunchArgs: args(python!.command) });
    await runToEnd(s, launch);

    expect(sentLogMessages(trace, fixture)[0]?.messages).toEqual(['{x!r}']);
    expect(launch.data?.logMessageChecks).toEqual([
      expect.objectContaining({
        status: 'unchecked',
        logMessageCheck: `Not checked (the launch names its own interpreter or interpreter arguments (${key}), and this check runs on the adapter's interpreter); sent as written.`
      })
    ]);
    expect(launch.data?.logMessageChecks?.[0]).not.toHaveProperty('logMessageSent');
  }, 120_000);

  it('an attach is not checked, before or after it: sent as written, each answer says why', async () => {
    const s = await open('logpoint-identity-attach');
    await s.call('set_breakpoint', { file: fixture, line: LP_A, logMessage: '{x!r}' });
    const go = path.join(scratch, 'go');
    const { port } = await startListeningTarget(python!.command, fixture, go);

    const attached = await s.call<Answer>('attach_to_process', { host: '127.0.0.1', port });
    expect(attached.success, JSON.stringify(attached)).toBe(true);
    const NOT_CHECKED = 'Not checked (the program runs in a process this server did not start); sent as written.';
    expect(attached.data?.logMessageChecks).toEqual([expect.objectContaining({ line: LP_A, status: 'unchecked', logMessageCheck: NOT_CHECKED })]);
    const after = await s.call<Answer>('set_breakpoint', { file: fixture, line: LP_B, logMessage: '{x!r} later' });
    expect(after.logMessageSent).toBeUndefined();
    expect(after.logMessageCheck).toBe(NOT_CHECKED);
    for (const request of sentLogMessages(trace, fixture)) {
      expect(request.messages.every((m) => m === undefined || !m.includes("{f'"))).toBe(true);
    }
    // An attach starts no checker.
    expect(startedCheckers('logpoint-identity-attach')).toEqual([]);
  }, 120_000);

  it('a checker whose owner is killed outright reads its closed input and exits by itself', async () => {
    const owner = spawn(process.execPath, ['-e', [
      "const { spawn } = require('node:child_process');",
      `const c = spawn(${JSON.stringify(python!.command)}, ${JSON.stringify([...PYTHON_LOGPOINT_CHECKER.args])}, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });`,
      "c.stdout.once('data', () => process.stdout.write('CHECKER ' + c.pid + '\\n'));",
      "c.stdin.write(JSON.stringify({ op: 'check', m: '{x}' }) + '\\n');",
      'setInterval(() => {}, 1000);'
    ].join('\n')], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    started.push(owner);
    const checkerPid = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the checker did not answer')), 30_000);
      owner.stdout!.on('data', (chunk: Buffer) => {
        const match = /CHECKER (\d+)/.exec(String(chunk));
        if (match) {
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      });
    });
    expect(alive(checkerPid)).toBe(true);
    const killedAt = Date.now();
    // Outright: SIGKILL, TerminateProcess on Windows. Nothing of the owner runs, so only the pipe's close tells the checker.
    owner.kill('SIGKILL');
    expect(await until(() => !alive(owner.pid!), 5_000)).toBe(true);
    expect(await until(() => !alive(checkerPid), 5_000)).toBe(true);
    console.log(`[logpoint paths] the checker exited ${Date.now() - killedAt} ms after its owner was killed`);
  }, 60_000);
});
