/**
 * Where a debug engine this process starts runs, as far as its stack depends
 * on it (issue #1487, the CodeLLDB nesting guard): the platform and
 * architecture, and on Linux the stack limit the engine inherits. The worker
 * spawns the engine and the server spawns the worker, both with the limit
 * they have themselves, so each reads its own.
 */
import { readFileSync } from 'fs';
import type { CodeLldbEngineHost } from '@debugmcp/shared';

let cached: CodeLldbEngineHost | undefined;

/** The soft `RLIMIT_STACK` in bytes from `/proc/self/limits`; `null` when unlimited or unreadable. */
export function parseLinuxStackLimit(limits: string): number | null {
  const line = limits.split('\n').find((l) => l.startsWith('Max stack size'));
  if (!line) return null;
  const soft = line.slice('Max stack size'.length).trim().split(/[ \t]+/)[0];
  if (soft === undefined || !/^[0-9]+$/.test(soft)) return null;
  const bytes = Number(soft);
  return Number.isSafeInteger(bytes) ? bytes : null;
}

export function describeEngineHost(): CodeLldbEngineHost {
  if (cached) return cached;
  if (process.platform === 'linux') {
    let stackLimitBytes: number | null = null;
    try {
      stackLimitBytes = parseLinuxStackLimit(readFileSync('/proc/self/limits', 'utf8'));
    } catch {
      stackLimitBytes = null;
    }
    cached = { platform: process.platform, arch: process.arch, stackLimitBytes };
  } else if (process.platform === 'win32') {
    // The main thread's stack size is the binary's (its PE header), not the process's.
    cached = { platform: process.platform, arch: process.arch };
  } else {
    // macOS and the rest: the limit is not read, and no limit is measured there.
    cached = { platform: process.platform, arch: process.arch, stackLimitBytes: null };
  }
  return cached;
}
