/**
 * Process-table helpers for e2e assertions that a close really ended the
 * debuggee (issue #885). A session's answer says what the adapter reported;
 * these say what the OS has. Language-neutral: the Flutter desktop app, the
 * Dart VM running a script and an `rdbg -c` grandchild are all looked up the
 * same way.
 */
import { execFile } from 'child_process';
import * as fs from 'node:fs/promises';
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
  runAttempt: (timeoutMs: number) => Promise<T>
): Promise<T> {
  const deadline = Date.now() + SCAN_TIMEOUT_MS;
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

  if (platform === 'win32') {
    const exeName = `${image}.exe`.replace(/'/g, "''");
    const ps = `Get-CimInstance Win32_Process -Filter "Name='${exeName}'" -ErrorAction Stop | Select-Object ProcessId, CommandLine | ConvertTo-Json -Compress`;
    let stdout: string;
    try {
      const r = await runExecFile(
        resolveCommand('powershell.exe'),
        ['-NoProfile', '-Command', ps],
        { timeout: timeoutMs, maxBuffer: LIST_MAX_BUFFER, windowsHide: true }
      );
      stdout = r.stdout;
    } catch (error) {
      throw formatQueryError(image, 'powershell.exe Get-CimInstance', error);
    }
    const trimmed = stdout.trim();
    if (!trimmed) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new Error(
        `Process table query (powershell.exe Get-CimInstance) returned invalid JSON for "${image}": ${
          error instanceof Error ? error.message : String(error)
        } (output: ${trimmed.slice(0, 200)})`,
        { cause: error }
      );
    }
    const items = Array.isArray(parsed) ? parsed : [parsed];
    const result: ScannedProcess[] = [];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as { ProcessId?: number; CommandLine?: string | null };
      if (typeof obj.ProcessId !== 'number') continue;
      const args =
        typeof obj.CommandLine === 'string'
          ? obj.CommandLine.split(/\s+/).filter(Boolean)
          : [];
      result.push({ pid: obj.ProcessId, args });
    }
    return result;
  }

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

async function queryWindowsPidsOnce(
  image: string,
  options: ProcessQueryOptions,
  timeoutMs: number
): Promise<number[]> {
  const runExecFile =
    options.execFile ??
    ((file, args, opts) => execFileAsync(file, [...args], opts));
  // Use .NET Process.GetProcessesByName (NtQuerySystemInformation) rather
  // than WMI/CIM (`Get-CimInstance` or `tasklist.exe`), both of which fail
  // with `Call cancelled` (WBEM_E_CALL_CANCELLED / 0x80041032) when the WMI
  // provider host is contended on a loaded Windows machine (issue #1602).
  const baseName = image.replace(/\.exe$/i, '').replace(/'/g, "''");
  const ps = `$ErrorActionPreference = 'Stop'; $ids = @([System.Diagnostics.Process]::GetProcessesByName('${baseName}') | ForEach-Object { $_.Id }); ConvertTo-Json -InputObject $ids -Compress`;
  let stdout: string;
  try {
    const r = await runExecFile(
      resolveCommand('powershell.exe'),
      ['-NoProfile', '-Command', ps],
      { timeout: timeoutMs, maxBuffer: LIST_MAX_BUFFER, windowsHide: true }
    );
    stdout = r.stdout;
  } catch (error) {
    throw formatQueryError(image, 'powershell.exe GetProcessesByName', error);
  }
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new Error(
      `Process table query (powershell.exe GetProcessesByName) returned empty output for "${image}"`
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    throw new Error(
      `Process table query (powershell.exe GetProcessesByName) returned invalid JSON for "${image}": ${
        error instanceof Error ? error.message : String(error)
      } (output: ${trimmed.slice(0, 200)})`,
      { cause: error }
    );
  }
  if (!Array.isArray(parsed)) {
    throw new Error(
      `Process table query (powershell.exe GetProcessesByName) returned non-array JSON for "${image}": ${trimmed.slice(0, 200)}`
    );
  }
  return parsed.filter((pid): pid is number => typeof pid === 'number');
}

/**
 * Live processes whose image is `<image>` (`<image>.exe` on Windows), with
 * their argv. Retries failed queries up to 4 attempts within `SCAN_TIMEOUT_MS`
 * before throwing with the underlying command's error; returns `[]` only when
 * the query succeeded and found no matching processes.
 */
export async function listProcessesByImage(
  image: string,
  options: ProcessQueryOptions = {}
): Promise<ScannedProcess[]> {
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

/** Existence only (`kill(pid, 0)`); EPERM means it exists but is not ours. */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Poll until every pid is gone or the timeout expires; answers the survivors.
 * With `image`, a survivor is only a pid that is still a process of that
 * image: a pid is reused within seconds (Windows especially), so liveness
 * alone can name a stranger — and a caller that goes on to kill survivors
 * must pass the image. The image check presumes the process has been
 * running long enough to be in the table: a query right after `spawn()` is
 * a race (seconds on a cold Windows runner), and a live-but-unlisted pid is
 * answered as not ours. The e2e callers query seconds after the app started.
 */
export async function waitForProcessesToExit(
  pids: readonly number[],
  { timeoutMs = 5000, intervalMs = 250, image }: { timeoutMs?: number; intervalMs?: number; image?: string } = {}
): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  let survivors = pids.filter(isProcessAlive);
  while (survivors.length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
    survivors = survivors.filter(isProcessAlive);
  }
  if (image !== undefined && survivors.length > 0) {
    const stillOurs = new Set(await listPidsByImage(image));
    survivors = survivors.filter((pid) => stillOurs.has(pid));
  }
  return survivors;
}

/**
 * Last resort after a failed assertion, so a leftover never locks the next
 * case's build output. Never part of the assertion itself, and only ever on
 * survivors `waitForProcessesToExit` verified by image.
 */
export async function killProcesses(pids: readonly number[]): Promise<void> {
  for (const pid of pids) {
    try {
      if (process.platform === 'win32') {
        await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
      } else {
        process.kill(pid, 'SIGKILL');
      }
    } catch {
      // already gone
    }
  }
}
