import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import { spawn } from 'child_process';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'events';
import {
  findGoExecutable,
  findDelveExecutable,
  getGoVersion,
  getDelveVersion,
  checkDelveDapSupport,
  getGoSearchPaths
} from '@debugmcp/adapter-go';

vi.mock('child_process', async (importOriginal: any) => {
  const actual = await importOriginal();
  return {
    ...(actual as any),
    spawn: vi.fn()
  };
});

const mockSpawn = vi.mocked(spawn);

describe('go-utils', () => {
  // Typed to the Logger shape go-utils accepts ((message: string) => void), so
  // passing the mock into find*Executable type-checks instead of tripping the
  // tests ratchet on Mock<Procedure | Constructable>.
  type LogMethod = Mock<(message: string) => void>;
  let mockLogger: { debug: LogMethod; info: LogMethod; error: LogMethod };

  beforeEach(() => {
    vi.clearAllMocks();
    mockLogger = {
      debug: vi.fn(),
      info: vi.fn(),
      error: vi.fn()
    };
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  describe('findGoExecutable', () => {
    // Only test the current platform - cross-platform mocking of process.platform is unreliable
    describe(`on ${process.platform} platform (current)`, () => {
      const platform = process.platform;

      it('should return preferred path if it exists', async () => {
        const customPath = platform === 'win32' ? 'C:\\Go\\bin\\go.exe' : '/custom/go';
        vi.spyOn(fs.promises, 'access').mockResolvedValueOnce(undefined);

        const result = await findGoExecutable(customPath, mockLogger);
        expect(result).toBe(customPath);
        expect(mockLogger.debug).toHaveBeenCalledWith(expect.stringContaining('preferred'));
      });

      it('should find go in PATH', async () => {
        const expectedPath = platform === 'win32' ? 'C:\\Go\\bin\\go.exe' : '/usr/local/go/bin/go';
        
        vi.spyOn(fs.promises, 'access').mockImplementation(async (p) => {
          if (p === expectedPath) return undefined;
          throw new Error('Not found');
        });

        const pathEnv = platform === 'win32' ? 'C:\\Go\\bin' : '/usr/local/go/bin';
        vi.stubEnv('PATH', pathEnv);

        const result = await findGoExecutable(undefined, mockLogger);
        expect(result).toBe(expectedPath);
      });

      it('should throw error if go not found', async () => {
        vi.spyOn(fs.promises, 'access').mockRejectedValue(new Error('Not found'));
        vi.stubEnv('PATH', '');

        await expect(findGoExecutable(undefined, mockLogger))
          .rejects.toThrow('Go executable not found');
      });
    });
  });

  describe('findDelveExecutable', () => {
    // Only test the current platform - cross-platform mocking of process.platform is unreliable
    describe(`on ${process.platform} platform (current)`, () => {
      const platform = process.platform;

      it('should return preferred path if it exists', async () => {
        const customPath = platform === 'win32' ? 'C:\\Go\\bin\\dlv.exe' : '/custom/dlv';
        vi.spyOn(fs.promises, 'access').mockResolvedValueOnce(undefined);

        const result = await findDelveExecutable(customPath, mockLogger);
        expect(result).toBe(customPath);
        expect(mockLogger.debug).toHaveBeenCalledWith(expect.stringContaining('preferred'));
      });

      it('should find dlv in GOPATH/bin', async () => {
        // Use platform-appropriate home paths
        const home = platform === 'win32' 
          ? 'C:\\Users\\test' 
          : platform === 'darwin' 
            ? '/Users/test' 
            : '/home/test';
        const expectedPath = path.join(home, 'go', 'bin', platform === 'win32' ? 'dlv.exe' : 'dlv');
        
        vi.spyOn(fs.promises, 'access').mockImplementation(async (p) => {
          if (p === expectedPath) return undefined;
          throw new Error('Not found');
        });

        vi.stubEnv('HOME', home);
        vi.stubEnv('USERPROFILE', home);
        vi.stubEnv('PATH', '');
        vi.stubEnv('DLV_PATH', undefined);
        vi.stubEnv('GOPATH', undefined);
        vi.stubEnv('GOBIN', undefined);

        const result = await findDelveExecutable(undefined, mockLogger);
        expect(result).toBe(expectedPath);
      });

      it('should throw error if dlv not found', async () => {
        vi.spyOn(fs.promises, 'access').mockRejectedValue(new Error('Not found'));
        vi.stubEnv('PATH', '');
        vi.stubEnv('DLV_PATH', undefined);
        vi.stubEnv('GOPATH', undefined);
        vi.stubEnv('GOBIN', undefined);

        await expect(findDelveExecutable(undefined, mockLogger))
          .rejects.toThrow('Delve (dlv) not found');
      });

      // A relative HOME would make "the default GOPATH" a path under the working directory.
      it('asks for no relative path when HOME is not an absolute path', async () => {
        const asked: string[] = [];
        vi.spyOn(fs.promises, 'access').mockImplementation(async (p) => { asked.push(String(p)); throw new Error('Not found'); });
        vi.stubEnv('PATH', ['bin', '', '.'].join(platform === 'win32' ? ';' : ':'));
        vi.stubEnv('DLV_PATH', undefined);
        vi.stubEnv('GOPATH', undefined);
        vi.stubEnv('GOBIN', undefined);
        vi.stubEnv('HOME', 'data');
        vi.stubEnv('USERPROFILE', 'data');
        vi.stubEnv('LOCALAPPDATA', 'data');

        await expect(findDelveExecutable(undefined, mockLogger)).rejects.toThrow();
        await expect(findGoExecutable(undefined, mockLogger)).rejects.toThrow();
        expect(asked.filter(p => !/^(?:[A-Za-z]:[\\/]|\/)/.test(p))).toEqual([]);
      });

      it('honors DLV_PATH when no preferred path is given (#639)', async () => {
        const envPath = platform === 'win32' ? 'C:\\tools\\dlv.exe' : '/opt/tools/dlv';
        vi.stubEnv('DLV_PATH', envPath);
        vi.stubEnv('PATH', '');
        vi.stubEnv('GOPATH', undefined);
        vi.stubEnv('GOBIN', undefined);
        vi.spyOn(fs.promises, 'access').mockImplementation(async (p) => {
          if (p === envPath) return undefined;
          throw new Error('Not found');
        });

        const result = await findDelveExecutable(undefined, mockLogger);
        expect(result).toBe(envPath);
        expect(mockLogger.debug).toHaveBeenCalledWith(expect.stringContaining('DLV_PATH'));
      });

      it('prefers an existing preferredPath over DLV_PATH (#639)', async () => {
        const preferred = platform === 'win32' ? 'C:\\pref\\dlv.exe' : '/pref/dlv';
        vi.stubEnv('DLV_PATH', platform === 'win32' ? 'C:\\tools\\dlv.exe' : '/opt/tools/dlv');
        vi.spyOn(fs.promises, 'access').mockImplementation(async (p) => {
          if (p === preferred) return undefined;
          throw new Error('Not found');
        });

        const result = await findDelveExecutable(preferred, mockLogger);
        expect(result).toBe(preferred);
      });

      it('falls through to discovery when DLV_PATH is set but missing, like a session would (#639)', async () => {
        vi.stubEnv('DLV_PATH', platform === 'win32' ? 'C:\\gone\\dlv.exe' : '/gone/dlv');
        vi.stubEnv('PATH', '');
        vi.stubEnv('GOPATH', undefined);
        vi.stubEnv('GOBIN', undefined);
        vi.spyOn(fs.promises, 'access').mockRejectedValue(new Error('Not found'));

        await expect(findDelveExecutable(undefined, mockLogger))
          .rejects.toThrow('Delve (dlv) not found');
        expect(mockLogger.debug).toHaveBeenCalledWith(expect.stringContaining('DLV_PATH is set but not found'));
      });
    });
  });

  describe('getGoVersion', () => {
    // Issue #969: the probes read on 'exit', so output a child had not yet
    // drained when it exited was lost.
    it('reads output that arrives after the child exited', async () => {
      mockSpawn.mockImplementation(() => {
        const proc = new EventEmitter() as any;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        process.nextTick(() => {
          proc.emit('exit', 0);
          proc.stdout.emit('data', Buffer.from('go version go1.24.13 windows/amd64\n'));
          proc.emit('close', 0);
        });
        return proc;
      });

      await expect(getGoVersion('go')).resolves.toBe('1.24.13');
    });

    it('should return Go version string', async () => {
      mockSpawn.mockImplementation(() => {
        const proc = new EventEmitter() as any;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();

        process.nextTick(() => {
          proc.stdout.emit('data', Buffer.from('go version go1.21.0 darwin/arm64\n'));
          proc.emit('exit', 0);
          proc.emit('close', 0);
        });

        return proc;
      });

      const version = await getGoVersion('/usr/local/go/bin/go');
      expect(version).toBe('1.21.0');
    });

    it('should parse version with minor only', async () => {
      mockSpawn.mockImplementation(() => {
        const proc = new EventEmitter() as any;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();

        process.nextTick(() => {
          proc.stdout.emit('data', Buffer.from('go version go1.22 linux/amd64\n'));
          proc.emit('exit', 0);
          proc.emit('close', 0);
        });

        return proc;
      });

      const version = await getGoVersion('/usr/local/go/bin/go');
      expect(version).toBe('1.22');
    });

    it('should return null on spawn error', async () => {
      mockSpawn.mockImplementation(() => {
        const proc = new EventEmitter() as any;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        process.nextTick(() => proc.emit('error', new Error('spawn failed')));
        return proc;
      });

      const version = await getGoVersion('/usr/local/go/bin/go');
      expect(version).toBeNull();
    });

    it('should return null on non-zero exit code', async () => {
      mockSpawn.mockImplementation(() => {
        const proc = new EventEmitter() as any;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        process.nextTick(() => { proc.emit('exit', 1); proc.emit('close', 1); });
        return proc;
      });

      const version = await getGoVersion('/usr/local/go/bin/go');
      expect(version).toBeNull();
    });
  });

  describe('getDelveVersion', () => {
    it('should return Delve version string', async () => {
      mockSpawn.mockImplementation(() => {
        const proc = new EventEmitter() as any;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();

        process.nextTick(() => {
          proc.stdout.emit('data', Buffer.from('Delve Debugger\nVersion: 1.21.0\nBuild: ...\n'));
          proc.emit('exit', 0);
          proc.emit('close', 0);
        });

        return proc;
      });

      const version = await getDelveVersion('/home/user/go/bin/dlv');
      expect(version).toBe('1.21.0');
    });

    it('should return null on spawn error', async () => {
      mockSpawn.mockImplementation(() => {
        const proc = new EventEmitter() as any;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        process.nextTick(() => proc.emit('error', new Error('spawn failed')));
        return proc;
      });

      const version = await getDelveVersion('/home/user/go/bin/dlv');
      expect(version).toBeNull();
    });

    it('should return null on non-zero exit code', async () => {
      mockSpawn.mockImplementation(() => {
        const proc = new EventEmitter() as any;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        process.nextTick(() => { proc.emit('exit', 1); proc.emit('close', 1); });
        return proc;
      });

      const version = await getDelveVersion('/home/user/go/bin/dlv');
      expect(version).toBeNull();
    });
  });

  describe('checkDelveDapSupport', () => {
    it('should return supported=true if dlv dap --help succeeds', async () => {
      mockSpawn.mockImplementation(() => {
        const proc = new EventEmitter() as any;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        process.nextTick(() => { proc.emit('exit', 0); proc.emit('close', 0); });
        return proc;
      });

      const result = await checkDelveDapSupport('/home/user/go/bin/dlv');
      expect(result.supported).toBe(true);
    });

    it('should return supported=false if dlv dap --help fails', async () => {
      mockSpawn.mockImplementation(() => {
        const proc = new EventEmitter() as any;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        process.nextTick(() => { proc.emit('exit', 1); proc.emit('close', 1); });
        return proc;
      });

      const result = await checkDelveDapSupport('/home/user/go/bin/dlv');
      expect(result.supported).toBe(false);
    });

    it('should return supported=false with stderr on spawn error', async () => {
      mockSpawn.mockImplementation(() => {
        const proc = new EventEmitter() as any;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        process.nextTick(() => proc.emit('error', new Error('spawn failed')));
        return proc;
      });

      const result = await checkDelveDapSupport('/home/user/go/bin/dlv');
      expect(result.supported).toBe(false);
      expect(result.stderr).toBe('spawn failed');
    });

    it('redacts secret-looking lines from dlv stderr (embedded in validation errors)', async () => {
      mockSpawn.mockImplementation(() => {
        const proc = new EventEmitter() as any;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        process.nextTick(() => {
          proc.stderr.emit('data', 'GITHUB_PAT=github_pat_ABCDEFGHIJKLMNOPQRSTUV123456\nusage: dlv dap\n');
          proc.emit('exit', 1);
          proc.emit('close', 1);
        });
        return proc;
      });

      const result = await checkDelveDapSupport('/home/user/go/bin/dlv');
      expect(result.supported).toBe(false);
      expect(result.stderr).toContain('[REDACTED — line contained sensitive data]');
      expect(result.stderr).not.toContain('github_pat_ABCDEFGHIJKLMNOPQRSTUV123456');
      expect(result.stderr).toContain('usage: dlv dap');
    });

    it('caps oversized dlv stderr to the last 10 lines', async () => {
      const noise = Array.from({ length: 25 }, (_, i) => `line ${i + 1}`).join('\n');
      mockSpawn.mockImplementation(() => {
        const proc = new EventEmitter() as any;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        process.nextTick(() => {
          proc.stderr.emit('data', noise + '\n');
          proc.emit('exit', 1);
          proc.emit('close', 1);
        });
        return proc;
      });

      const result = await checkDelveDapSupport('/home/user/go/bin/dlv');
      expect(result.stderr).toContain('(last 10 of 25 lines)');
      expect(result.stderr).toContain('line 25');
      expect(result.stderr).not.toContain('line 15\n');
    });
  });

  describe('getGoSearchPaths', () => {
    describe.each(['win32', 'linux', 'darwin'])('on %s platform', (platform) => {
      beforeEach(() => {
        vi.stubGlobal('process', { ...process, platform });
      });

      afterEach(() => {
        vi.unstubAllGlobals();
      });

      it('should return platform-specific paths', () => {
        const paths = getGoSearchPaths();
        expect(Array.isArray(paths)).toBe(true);
        expect(paths.length).toBeGreaterThan(0);

        if (platform === 'win32') {
          expect(paths.some(p => p.includes('C:\\'))).toBe(true);
        } else if (platform === 'darwin') {
          expect(paths.some(p => p.includes('/usr/local/go') || p.includes('homebrew'))).toBe(true);
        } else {
          expect(paths.some(p => p.includes('/usr/'))).toBe(true);
        }
      });

      // A folder at the root of a drive (the old C:\\Go) can be changed by any account, and a
      // location under an unset home directory is a relative path: the working directory.
      it('lists no folder at the root of a drive and nothing relative', () => {
        vi.stubEnv('HOME', '');
        vi.stubEnv('USERPROFILE', '');
        vi.stubEnv('LOCALAPPDATA', '');
        vi.stubEnv('GOBIN', '');

        const paths = getGoSearchPaths();
        expect(paths).not.toContain('C:\\Go\\bin');
        expect(paths.filter(p => !/^(?:[A-Za-z]:\\|\/)/.test(p))).toEqual([]);
        expect(paths.length).toBeGreaterThan(0);
      });

      it('should include GOBIN if set', () => {
        vi.stubEnv('GOBIN', '/custom/gobin');

        const paths = getGoSearchPaths();
        expect(paths[0]).toBe('/custom/gobin');
      });
    });
  });
});
