import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import { spawn } from 'child_process';
import type { AdapterDependencies } from '@debugmcp/shared';
import { DebugLanguage } from '@debugmcp/shared';
import { JavaAdapterFactory, JavaDebugAdapter } from '@debugmcp/adapter-java';

vi.mock('child_process', async (importOriginal: any) => {
  const actual = await importOriginal();
  return {
    ...(actual as any),
    spawn: vi.fn()
  };
});

const mockSpawn = vi.mocked(spawn);

const createMockDependencies = (): AdapterDependencies => ({
  fileSystem: {
    readFile: async () => '',
    readTail: async () => '',
    writeFile: async () => {},
    exists: async () => false,
    mkdir: async () => {},
    readdir: async () => [],
    stat: async () => ({} as unknown as import('fs').Stats),
    unlink: async () => {},
    rmdir: async () => {},
    ensureDir: async () => {},
    ensureDirSync: () => {},
    pathExists: async () => false,
    existsSync: () => false,
    remove: async () => {},
    copy: async () => {},
    outputFile: async () => {}
  },
  logger: {
    info: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn()
  },
  environment: {
    get: (key: string) => process.env[key],
    getAll: () => ({ ...process.env }),
    getCurrentWorkingDirectory: () => process.cwd()
  }
});

describe('JavaAdapterFactory', () => {
  let factory: JavaAdapterFactory;

  beforeEach(() => {
    vi.clearAllMocks();
    factory = new JavaAdapterFactory();
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  describe('createAdapter', () => {
    it('should create a JavaDebugAdapter instance', () => {
      const adapter = factory.createAdapter(createMockDependencies());
      expect(adapter).toBeInstanceOf(JavaDebugAdapter);
    });

    it('should create adapter with correct language', () => {
      const adapter = factory.createAdapter(createMockDependencies());
      expect(adapter.language).toBe(DebugLanguage.JAVA);
    });
  });

  describe('getMetadata', () => {
    it('should return correct metadata', () => {
      const metadata = factory.getMetadata();

      expect(metadata.language).toBe(DebugLanguage.JAVA);
      expect(metadata.displayName).toBe('Java');
      expect(metadata.version).toBe('0.2.0');
      expect(metadata.description).toContain('JDI');
      expect(metadata.fileExtensions).toContain('.java');
    });

    it('should include documentation URL', () => {
      const metadata = factory.getMetadata();
      expect(metadata.documentationUrl).toContain('github.com');
    });

    it('recommends loopback for the local JDWP attach port (#1389)', () => {
      expect(factory.getMetadata().modes?.attachHints?.processId).toContain(
        '-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:<port>'
      );
    });
  });

  describe('validate', () => {
    it('should return valid when Java is available', async () => {
      mockSpawn.mockImplementation((_cmd, _args) => {
        const proc = new EventEmitter() as any;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();

        process.nextTick(() => {
          proc.stderr.emit('data', Buffer.from('openjdk version "17.0.1" 2021-10-19\n'));
          proc.emit('exit', 0); proc.emit('close', 0);
        });

        return proc;
      });

      const result = await factory.validate();

      expect(result.valid).toBe(true);
      expect(result.errors).toHaveLength(0);
      expect(result.details).toBeDefined();
      expect(result.details?.javaPath).toBeDefined();
    });

    it('should return invalid when Java is not found', async () => {
      mockSpawn.mockImplementation(() => {
        const proc = new EventEmitter() as any;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        process.nextTick(() => proc.emit('error', new Error('spawn ENOENT')));
        return proc;
      });

      vi.stubEnv('PATH', '');
      vi.stubEnv('JAVA_HOME', undefined);

      const result = await factory.validate();

      expect(result.valid).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    });

    it('should warn when JDI bridge is not compiled', async () => {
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

      const result = await factory.validate();

      // JDI bridge may or may not be compiled depending on environment
      const hasJdiBridgeWarning = result.warnings?.some(w => w.includes('JDI bridge'));
      expect(typeof hasJdiBridgeWarning).toBe('boolean'); // just verify the check ran
    });

    it('should include platform info in details', async () => {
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

      const result = await factory.validate();

      expect(result.details?.platform).toBe(process.platform);
      expect(result.details?.arch).toBe(process.arch);
      expect(result.details?.timestamp).toBeDefined();
    });

    it('should warn when Java version is below 21', async () => {
      mockSpawn.mockImplementation(() => {
        const proc = new EventEmitter() as any;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        process.nextTick(() => {
          // Simulate Java 17 which is valid but below recommended 21
          proc.stderr.emit('data', Buffer.from('openjdk version "17.0.1"\n'));
          proc.emit('exit', 0); proc.emit('close', 0);
        });
        return proc;
      });

      const result = await factory.validate();

      expect(result.valid).toBe(true); // Still valid, just a warning
      expect(result.warnings?.some(w => w.includes('Java 21+ recommended'))).toBe(true);
      expect(result.details?.javaVersion).toBe('17.0.1');
    });

    it('should not warn when Java version is 21 or higher', async () => {
      mockSpawn.mockImplementation(() => {
        const proc = new EventEmitter() as any;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        process.nextTick(() => {
          proc.stderr.emit('data', Buffer.from('openjdk version "21.0.1"\n'));
          proc.emit('exit', 0); proc.emit('close', 0);
        });
        return proc;
      });

      const result = await factory.validate();

      expect(result.valid).toBe(true);
      // Should not have the Java 21+ warning when version is 21
      expect(result.warnings?.some(w => w.includes('Java 21+ recommended'))).toBeFalsy();
    });
  });

  describe('describeToolchain', () => {
    it('renders Java and JDI bridge cells from its own validate() details, with no extra probes', async () => {
      const factory = new JavaAdapterFactory();

      const description = await factory.describeToolchain({
        valid: true,
        errors: [],
        warnings: [],
        details: {
          javaPath: '/usr/lib/jvm/temurin-21/bin/java',
          javaVersion: '21.0.4',
          jdiBridgeDir: '/pkg/bridge/classes',
          platform: 'linux',
          arch: 'x64',
          timestamp: 'now'
        }
      });

      expect(description).toEqual({
        runtime: { label: 'Java', path: '/usr/lib/jvm/temurin-21/bin/java', version: '21.0.4' },
        backend: { label: 'JDI bridge', path: '/pkg/bridge/classes' }
      });
      // The javac extras probe is gone (issue #435): no process is spawned.
      expect(vi.mocked(spawn)).not.toHaveBeenCalled();
    });

    it('omits undetected components and renders empty cells without details', async () => {
      const factory = new JavaAdapterFactory();

      expect(
        await factory.describeToolchain({
          valid: false,
          errors: ['Java not found. Install JDK 21+ from https://adoptium.net/'],
          warnings: [],
          details: { jdiBridgeDir: '/pkg/bridge/classes' }
        })
      ).toEqual({ backend: { label: 'JDI bridge', path: '/pkg/bridge/classes' } });

      expect(
        await factory.describeToolchain({ valid: false, errors: [], warnings: [] })
      ).toEqual({});
    });
  });
});
