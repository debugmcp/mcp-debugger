import { expect } from 'vitest';
import { hasInspectorSocketCrashFix } from './node-inspector-version.js';

const WINDOWS_ACCESS_VIOLATION = 0xC0000005;
const WINDOWS_CRASH_EXIT_CODES = [WINDOWS_ACCESS_VIOLATION, WINDOWS_ACCESS_VIOLATION | 0];
// These statuses match native faults, including arm64 traps. They cannot prove
// where a signal originated; SIGKILL, SIGTERM and SIGINT do not pass.
const ENGINE_CRASH_SIGNAL = /^(SIGSEGV|SIGBUS|SIGABRT|SIGILL|SIGTRAP)$/;
// The fixtures share this prefix; parent.js and parent_two.js also name a PID.
const CHILD_EXIT_LINE = /^parent child exit (-?\d+|null)(?: \((\d+)\))?(?: signal (SIG[A-Z0-9]+))?\r?$/gm;

interface ReleasedForkObservation {
  output: string;
  /** The launch/wait exit code, or the harness's attached-parent exit code. */
  exitCode: number | null | undefined;
  /** Select the released fork when parent_two.js also reports its sibling. */
  childPid?: number;
  /** parent_two.js uses Math.max(0, ...codes); the caller checks its other fork exited 0. */
  parentExitMode?: 'forward' | 'maximum';
  nodeVersion?: string;
  platform?: NodeJS.Platform;
}

function assertDetachCrash(code: number | null, signal: string | null, nodeVersion: string, platform: NodeJS.Platform, details: string): void {
  expect(hasInspectorSocketCrashFix(nodeVersion), `${details} on fixed Node ${nodeVersion}`).toBe(false);
  const engineCrash = platform === 'win32'
    ? code !== null && WINDOWS_CRASH_EXIT_CODES.includes(code) && signal === null
    : code === null && signal !== null && ENGINE_CRASH_SIGNAL.test(signal);
  expect(engineCrash, `${details}: not an engine crash status`).toBe(true);
}

/** Issue #1557. Only call after release. A refused connection alone never establishes a crash. */
export function releasedTargetServingOrEngineCrashed({
  exit, inspectPort, listening, httpAnswer, probeError, inspector, nodeVersion = process.version, platform = process.platform
}: {
  exit?: { code: number | null; signal: NodeJS.Signals | null; at?: string };
  probeError?: string;
  inspector?: { actual: string | undefined; expected: string; at?: string };
  inspectPort: number;
  listening: boolean;
  httpAnswer: string;
  nodeVersion?: string;
  platform?: NodeJS.Platform;
}): 'serving' | 'engine-crash' {
  const evidence = JSON.stringify({ exit: exit ?? null, tcp: listening ? 'connected' : probeError, httpAnswer, answerAt: inspector?.at });
  // Keep the exact tool answer mandatory even on a Node susceptible to a detach crash.
  if (inspector) expect(inspector.actual, evidence).toBe(inspector.expected);
  if (exit) {
    const details = `target exited (code=${exit.code}, signal=${exit.signal})`;
    assertDetachCrash(exit.code, exit.signal, nodeVersion, platform, `${evidence} ${details}`);
    console.warn(`[released target] Node ${nodeVersion} lacks nodejs/node#64209: engine crashed on detach, ${details} ${evidence}`);
    return 'engine-crash';
  }
  expect(listening, `target still alive, 127.0.0.1:${inspectPort} no longer listens ${evidence}`).toBe(true);
  expect(httpAnswer, 'target still alive, inspector listening, HTTP /work failed').toMatch(/^work done:/);
  return 'serving';
}

/**
 * Issue #1119: nodejs/node#64209 fixes an inspector write to a socket closed by
 * detach (Node 24 from 24.19.0, Node 26 from 26.5.0, and 27+). On older Node,
 * accept a native crash status only with matching fixture output and parent
 * exit code. Windows can report the same 0xC0000005 status unsigned or signed;
 * a signal gives the fork a null code, which these parents map to 1.
 */
export function releasedForkRanOrEngineCrashed({
  output, exitCode, childPid, parentExitMode = 'forward',
  nodeVersion = process.version, platform = process.platform
}: ReleasedForkObservation): 'ran' | 'engine-crash' {
  const exits = [...output.matchAll(CHILD_EXIT_LINE)].filter((match) =>
    childPid === undefined || Number(match[2]) === childPid
  );
  expect(exits, output).toHaveLength(1);
  const [, codeText, , signal] = exits[0];
  const code = codeText === 'null' ? null : Number(codeText);
  const ran = code === 0 && signal === undefined;
  if (ran) {
    expect(output, output).toMatch(/^child done 3\r?$/m);
  } else {
    assertDetachCrash(code, signal ?? null, nodeVersion, platform, output);
  }

  const forwardedCode = code ?? 1;
  const parentCode = parentExitMode === 'maximum' ? Math.max(0, forwardedCode) : forwardedCode;
  const expectedCodes = platform === 'win32' && WINDOWS_CRASH_EXIT_CODES.includes(parentCode)
    ? WINDOWS_CRASH_EXIT_CODES : [parentCode];
  expect(expectedCodes, `parent exit code ${exitCode} disagrees with its fork: ${output}`).toContain(exitCode);
  if (parentExitMode === 'maximum') {
    expect(output, output).toMatch(new RegExp(`^parent done ${parentCode}\\r?$`, 'm'));
  }
  if (!ran) {
    console.warn(`[released fork] Node ${nodeVersion} lacks nodejs/node#64209: native crash status after detach (parent exitCode=${exitCode})`);
  }
  return ran ? 'ran' : 'engine-crash';
}

/**
 * Assert a root-close outcome for a parent that forwards its released fork's
 * exit code (`process.exit(code ?? 1)`): on fixed Node no exit may be observed;
 * on an affected Node either no exit or the #1119 detach crash exit code alone
 * (issue #1543).
 */
export function assertParentCloseWithoutOrWithEngineCrashExit({
  processEnded, exitCode, nodeVersion = process.version, platform = process.platform
}: {
  processEnded?: boolean;
  exitCode?: number;
  nodeVersion?: string;
  platform?: NodeJS.Platform;
}): void {
  const details = JSON.stringify({ processEnded, exitCode, nodeVersion, platform });
  if (hasInspectorSocketCrashFix(nodeVersion) || processEnded === undefined) {
    expect(processEnded, details).toBeUndefined();
    expect(exitCode, details).toBeUndefined();
    return;
  }
  expect(processEnded, details).toBe(true);
  const expectedCodes = platform === 'win32' ? WINDOWS_CRASH_EXIT_CODES : [1];
  expect(expectedCodes, details).toContain(exitCode);
}
