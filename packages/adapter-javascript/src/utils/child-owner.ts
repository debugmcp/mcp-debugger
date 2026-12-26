import { readFile } from 'node:fs/promises';
import { endianness } from 'node:os';
import { isLoopbackHost } from '@debugmcp/shared';

interface Endpoint {
  host: string;
  port?: number;
  pid?: number;
  websocketAddress?: unknown;
}

type BlockedOwner = { uid: number; serverUid: number } & ({ pid: number } | { listener: string });

// Linux prints addresses in native-endian 32-bit words, including in tcp6.
function procAddress(host: string): string {
  const buffer = Buffer.alloc(host.includes(':') ? 16 : 4);
  if (host === '::1') {
    buffer[15] = 1;
  } else {
    if (buffer.length === 16) buffer.writeUInt16BE(0xffff, 10); // IPv4-mapped
    buffer.set(host.replace(/^::ffff:/, '').split('.').map(Number), buffer.length - 4);
  }
  if (endianness() === 'LE') buffer.swap32();
  return buffer.toString('hex').toUpperCase();
}

async function listenerUid(host: string, port: number): Promise<number | undefined> {
  const owners = new Set<number>();
  const localhost = host === 'localhost';
  const ipv6 = host.includes(':');
  const tables = localhost ? ['tcp', 'tcp6'] : [ipv6 ? 'tcp6' : 'tcp'];
  for (const table of tables) {
    const v6 = table === 'tcp6';
    const address = localhost ? (v6 ? '::1' : '127.0.0.1') : host;
    const exact = procAddress(address);
    const wildcard = '0'.repeat(exact.length);
    const body = await readFile('/proc/net/' + table, 'utf8');
    for (const line of body.split('\n')) {
      const fields = line.trim().split(/\s+/);
      if (fields[3] !== '0A') continue; // TCP_LISTEN
      const [ip, hex] = fields[1].toUpperCase().split(':');
      if ((ip !== exact && ip !== wildcard) || Number('0x' + hex) !== port) continue;
      if (!/^\d+$/.test(fields[7])) return undefined;
      owners.add(Number(fields[7]));
    }
  }
  // Multiple listeners (including localhost across families) must agree.
  return owners.size === 1 ? owners.values().next().value : undefined;
}

/** Only local kernel evidence. Even a paused target must never receive a probe. */
export async function probeChildOwner(endpoint: Endpoint): Promise<BlockedOwner | undefined> {
  if (process.platform !== 'linux' || !process.geteuid) return undefined;
  try {
    if (!(process.umask() & 0o020)) return undefined; // A shared group may connect.
    const serverUid = process.geteuid();
    const { pid, websocketAddress } = endpoint;
    let { host, port } = endpoint;
    let uid: number | undefined;
    let source: { pid: number } | { listener: string };
    if (typeof websocketAddress === 'string' && websocketAddress) {
      const url = new URL(websocketAddress);
      if (url.protocol !== 'ws:' && url.protocol !== 'wss:') return undefined;
      host = url.hostname;
      port = Number(url.port || (url.protocol === 'ws:' ? 80 : 443));
    }
    if (pid !== undefined && !websocketAddress) {
      if (!isLoopbackHost(host) || !Number.isSafeInteger(pid) || pid <= 0) return undefined;
      const status = await readFile(`/proc/${pid}/status`, 'utf8');
      const match = /^Uid:[ \t]+\d+[ \t]+(\d+)\b/m.exec(status);
      uid = match ? Number(match[1]) : undefined;
      source = { pid };
    } else {
      if (!port || !isLoopbackHost(host)) return undefined;
      host = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
      uid = await listenerUid(host, port);
      source = { listener: (host.includes(':') ? '[' + host + ']' : host) + ':' + port };
    }
    if (uid === undefined || uid === 0 || uid === serverUid) return undefined;
    return { ...source, uid, serverUid };
  } catch {
    return undefined;
  }
}
