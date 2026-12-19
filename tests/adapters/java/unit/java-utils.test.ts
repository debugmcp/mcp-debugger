import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawn } from 'child_process';
import { EventEmitter } from 'events';
import path from 'path';
import {
  findJavaExecutable,
  findJavaWithVersion,
  getJavaVersion,
  getJavaSearchPaths
} from '@debugmcp/adapter-java';

vi.mock('child_process', async (importOriginal: any) => {
  const actual = await importOriginal();
  return {
    ...(actual as any),
    spawn: vi.fn()
  };
});

// `java` on PATH is looked up by the shared package's findProgramOnPath, and the answer is the file
// found: a bare name handed to a program start is looked for in the working directory first
// on Windows.
const { mockFindOnPath } = vi.hoisted(() => ({ mockFindOnPath: vi.fn<(name: string) => string | undefined>() }));
vi.mock('@debugmcp/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@debugmcp/shared')>()),
  findProgramOnPath: mockFindOnPath
}));
const JAVA_ON_PATH = path.resolve(path.sep, 'usr', 'bin', 'java');

const mockSpawn = vi.mocked(spawn);

describe('java-utils', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default: PATH has no java
    mockFindOnPath.mockReset();
    mockFindOnPath.mockReturnValue(undefined);
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  describe('findJavaExecutable', () => {
    it('should return preferred path when it validates', async () => {
      mockSpawn.mockImplementation(() => {
        const proc = new EventEmitter() as any;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        process.nextTick(() => {
          proc.stderr.emit('data', Buffer.from('openjdk version "17.0.1"\n'));
          proc.emit('exit', 0); proc.emit('close', 0);
        });
        return proc;
      });

      const result = await findJavaExecutable('/custom/java');
      expect(result).toBe('/custom/java');
    });

    it('should throw when preferred path is invalid', async () => {
      mockSpawn.mockImplementation(() => {
        const proc = new EventEmitter() as any;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        process.nextTick(() => proc.emit('error', new Error('ENOENT')));
        return proc;
      });

      await expect(findJavaExecutable('/nonexistent/java'))
        .rejects.toThrow('not valid');
    });

    it('should use JAVA_HOME when set', async () => {
      const testJdkPath = path.join(path.sep, 'test', 'jdk');
      vi.stubEnv('JAVA_HOME', testJdkPath);

      mockSpawn.mockImplementation((_cmd) => {
        const proc = new EventEmitter() as any;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        process.nextTick(() => {
          proc.stderr.emit('data', Buffer.from('openjdk version "17.0.1"\n'));
          proc.emit('exit', 0); proc.emit('close', 0);
        });
        return proc;
      });

      const result = await findJavaExecutable();
      // Normalize both paths for comparison (handles / vs \ on different platforms)
      expect(result.split(path.sep).join('/')).toContain('test/jdk');
    });

    it('should fall back to PATH java', async () => {
      vi.stubEnv('JAVA_HOME', undefined);
      mockFindOnPath.mockReturnValue(JAVA_ON_PATH);

      mockSpawn.mockImplementation((cmd) => {
        const proc = new EventEmitter() as any;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        process.nextTick(() => {
          if (cmd === JAVA_ON_PATH) {
            proc.stderr.emit('data', Buffer.from('openjdk version "17.0.1"\n'));
            proc.emit('exit', 0); proc.emit('close', 0);
          } else {
            proc.emit('error', new Error('ENOENT'));
          }
        });
        return proc;
      });

      const result = await findJavaExecutable();
      expect(result).toBe(JAVA_ON_PATH);
    });

    it('should throw when java not found anywhere', async () => {
      vi.stubEnv('JAVA_HOME', undefined);

      mockSpawn.mockImplementation(() => {
        const proc = new EventEmitter() as any;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        process.nextTick(() => proc.emit('error', new Error('ENOENT')));
        return proc;
      });

      await expect(findJavaExecutable()).rejects.toThrow('Java not found');
    });
  });

  // Issue #969: the factory's probe used to start one JVM to validate the
  // executable and a second for the same `java -version` to read the version.
  describe('findJavaWithVersion', () => {
    it('validates the executable and reads its version from one java -version', async () => {
      vi.stubEnv('JAVA_HOME', '');
      mockFindOnPath.mockReturnValue(JAVA_ON_PATH);
      mockSpawn.mockImplementation(() => {
        const proc = new EventEmitter() as any;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        process.nextTick(() => {
          proc.emit('exit', 0);
          proc.stderr.emit('data', Buffer.from('openjdk version "21.0.10" 2026-01-20\n'));
          proc.emit('close', 0);
        });
        return proc;
      });

      await expect(findJavaWithVersion()).resolves.toEqual({ path: JAVA_ON_PATH, version: '21.0.10' });
      expect(mockSpawn).toHaveBeenCalledTimes(1);
      expect(mockSpawn.mock.calls[0].slice(0, 2)).toEqual([JAVA_ON_PATH, ['-version']]);
    });

    it('rejects as findJavaExecutable does when nothing answers', async () => {
      vi.stubEnv('JAVA_HOME', '');
      mockSpawn.mockImplementation(() => {
        const proc = new EventEmitter() as any;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        process.nextTick(() => proc.emit('error', new Error('ENOENT')));
        return proc;
      });

      await expect(findJavaWithVersion()).rejects.toThrow('Java not found');
    });
  });

  describe('getJavaVersion', () => {
    it('should parse standard version string from stderr', async () => {
      mockSpawn.mockImplementation(() => {
        const proc = new EventEmitter() as any;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        process.nextTick(() => {
          proc.stderr.emit('data', Buffer.from('openjdk version "17.0.1" 2021-10-19\nOpenJDK Runtime Environment\n'));
          proc.emit('exit', 0); proc.emit('close', 0);
        });
        return proc;
      });

      const version = await getJavaVersion('java');
      expect(version).toBe('17.0.1');
    });

    it('should parse legacy version format', async () => {
      mockSpawn.mockImplementation(() => {
        const proc = new EventEmitter() as any;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        process.nextTick(() => {
          proc.stderr.emit('data', Buffer.from('java version "1.8.0_301"\n'));
          proc.emit('exit', 0); proc.emit('close', 0);
        });
        return proc;
      });

      const version = await getJavaVersion('java');
      expect(version).toBe('1.8.0_301');
    });

    it('should return null on spawn error', async () => {
      mockSpawn.mockImplementation(() => {
        const proc = new EventEmitter() as any;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        process.nextTick(() => proc.emit('error', new Error('spawn failed')));
        return proc;
      });

      const version = await getJavaVersion('java');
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

      const version = await getJavaVersion('java');
      expect(version).toBeNull();
    });

    it("still sees stderr that arrives between 'exit' and 'close' (stdio drain race)", async () => {
      mockSpawn.mockImplementation(() => {
        const proc = new EventEmitter() as any;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        process.nextTick(() => {
          proc.emit('exit', 0);
          proc.stderr.emit('data', Buffer.from('openjdk version "21.0.6"\n'));
          proc.emit('close', 0);
        });
        return proc;
      });

      const version = await getJavaVersion('java');
      expect(version).toBe('21.0.6');
    });
  });

  describe('getJavaSearchPaths', () => {
    it('should return platform-specific paths', () => {
      const paths = getJavaSearchPaths();
      expect(Array.isArray(paths)).toBe(true);
      expect(paths.length).toBeGreaterThan(0);
    });

    it('should include JAVA_HOME/bin when set', () => {
      const customJdkPath = path.join(path.sep, 'custom', 'jdk');
      vi.stubEnv('JAVA_HOME', customJdkPath);

      const paths = getJavaSearchPaths();
      // Normalize path for comparison (handles / vs \ on different platforms)
      expect(paths[0].split(path.sep).join('/')).toContain('custom/jdk/bin');
    });

    it('should include PATH entries', () => {
      const paths = getJavaSearchPaths();
      // PATH entries are always appended
      if (process.env.PATH) {
        // Use platform-appropriate PATH separator (: on Unix, ; on Windows)
        const pathSeparator = process.platform === 'win32' ? ';' : ':';
        const pathEntries = process.env.PATH.split(pathSeparator);
        // At least some PATH entries should be in the search paths
        expect(paths.some(p => pathEntries.includes(p))).toBe(true);
      }
    });
  });
});
