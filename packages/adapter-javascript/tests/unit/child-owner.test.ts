import { afterEach, describe, expect, it, vi } from 'vitest';
import { probeChildOwner } from '../../src/utils/child-owner.js';

const { readFile, inspectorValue, probeInspector } = vi.hoisted(() => ({
  readFile: vi.fn(), inspectorValue: vi.fn(), probeInspector: vi.fn()
}));
vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(), readFile
}));
vi.mock('../../src/utils/inspector-activation.js', () => ({ inspectorValue, probeInspector }));

describe('child following ownership evidence (#1522)', () => {
  const endpoint = { host: '127.0.0.1', port: 9229 };
  const websocketAddress = 'ws://127.0.0.1:9229/id';

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  function linux() {
    vi.stubGlobal('process', { ...process, platform: 'linux', geteuid: () => 42 });
    readFile.mockImplementation(async (path: string) => {
      if (path === '/proc/123/status') return 'Uid:\t42\t77\t77\t77\n';
      if (path === '/proc/sys/kernel/random/boot_id') return 'local';
      throw new Error('unreadable');
    });
    probeInspector.mockResolvedValue({ status: 'inspector', targets: [{ webSocketDebuggerUrl: websocketAddress }] });
  }

  it('checks a PID by effective UID without opening an inspector', async () => {
    linux();
    expect(await probeChildOwner({ ...endpoint, pid: 123 })).toBe('different');
    expect(await probeChildOwner({ ...endpoint, pid: 456 })).toBe('unknown');
    expect(probeInspector).not.toHaveBeenCalled();
  });

  it('requires corroboration for a port even when the inspector PID exists locally', async () => {
    linux();
    inspectorValue.mockResolvedValueOnce([123, 77, 'local']).mockResolvedValueOnce([123, 77, 'forwarded'])
      .mockResolvedValueOnce([123, 42, 'local']);
    expect(await probeChildOwner(endpoint)).toBe('different');
    expect(inspectorValue).toHaveBeenCalledWith(websocketAddress, expect.stringContaining('process.geteuid()'));
    expect(await probeChildOwner(endpoint)).toBe('unknown');
    expect(await probeChildOwner({ ...endpoint, websocketAddress })).toBe('unknown');
    expect(await probeChildOwner(endpoint)).toBe('unknown');
  });

  it('does not query remote hosts or follow discovery redirects', async () => {
    linux();
    expect(await probeChildOwner({ ...endpoint, host: 'remote' })).toBe('unknown');
    expect(probeInspector).not.toHaveBeenCalled();
    probeInspector.mockResolvedValue({ status: 'inspector', targets: [{ webSocketDebuggerUrl: 'ws://remote:9229/id' }] });
    expect(await probeChildOwner(endpoint)).toBe('unknown');
    expect(inspectorValue).not.toHaveBeenCalled();
  });
});
