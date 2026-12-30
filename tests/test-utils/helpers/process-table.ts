/**
 * Process-table helpers for e2e assertions that a close really ended the
 * debuggee (issue #885). A session's answer says what the adapter reported;
 * these say what the OS has. Language-neutral: the Flutter desktop app, the
 * Dart VM running a script and an `rdbg -c` grandchild are all looked up the
 * same way.
 */
import { execFile } from 'child_process';
import * as fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'path';
import { promisify } from 'util';
import { resolveCommand } from '@debugmcp/shared';
import { forEachBounded } from '../../../src/utils/bounded-concurrency.js';
import { PROC_SCAN_CONCURRENCY } from '../../../src/utils/proc-scan-concurrency.js';
import type { ScannedProcess } from '../../../src/utils/process-scan.js';

const execFileAsync = promisify(execFile);

/**
 * Cap on one process-table query (including any retries). Unlike the startup
 * orphan reapers in `src/utils/process-scan.ts` (which swallow failures and
 * timeouts into `[]` so a slow scan never holds startup), test assertions
 * cannot treat a failed or timed-out query as "not listed": a failed query is
 * retried up to 4 attempts within this cap and then throws with the command's
 * error; only a successful query with no matches answers `[]`.
 */
const SCAN_TIMEOUT_MS = 20_000;
const QUERY_RETRY_DELAYS_MS = [250, 500, 1_000] as const;
const LIST_MAX_BUFFER = 10 * 1024 * 1024;

export interface ProcessQueryOptions {
  /** Override platform for unit testing. */
  platform?: NodeJS.Platform;
  /** Override execFileAsync for unit testing. */
  execFile?: (
    file: string,
    args: readonly string[],
    options: { timeout: number; maxBuffer: number; windowsHide: boolean }
  ) => Promise<{ stdout: string; stderr?: string }>;
  /** Override fs.readdir for unit testing. */
  readdir?: (dirPath: string) => Promise<string[]>;
  /** Override fs.readFile for unit testing. */
  readFile?: (filePath: string, encoding: 'utf8') => Promise<string>;
}

function formatQueryError(image: string, command: string, error: unknown): Error {
  const err = error as NodeJS.ErrnoException & {
    killed?: boolean;
    signal?: string | null;
    stderr?: string;
  };
  const parts: string[] = [];
  if (err?.killed) {
    parts.push(`timed out or killed${err.signal ? ` (${err.signal})` : ''}`);
  }
  if (err?.code !== undefined) {
    parts.push(`code=${String(err.code)}`);
  }
  const message = err instanceof Error ? err.message : String(error);
  if (message) {
    parts.push(message);
  }
  const stderr = typeof err?.stderr === 'string' ? err.stderr.trim() : '';
  if (stderr && !message.includes(stderr)) {
    parts.push(`stderr: ${stderr}`);
  }
  return new Error(
    `Process table query (${command}) failed for "${image}": ${parts.join('; ')}`,
    { cause: error }
  );
}

/**
 * Retry a failed OS process-table query up to 4 attempts (pausing 250 ms,
 * 500 ms, 1 s between failures) within `SCAN_TIMEOUT_MS`, then throw the last
 * error with the attempt count in the message and the underlying error as
 * `cause`. A successful result (including `[]`) is never retried.
 */
async function withQueryRetry<T>(
  runAttempt: (timeoutMs: number) => Promise<T>,
  waitBudgetMs = 0
): Promise<T> {
  // A query that itself waits (WaitForExit) gets that wait on top of the cap,
  // so the command is never cut off while it is still inside its own window.
  const deadline = Date.now() + SCAN_TIMEOUT_MS + waitBudgetMs;
  let lastError: unknown;
  let attempts = 0;
  for (let i = 0; i <= QUERY_RETRY_DELAYS_MS.length; i++) {
    const remaining = deadline - Date.now();
    if (i > 0 && remaining <= 0) break;
    attempts++;
    try {
      return await runAttempt(Math.max(1, remaining));
    } catch (error) {
      lastError = error;
      if (i === QUERY_RETRY_DELAYS_MS.length) break;
      const delay = QUERY_RETRY_DELAYS_MS[i];
      if (Date.now() + delay >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  const message = lastError instanceof Error ? lastError.message : String(lastError);
  const cause =
    lastError instanceof Error && lastError.cause !== undefined ? lastError.cause : lastError;
  throw new Error(`${message} (after ${attempts} ${attempts === 1 ? 'attempt' : 'attempts'})`, {
    cause,
  });
}

async function queryProcessesOnce(
  image: string,
  options: ProcessQueryOptions,
  timeoutMs: number
): Promise<ScannedProcess[]> {
  const platform = options.platform ?? process.platform;
  const runExecFile =
    options.execFile ??
    ((file, args, opts) => execFileAsync(file, [...args], opts));

  if (platform === 'darwin') {
    let stdout: string;
    try {
      const r = await runExecFile(
        resolveCommand('ps'),
        ['-ww', '-A', '-o', 'pid=,command='],
        { timeout: timeoutMs, maxBuffer: LIST_MAX_BUFFER, windowsHide: true }
      );
      stdout = r.stdout;
    } catch (error) {
      throw formatQueryError(image, 'ps', error);
    }
    const result: ScannedProcess[] = [];
    for (const line of stdout.split('\n')) {
      const trimmed = line.replace(/\s+$/, '');
      if (!trimmed) continue;
      const match = trimmed.match(/^\s*(\d+)\s+(.*)$/);
      if (!match) continue;
      const pid = Number(match[1]);
      const args = match[2].split(/\s+/).filter(Boolean);
      if (path.basename(args[0] ?? '') === image) {
        result.push({ pid, args });
      }
    }
    return result;
  }

  if (platform === 'linux') {
    const readProcDir = options.readdir ?? ((p: string) => fs.readdir(p));
    const readProcFile = options.readFile ?? ((p: string, enc: 'utf8') => fs.readFile(p, enc));
    let entries: string[];
    try {
      entries = await readProcDir('/proc');
    } catch (error) {
      throw formatQueryError(image, 'readdir /proc', error);
    }
    const result: ScannedProcess[] = [];
    await forEachBounded(entries, PROC_SCAN_CONCURRENCY, async (entry) => {
      if (!/^\d+$/.test(entry)) return;
      const pid = Number(entry);
      let raw: string;
      try {
        raw = await readProcFile(`/proc/${entry}/cmdline`, 'utf8');
      } catch {
        return; // disappeared mid-scan, or permission denied
      }
      const args = raw.split('\0').filter((s) => s.length > 0);
      if (path.basename(args[0] ?? '') === image) {
        result.push({ pid, args });
      }
    });
    return result;
  }

  throw new Error(`Process table query is not supported on platform "${platform}"`);
}

async function windowsQuery(
  image: string, command: string, ps: string, options: ProcessQueryOptions, timeoutMs: number
): Promise<unknown[]> {
  const runExecFile =
    options.execFile ??
    ((file, args, opts) => execFileAsync(file, [...args], opts));
  let stdout: string;
  try {
    const r = await runExecFile(
      resolveCommand('powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', ps],
      { timeout: timeoutMs, maxBuffer: LIST_MAX_BUFFER, windowsHide: true }
    );
    stdout = r.stdout;
  } catch (error) {
    throw formatQueryError(image, command, error);
  }
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new Error(
      `Process table query (${command}) returned empty output for "${image}"`
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    throw new Error(
      `Process table query (${command}) returned invalid JSON for "${image}": ${
        error instanceof Error ? error.message : String(error)
      } (output: ${trimmed.slice(0, 200)})`,
      { cause: error }
    );
  }
  if (!Array.isArray(parsed)) {
    throw new Error(
      `Process table query (${command}) returned non-array JSON for "${image}": ${trimmed.slice(0, 200)}`
    );
  }
  return parsed;
}

async function queryWindowsPidsOnce(
  image: string,
  options: ProcessQueryOptions,
  timeoutMs: number
): Promise<number[]> {
  // Use .NET Process.GetProcessesByName (NtQuerySystemInformation) rather
  // than WMI/CIM (`Get-CimInstance` or `tasklist.exe`), both of which fail
  // with `Call cancelled` (WBEM_E_CALL_CANCELLED / 0x80041032) when the WMI
  // provider host is contended on a loaded Windows machine (issue #1602).
  const baseName = image.replace(/\.exe$/i, '').replace(/'/g, "''");
  const ps = `$ErrorActionPreference = 'Stop'; $ids = @([System.Diagnostics.Process]::GetProcessesByName('${baseName}') | ForEach-Object { $_.Id }); ConvertTo-Json -InputObject $ids -Compress`;
  const parsed = await windowsQuery(image, 'powershell.exe GetProcessesByName', ps, options, timeoutMs);
  return parsed.filter((pid): pid is number => typeof pid === 'number');
}

/**
 * Linux and macOS processes whose image is `<image>`, with
 * their argv. Retries failed queries up to 4 attempts within `SCAN_TIMEOUT_MS`
 * before throwing with the underlying command's error; returns `[]` only when
 * the query succeeded and found no matching processes.
 */
export async function listProcessesByImage(
  image: string,
  options: ProcessQueryOptions = {}
): Promise<ScannedProcess[]> {
  if ((options.platform ?? process.platform) === 'win32') {
    throw new Error('Windows process command lines are unsupported. Use fixture PIDs or listPidsByImage.');
  }
  return withQueryRetry((timeoutMs) => queryProcessesOnce(image, options, timeoutMs));
}

export async function listPidsByImage(
  image: string,
  options: ProcessQueryOptions = {}
): Promise<number[]> {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32') {
    return withQueryRetry((timeoutMs) => queryWindowsPidsOnce(image, options, timeoutMs));
  }
  return (await listProcessesByImage(image, options)).map((proc) => proc.pid);
}

/**
 * Cheap existence probe. A Linux zombie has stopped executing even if its
 * parent never reaps it. On Windows use the async wait for exit assertions:
 * signal zero alone cannot establish that an existing process is running.
 */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return process.platform !== 'linux' ||
      !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, 'utf8'));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH' || code === 'ENOENT') return false;
    if (code === 'EPERM' || code === 'EACCES') return true;
    throw error;
  }
}

/** Windows FILETIME exceeds Number.MAX_SAFE_INTEGER. Keep all 100 ns digits. */
async function windowsIdentities(pids: readonly number[], options: ProcessQueryOptions, deadline = 0) {
  if (!Number.isSafeInteger(deadline) || pids.some(pid => !Number.isSafeInteger(pid) || pid <= 0)) {
    throw new Error('Expected integer deadline and positive integer process IDs');
  }
  // Call the getter explicitly so PowerShell propagates exceptions instead
  // of returning null for a failed property read.
  const script = `
    $ErrorActionPreference = 'Stop'
    $times = foreach ($id in @(${pids.join(',')})) {
      $p = $null
      try {
        $p = [System.Diagnostics.Process]::GetProcessById($id)
        if ($p.get_HasExited()) { continue }
        $started = $p.get_StartTime().ToFileTimeUtc().ToString()
        $remaining = ${deadline} - [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        if ($remaining -gt 0 -and $p.WaitForExit([int]$remaining)) { continue }
        if (!$p.get_HasExited()) { [string]$id + ':' + $started }
      } catch {
        $cause = $_.Exception.GetBaseException()
        if ($cause -is [ArgumentException] -or $cause -is [InvalidOperationException]) { continue }
        if ($cause -is [ComponentModel.Win32Exception]) {
          if ($cause.NativeErrorCode -eq 5) { [string]$id + ':denied'; continue }
          if ($cause.NativeErrorCode -in 6,87,1168) { continue }
        }
        throw
      } finally { if ($p) { $p.Dispose() } }
    }
    ConvertTo-Json -InputObject @($times) -Compress`;
  return withQueryRetry(async timeoutMs => {
    const result = await windowsQuery(pids.join(','), 'powershell.exe GetProcessById', script, options, timeoutMs);
    const remaining = new Set(pids);
    return result.map(id => {
      if (typeof id !== 'string' || !/^\d+:(?:\d+|denied)$/.test(id) || !remaining.delete(Number(id.split(':')[0]))) {
        throw new Error('Invalid process identity returned by GetProcessById');
      }
      return id;
    });
  }, Math.max(0, deadline - Date.now()));
}

// #1076: under two concurrent suites the median PowerShell lookup took
// 665 ms. Give quick exits a 500 ms head start, then use one batched lookup.
// WaitForExit wakes on termination. All PIDs and retries share the deadline.
async function waitWindows(
  pids: readonly number[], options: ProcessQueryOptions, timeoutMs: number, identities?: readonly string[]
): Promise<number[]> {
  // Zero means "no wait at all", whatever the two clocks say.
  const deadline = timeoutMs > 0 ? Date.now() + Math.ceil(timeoutMs) : 0;
  let live = [...new Set(pids)].filter(isProcessAlive);
  if (live.length && timeoutMs > 0) {
    await new Promise(resolve => setTimeout(resolve, Math.min(500, timeoutMs)));
    live = live.filter(isProcessAlive);
  }
  if (!live.length) return [];
  const current = await windowsIdentities(live, options, deadline);
  // Without a prior capture, access denied is not proof of exit.
  return current.filter(id => !identities || identities.includes(id)).map(id => Number(id.split(':')[0]));
}

/** Snapshot before the action under test. POSIX only checks liveness and image. */
export async function captureProcesses(input: readonly number[], options: ProcessQueryOptions = {}) {
  const pids = [...new Set(input)];
  if (!pids.length || pids.some(pid => !Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff)) {
    throw new Error('Expected one or more positive integer process IDs');
  }
  const windows = (options.platform ?? process.platform) === 'win32';
  const identities = windows ? await windowsIdentities(pids, options) : pids.filter(isProcessAlive).map(String);
  for (const pid of pids) {
    if (identities.includes(`${pid}:denied`)) throw new Error(`Access denied capturing PID ${pid}`);
    if (!identities.some(id => Number(id.split(':')[0]) === pid)) throw new Error(`Process exited before capture: ${pid}`);
  }

  return {
    pids: Object.freeze(pids),
    identities: Object.freeze(identities),
    async waitForExit(image?: string, timeoutMs = 5000): Promise<number[]> {
      return windows
        ? waitWindows(pids, options, timeoutMs, identities)
        : waitForProcessesToExit(pids, { ...options, timeoutMs, image });
    },
    /** Last resort only. Recheck each captured PID immediately before signalling it. */
    async endSurvivors(image: string, listMatching = () => listPidsByImage(image, options)): Promise<void> {
      for (const pid of pids) {
        if (!isProcessAlive(pid)) continue;
        const matches = windows ? await waitWindows([pid], options, 0, identities) : await listMatching();
        if (!matches.includes(pid)) continue;
        try {
          process.kill(pid, 'SIGKILL');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        }
      }
    },
  };
}

/**
 * Poll until every pid is gone or the timeout expires; answers the survivors.
 * An image filter can rule out some reused PIDs. It cannot establish ownership.
 * Use captureProcesses before disconnect to distinguish reused Windows PIDs.
 */
export async function waitForProcessesToExit(
  pids: readonly number[],
  { timeoutMs = 5000, intervalMs = 250, image, ...options }: ProcessQueryOptions & { timeoutMs?: number; intervalMs?: number; image?: string } = {}
): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  const windows = (options.platform ?? process.platform) === 'win32';
  let survivors = windows ? await waitWindows(pids, options, timeoutMs) : pids.filter(isProcessAlive);
  while (!windows && survivors.length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
    survivors = survivors.filter(isProcessAlive);
  }
  if (image !== undefined && survivors.length > 0) {
    const matching = new Set(await listPidsByImage(image, options));
    survivors = survivors.filter((pid) => matching.has(pid));
  }
  return survivors;
}
