import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { isLoopbackHost, resolveCommand } from '@debugmcp/shared';
import { inspectorValue, pidViaInspector, probeInspector } from './inspector-activation.js';

const execFileAsync = promisify(execFile);
const BOOT_ID = '/proc/sys/kernel/random/boot_id';

interface Endpoint {
  host: string;
  port?: number;
  pid?: number;
  websocketAddress?: unknown;
}

async function inspectorUrl({ host, port, websocketAddress }: Endpoint): Promise<URL | undefined> {
  if (typeof websocketAddress === 'string' && websocketAddress) {
    const url = new URL(websocketAddress);
    return isLoopbackHost(url.hostname) ? url : undefined;
  }
  if (!port || !isLoopbackHost(host)) return undefined;
  const probe = await probeInspector(host, port);
  if (probe.status !== 'inspector' || probe.targets.length !== 1) return undefined;
  const address = probe.targets[0].webSocketDebuggerUrl;
  if (!address) return undefined;
  const url = new URL(address);
  // Discovery must not redirect the probe to another endpoint.
  if (url.protocol !== 'ws:' || Number(url.port) !== port || url.hostname !== host) return undefined;
  return url;
}

async function effectiveUid(pid: number): Promise<number | undefined> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  if (process.platform === 'linux') {
    // The directory can belong to root for a non-dumpable process.
    const status = await readFile(`/proc/${pid}/status`, 'utf8');
    const match = /^Uid:[ \t]+\d+[ \t]+(\d+)/m.exec(status);
    return match ? Number(match[1]) : undefined;
  }
  const { stdout } = await execFileAsync(resolveCommand('/bin/ps'), ['-o', 'uid=', '-p', String(pid)], { timeout: 1500, windowsHide: true });
  return /^\d+$/.test(stdout.trim()) ? Number(stdout.trim()) : undefined;
}

// Loopback includes port forwards. Never look up an inspector PID locally
// without corroboration, since another machine can reuse the same number.
async function inspectorUid(url: URL): Promise<number | undefined> {
  if (process.platform === 'linux') {
    const identity = await inspectorValue(url.href,
      `[process.pid, process.geteuid(), process.getBuiltinModule('node:fs').readFileSync('${BOOT_ID}', 'utf8')]`);
    if (!Array.isArray(identity)) return undefined;
    const [pid, uid, boot] = identity;
    if (!boot || boot !== await readFile(BOOT_ID, 'utf8')) return undefined;
    return uid === await effectiveUid(pid) ? uid : undefined;
  }
  const pid = await pidViaInspector(url.href);
  if (!pid || !url.port) return undefined;
  const { stdout } = await execFileAsync(resolveCommand('/usr/sbin/lsof'),
    ['-nP', '-a', '-p', String(pid), '-iTCP:' + url.port, '-sTCP:LISTEN', '-Fp'], { timeout: 1500, windowsHide: true });
  return stdout.split('\n').includes('p' + pid) ? effectiveUid(pid) : undefined;
}

/** Failure to observe ownership leaves the explicit opt-in intact (#1522). */
export async function probeChildOwner(endpoint: Endpoint): Promise<'same' | 'different' | 'unknown'> {
  if (!process.geteuid || (process.platform !== 'linux' && process.platform !== 'darwin')) return 'unknown';
  try {
    let uid: number | undefined;
    if (endpoint.pid !== undefined && !endpoint.websocketAddress && isLoopbackHost(endpoint.host)) {
      uid = await effectiveUid(endpoint.pid);
    } else {
      const url = await inspectorUrl(endpoint);
      if (url) uid = await inspectorUid(url);
    }
    return uid === undefined ? 'unknown' : uid === process.geteuid() ? 'same' : 'different';
  } catch {
    return 'unknown';
  }
}
