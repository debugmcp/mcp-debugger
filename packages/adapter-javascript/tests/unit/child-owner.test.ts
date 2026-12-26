import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JavascriptDebugAdapter } from '../../src/index.js';
import { probeChildOwner } from '../../src/utils/child-owner.js';

const { readFile, cdp } = vi.hoisted(() => ({ readFile: vi.fn(), cdp: vi.fn() }));
vi.mock('node:fs/promises', async original => ({
  ...await original<typeof import('node:fs/promises')>(), readFile
}));
vi.mock('../../src/utils/inspector-activation.js', async original => ({
  ...await original<typeof import('../../src/utils/inspector-activation.js')>(), activateInspector: cdp,
  probeInspector: cdp, pidViaInspector: cdp
}));

describe('Linux socket access before child following (#1522)', () => {
  const endpoint = { host: '127.0.0.1', port: 9229 };
  const blocked = { listener: '127.0.0.1:9229', uid: 1001, serverUid: 1000 };
  const row = (addr = '0100007F:240D', uid = 1001, state = '0A') =>
    '  1: ' + addr + ' 00000000:0000 ' + state + ' 00000000:00000000 00:00000000 00000000  ' + uid + ' 0 123';
  const tcp = '/proc/net/tcp';
  const tcp6 = '/proc/net/tcp6';
  const status = '/proc/38/status';
  const files = new Map<string, string>();
  const umask = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('process', { ...process, platform: 'linux', geteuid: () => 1000, umask });
    vi.stubGlobal('WebSocket', cdp);
    umask.mockReturnValue(0o022);
    files.set(tcp, row());
    files.set(tcp6, '');
    files.set(status, 'Name: node\nUid:\t1000\t1001\t1001\t1001\n');
    readFile.mockImplementation(async (file: string) => {
      if (!files.has(file)) throw new Error('denied');
      return files.get(file);
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    expect(cdp).not.toHaveBeenCalled();
    vi.clearAllMocks();
  });

  it('uses only the effective UID for a PID and never contacts the inspector', async () => {
    expect(await probeChildOwner({ ...endpoint, pid: 38 })).toEqual({ uid: 1001, serverUid: 1000, pid: 38 });
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(readFile).toHaveBeenCalledWith(status, 'utf8');
  });

  it('uses only the LISTEN row for this loopback endpoint, without CDP', async () => {
    files.set(tcp, [row('0100007F:240D', 1000, '01'), row('0200007F:240D', 1000), row('0100007F:240E', 1000)].join('\n'));
    expect(await probeChildOwner(endpoint)).toBeUndefined();
    files.set(tcp, files.get(tcp) + '\n' + row());
    expect(await probeChildOwner(endpoint)).toEqual(blocked);
    files.set(tcp, row() + '\n' + row(undefined, 1000));
    expect(await probeChildOwner(endpoint)).toBeUndefined();
  });

  it.each(['::1', '[::1]'])('recognizes %s in tcp6', async host => {
    files.set(tcp6, row('00000000000000000000000001000000:240D'));
    expect(await probeChildOwner({ host, port: 9229 })).toEqual({ ...blocked, listener: '[::1]:9229' });
    expect(readFile).toHaveBeenCalledWith(tcp6, 'utf8');
  });

  it('matches an IPv4-mapped loopback listener in tcp6', async () => {
    files.set(tcp6, row('0000000000000000FFFF00000100007F:240D', 1002));
    expect(await probeChildOwner({ host: '::ffff:127.0.0.1', port: 9229 }))
      .toEqual({ ...blocked, listener: '[::ffff:127.0.0.1]:9229', uid: 1002 });
  });

  it('defaults a secure WebSocket to port 443', async () => {
    files.set(tcp, row('0100007F:01BB'));
    expect(await probeChildOwner({ ...endpoint, websocketAddress: 'wss://127.0.0.1/id' }))
      .toEqual({ ...blocked, listener: '127.0.0.1:443' });
  });

  it('uses the direct WebSocket host and port even beside a PID', async () => {
    files.set(tcp6, row('00000000000000000000000001000000:240E', 1002));
    expect(await probeChildOwner({ ...endpoint, pid: 38, websocketAddress: 'ws://[::1]:9230/id' }))
      .toEqual({ ...blocked, listener: '[::1]:9230', uid: 1002 });
  });

  it.each([
    { ...endpoint, host: 'remote' }, { ...endpoint, host: 'remote', pid: 38 },
    { ...endpoint, pid: 0 }, { ...endpoint, websocketAddress: 'ws://remote:9229/id' },
    { ...endpoint, websocketAddress: 'http://127.0.0.1:9229/id' }
  ])('does not look up an invalid or remote endpoint %j', async target => {
    expect(await probeChildOwner(target)).toBeUndefined();
    expect(readFile).not.toHaveBeenCalled();
  });

  it.each(['darwin', 'win32'])('never probes on %s', async platform => {
    vi.stubGlobal('process', { ...process, platform });
    expect(await probeChildOwner(endpoint)).toBeUndefined();
    expect(readFile).not.toHaveBeenCalled();
  });

  it.each([[0, 0o022], [1000, 0o022], [1001, 0o002]])('allows uid %i with mask %i', async (uid, mask) => {
    files.set(tcp, row(undefined, uid));
    files.set(status, 'Uid: 1001 ' + uid + ' 1001 1001');
    umask.mockReturnValue(mask);
    expect(await probeChildOwner(endpoint)).toBeUndefined();
    expect(await probeChildOwner({ ...endpoint, pid: 38 })).toBeUndefined();
  });

  it.each([
    [1001, 0o022, true], [0, 0o022, false], [1001, 0o002, false],
    [1001, 0o020, false], [1001, 0o000, false], [1000, 0o022, false]
  ] as const)('guards the actual transform for uid %i with mask %i', async (uid, mask, refuse) => {
    files.set(tcp, row(undefined, uid));
    umask.mockReturnValue(mask);
    const adapter = new JavascriptDebugAdapter({ logger: { info: vi.fn() } } as any);
    const result = adapter.transformAttachConfig({ ...endpoint, request: 'attach', autoAttachChildProcesses: true } as any);
    if (refuse) await expect(result).rejects.toThrow(/listening on 127[.]0[.]0[.]1:9229 runs as uid 1001/);
    else await expect(result).resolves.toMatchObject({ autoAttachChildProcesses: true });
  });

  it('checks both localhost families and declines to choose between different owners', async () => {
    const local = { host: 'localhost', port: 9229 };
    files.set(tcp, row('00000000:240D'));
    expect(await probeChildOwner(local)).toEqual({ ...blocked, listener: 'localhost:9229' });
    files.set(tcp6, row('00000000000000000000000001000000:240D', 1000));
    expect(await probeChildOwner(local)).toBeUndefined();
  });

  it('leaves unreadable proc files unknown', async () => {
    files.clear();
    expect(await probeChildOwner(endpoint)).toBeUndefined();
    expect(await probeChildOwner({ ...endpoint, pid: 38 })).toBeUndefined();
  });
});
