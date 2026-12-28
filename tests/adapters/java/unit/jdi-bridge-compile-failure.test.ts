/**
 * Issue #1540: when the Java JDI bridge cannot be compiled at first use,
 * buildAdapterCommand (start_debugging / attach_to_process) and
 * validate()/validateEnvironment() (`mcp-debugger doctor`) must:
 *   1. state what failed in the first sentence;
 *   2. carry javac's own diagnostics (bounded and secret-redacted);
 *   3. name the directory it tried to write;
 *   4. give a next step usable from an installed package (never a repo-only
 *      `pnpm --filter ... build:adapter` command).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import path from 'path';
import type { AdapterDependencies } from '@debugmcp/shared';

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    existsSync: vi.fn(),
    mkdirSync: vi.fn(),
    statSync: vi.fn(),
    readFileSync: vi.fn(),
    writeFileSync: vi.fn()
  };
});

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    execFileSync: vi.fn(),
    spawn: vi.fn()
  };
});

const { mockFindOnPath } = vi.hoisted(() => ({
  mockFindOnPath: vi.fn<(name: string) => string | undefined>()
}));
vi.mock('@debugmcp/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@debugmcp/shared')>()),
  findProgramOnPath: mockFindOnPath
}));

import { existsSync, mkdirSync, statSync, readFileSync } from 'fs';
import { execFileSync, spawn } from 'child_process';
import {
  ensureJdiBridge,
  resetLastJdiBridgeFailure,
  JavaDebugAdapter,
  JavaAdapterFactory
} from '@debugmcp/adapter-java';

const mockExistsSync = vi.mocked(existsSync);
const mockMkdirSync = vi.mocked(mkdirSync);
const mockStatSync = vi.mocked(statSync);
const mockReadFileSync = vi.mocked(readFileSync);
const mockExecFileSync = vi.mocked(execFileSync);
const mockSpawn = vi.mocked(spawn);

const FAKE_JAVA_HOME = path.resolve(path.sep, 'opt', 'jdk');
const FAKE_JAVAC = path.join(FAKE_JAVA_HOME, 'bin', process.platform === 'win32' ? 'javac.exe' : 'javac');

const logger = { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() };
const deps = {
  logger,
  environment: {
    get: (k: string) => process.env[k],
    getAll: () => ({ ...process.env }),
    getCurrentWorkingDirectory: () => process.cwd()
  }
} as unknown as AdapterDependencies;

const adapterConfig = {
  sessionId: 'sess-1540',
  executablePath: 'java',
  adapterHost: '127.0.0.1',
  adapterPort: 38000,
  logDir: '/tmp/logs',
  scriptPath: '/app/Main.java',
  scriptArgs: [],
  launchConfig: {}
};

function mockJavaVersionSpawn(version = '21.0.4'): void {
  mockSpawn.mockImplementation(() => {
    const proc = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter()
    });
    process.nextTick(() => {
      proc.stderr.emit('data', Buffer.from(`openjdk version "${version}" 2024-07-16\n`));
      proc.emit('exit', 0);
      proc.emit('close', 0);
    });
    return proc as unknown as ReturnType<typeof spawn>;
  });
}

function setupSourceOnly(opts: { hasJavac?: boolean } = {}): void {
  const hasJavac = opts.hasJavac ?? true;
  mockExistsSync.mockImplementation((p) => {
    const s = String(p);
    if (s.includes('JdiDapServer.class')) return false;
    if (s.includes('JdiDapServer.java')) return true;
    if (s.includes('javac')) return hasJavac;
    return false;
  });
}

function firstSentence(text: string): string {
  const idx = text.search(/\.(?:\s|$)/);
  return idx === -1 ? text : text.slice(0, idx + 1);
}

function assertAnswerContract(message: string): void {
  const sentence1 = firstSentence(message);
  expect(sentence1).toMatch(/failed to compile the java jdi bridge/i);
  expect(sentence1).toMatch(/java[\\/]out/i);
  expect(message).not.toMatch(/pnpm\s+--filter/i);
  expect(message).not.toMatch(/build:adapter/i);
  expect(message).toMatch(/JDI_BRIDGE_DIR|JDK 21\+|reinstall/i);
}

function captureBuildAdapterError(adapter: JavaDebugAdapter): string {
  try {
    adapter.buildAdapterCommand(adapterConfig);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  throw new Error('Expected buildAdapterCommand to throw');
}

describe('JDI bridge first-use compile failures (issue #1540)', () => {
  let adapter: JavaDebugAdapter;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    resetLastJdiBridgeFailure();
    vi.stubEnv('JDI_BRIDGE_DIR', undefined);
    vi.stubEnv('JAVA_HOME', FAKE_JAVA_HOME);
    mockFindOnPath.mockReset().mockReturnValue(undefined);
    mockExistsSync.mockReturnValue(false);
    mockMkdirSync.mockImplementation(() => undefined);
    mockStatSync.mockImplementation(() => {
      throw new Error('ENOENT');
    });
    mockReadFileSync.mockImplementation(() => {
      throw new Error('ENOENT');
    });
    mockExecFileSync.mockImplementation(() => Buffer.from(''));
    mockJavaVersionSpawn('21.0.4');
    adapter = new JavaDebugAdapter(deps);
  });

  afterEach(() => {
    resetLastJdiBridgeFailure();
    vi.unstubAllEnvs();
  });

  interface FailureCase {
    name: string;
    setup: () => void;
    expectedFirstSentence: RegExp;
    expectedBody: RegExp[];
    forbiddenBody?: RegExp[];
  }

  const cases: FailureCase[] = [
    {
      name: '1. no javac / JRE only',
      setup: () => {
        vi.stubEnv('JAVA_HOME', path.resolve(path.sep, 'opt', 'jre-21'));
        setupSourceOnly({ hasJavac: false });
      },
      expectedFirstSentence: /javac not found|JRE/i,
      expectedBody: [/JDK 21\+/i, /JAVA_HOME/i, /JDI_BRIDGE_DIR/]
    },
    {
      name: '2. javac older than the bridge needs (JDK 17)',
      setup: () => {
        setupSourceOnly({ hasJavac: true });
        mockExecFileSync.mockImplementation((_cmd, args) => {
          const argv = (args ?? []) as string[];
          if (argv.includes('-version')) return 'javac 17.0.10\n';
          const err = new Error('Command failed: javac') as Error & { status: number; stderr: Buffer };
          err.status = 2;
          err.stderr = Buffer.from('error: release version 21 not supported\n');
          throw err;
        });
      },
      expectedFirstSentence: /too old|17\.0\.10/i,
      expectedBody: [/17\.0\.10/, /release version 21 not supported/, /JDK 21\+/i, /JDI_BRIDGE_DIR/]
    },
    {
      name: '3. javac exits non-zero with diagnostics (bounded & secret-redacted)',
      setup: () => {
        setupSourceOnly({ hasJavac: true });
        const noisyLines = Array.from({ length: 25 }, (_, i) => `JdiDapServer.java:${i + 1}: error: symbol_${i} not found`);
        noisyLines.push('GITHUB_TOKEN=ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD');
        noisyLines.push('JdiDapServer.java:99: error: package com.sun.jdi does not exist');
        mockExecFileSync.mockImplementation((_cmd, args) => {
          const argv = (args ?? []) as string[];
          if (argv.includes('-version')) return 'javac 21.0.4\n';
          const err = new Error('Command failed: javac') as Error & { status: number; stderr: Buffer };
          err.status = 1;
          err.stderr = Buffer.from(noisyLines.join('\n') + '\n');
          throw err;
        });
      },
      expectedFirstSentence: /javac.*exited with code 1/i,
      expectedBody: [
        /package com\.sun\.jdi does not exist/,
        /\[REDACTED/,
        /\(last \d+ of 27 lines\)/,
        /JDI_BRIDGE_DIR/
      ],
      forbiddenBody: [/ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD/]
    },
    {
      name: '4. output directory is not writable (EACCES)',
      setup: () => {
        setupSourceOnly({ hasJavac: true });
        mockMkdirSync.mockImplementation(() => {
          throw Object.assign(new Error('EACCES: permission denied, mkdir'), { code: 'EACCES' });
        });
      },
      expectedFirstSentence: /not writable.*EACCES/i,
      expectedBody: [/EACCES/, /writable/i, /JDI_BRIDGE_DIR/]
    },
    {
      name: '5. source file is missing from an installed package',
      setup: () => {
        mockExistsSync.mockReturnValue(false);
      },
      expectedFirstSentence: /JdiDapServer\.java.*not found/i,
      expectedBody: [/reinstall/i, /JDI_BRIDGE_DIR/]
    },
    {
      name: '6. compile timeout (ETIMEDOUT)',
      setup: () => {
        setupSourceOnly({ hasJavac: true });
        mockExecFileSync.mockImplementation(() => {
          throw Object.assign(new Error('spawnSync javac ETIMEDOUT'), {
            code: 'ETIMEDOUT',
            killed: true,
            signal: 'SIGTERM',
            status: null,
            stderr: Buffer.from('Compiling JdiDapServer.java...\n')
          });
        });
      },
      expectedFirstSentence: /timed out/i,
      expectedBody: [/Compiling JdiDapServer\.java/, /JDI_BRIDGE_DIR/]
    }
  ];

  it.each(cases)('buildAdapterCommand surfaces real cause and installed-package advice: $name', (tc) => {
    tc.setup();

    const status = ensureJdiBridge();
    expect(status.dir).toBeNull();
    expect(status.error).toBeDefined();

    const message = captureBuildAdapterError(adapter);
    assertAnswerContract(message);
    expect(firstSentence(message)).toMatch(tc.expectedFirstSentence);
    for (const pattern of tc.expectedBody) {
      expect(message).toMatch(pattern);
    }
    for (const forbidden of tc.forbiddenBody ?? []) {
      expect(message).not.toMatch(forbidden);
    }
    expect(message).toBe(status.error);
  });

  it('classifies javac write permission error as output_dir_not_writable and preserves javac diagnostics', () => {
    setupSourceOnly({ hasJavac: true });
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argv = (args ?? []) as string[];
      if (argv.includes('-version')) return 'javac 21.0.4\n';
      const err = new Error('Command failed: javac') as Error & { status: number; stderr: Buffer };
      err.status = 1;
      err.stderr = Buffer.from(
        'JdiDapServer.java:1: error: error while writing JdiDapServer: /pkg/java/out/JdiDapServer.class (Permission denied)\n'
      );
      throw err;
    });

    const message = captureBuildAdapterError(adapter);
    assertAnswerContract(message);
    expect(firstSentence(message)).toMatch(/not writable/i);
    expect(message).toContain('error while writing JdiDapServer');
  });

  it('bounds very long single-line javac diagnostics', () => {
    setupSourceOnly({ hasJavac: true });
    const hugeLine = 'JdiDapServer.java:1: error: ' + 'x'.repeat(5000);
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argv = (args ?? []) as string[];
      if (argv.includes('-version')) return 'javac 21.0.4\n';
      const err = new Error('Command failed: javac') as Error & { status: number; stderr: Buffer };
      err.status = 1;
      err.stderr = Buffer.from(hugeLine);
      throw err;
    });

    const message = captureBuildAdapterError(adapter);
    assertAnswerContract(message);
    expect(message.length).toBeLessThan(3500);
    expect(message).toContain('…');
  });

  it('does not retry compile on failure and writes only to <sourceDir>/out', () => {
    setupSourceOnly({ hasJavac: true });
    const compileCalls: string[][] = [];
    mockExecFileSync.mockImplementation((_cmd, args) => {
      const argv = (args ?? []) as string[];
      if (argv.includes('-version')) return 'javac 21.0.4\n';
      compileCalls.push(argv);
      const err = new Error('Command failed: javac') as Error & { status: number; stderr: Buffer };
      err.status = 1;
      err.stderr = Buffer.from('JdiDapServer.java:10: error: syntax error\n');
      throw err;
    });

    captureBuildAdapterError(adapter);
    expect(compileCalls).toHaveLength(1);
    const createdDirs = mockMkdirSync.mock.calls.map(([dir]) => String(dir));
    expect(createdDirs).toHaveLength(1);
    expect(createdDirs[0]).toMatch(/java[\\/]out$/i);
  });

  it('doctor reports actual state without speculative probes when uncompiled (names outDir and javac)', async () => {
    setupSourceOnly({ hasJavac: true });

    const factoryResult = await new JavaAdapterFactory().validate();
    const envResult = await adapter.validateEnvironment();

    const factoryWarning = factoryResult.warnings.find((w) => /JDI bridge/i.test(w));
    const envWarning = envResult.warnings.find((w) => w.code === 'JDI_BRIDGE_NOT_COMPILED');

    expect(factoryWarning).toBeDefined();
    expect(envWarning).toBeDefined();
    expect(factoryWarning).toBe(envWarning!.message);
    expect(factoryWarning).toMatch(/java[\\/]out/i);
    expect(factoryWarning).toContain(FAKE_JAVAC);
    expect(factoryWarning).toMatch(/JDI_BRIDGE_DIR/);
    expect(factoryWarning).not.toMatch(/pnpm\s+--filter|build:adapter/i);
    // No speculative javac -version probe or mkdir during doctor
    expect(mockExecFileSync).not.toHaveBeenCalled();
    expect(mockMkdirSync).not.toHaveBeenCalled();
  });

  it('doctor reports missing javac and missing source through the same formatter', async () => {
    // Missing javac (JRE only)
    setupSourceOnly({ hasJavac: false });
    const noJavacFactory = await new JavaAdapterFactory().validate();
    const noJavacEnv = await adapter.validateEnvironment();
    const noJavacWarning = noJavacFactory.warnings.find((w) => /javac not found/i.test(w));
    expect(noJavacWarning).toBeDefined();
    assertAnswerContract(noJavacWarning!);
    expect(noJavacWarning).toBe(noJavacEnv.warnings.find((w) => w.code === 'JDI_BRIDGE_NOT_COMPILED')?.message);

    // Missing source file
    mockExistsSync.mockReturnValue(false);
    const missingSrcFactory = await new JavaAdapterFactory().validate();
    const missingSrcEnv = await adapter.validateEnvironment();
    const missingSrcWarning = missingSrcFactory.warnings.find((w) => /JdiDapServer\.java.*not found/i.test(w));
    expect(missingSrcWarning).toBeDefined();
    assertAnswerContract(missingSrcWarning!);
    expect(missingSrcWarning).toBe(missingSrcEnv.warnings.find((w) => w.code === 'JDI_BRIDGE_NOT_COMPILED')?.message);
  });

  it('doctor surfaces a compile failure already observed in this process through the same formatter', async () => {
    setupSourceOnly({ hasJavac: true });
    mockMkdirSync.mockImplementation(() => {
      throw Object.assign(new Error('EACCES: permission denied, mkdir'), { code: 'EACCES' });
    });

    const launchError = captureBuildAdapterError(adapter);
    const factoryResult = await new JavaAdapterFactory().validate();
    const envResult = await adapter.validateEnvironment();

    expect(factoryResult.warnings).toContain(launchError);
    expect(envResult.warnings.find((w) => w.code === 'JDI_BRIDGE_NOT_COMPILED')?.message).toBe(launchError);
  });
});
