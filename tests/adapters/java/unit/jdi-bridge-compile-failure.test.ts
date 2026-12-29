/**
 * Issue #1540: when the Java JDI bridge cannot be compiled at first use,
 * buildAdapterCommand (start_debugging / attach_to_process) and
 * validate()/validateEnvironment() (`mcp-debugger doctor`) must state only
 * what was observed:
 *   1. first sentence states the failure and (when a compile was attempted) names outDir;
 *   2. javac diagnostics select deduped `error:` headlines (bounded & redacted before
 *      selection, falling back to the tail when there are no `error:` lines);
 *   3. next steps work from an installed package (never `pnpm --filter ... build:adapter`);
 *   4. doctor reports present state without claiming a compile happened or predicting success.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import path from 'path';
import type { AdapterDependencies } from '@debugmcp/shared';
import { formatJdiBridgeFailure } from '../../../../packages/adapter-java/src/utils/jdi-bridge-failure.js';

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

/**
 * Realistic 494-line javac output for a JDK 21 image built without `jdk.jdi`
 * (`jlink --add-modules java.base,jdk.compiler`): hundreds of `cannot find symbol`
 * blocks with the four `package com.sun.jdi* does not exist` root-cause lines
 * in the middle and `100 errors` at the end (review M-1).
 */
function buildMissingJdkJdiJavacOutput(): string {
  const lines: string[] = [];
  for (let i = 0; i < 45; i++) {
    lines.push(
      `JdiDapServer.java:${100 + i}: error: cannot find symbol`,
      `        private VirtualMachine vm_${i};`,
      '                ^',
      '  symbol:   class VirtualMachine',
      '  location: class JdiDapServer'
    );
  }
  // Root-cause lines sit in the middle (around lines 226-235)
  lines.push(
    'JdiDapServer.java:12: error: package com.sun.jdi does not exist',
    'import com.sun.jdi.*;',
    '^',
    'JdiDapServer.java:13: error: package com.sun.jdi.connect does not exist',
    'import com.sun.jdi.connect.*;',
    '^',
    'JdiDapServer.java:14: error: package com.sun.jdi.event does not exist',
    'import com.sun.jdi.event.*;',
    '^',
    'JdiDapServer.java:15: error: package com.sun.jdi.request does not exist',
    'import com.sun.jdi.request.*;',
    '^'
  );
  for (let i = 0; i < 51; i++) {
    lines.push(
      `JdiDapServer.java:${300 + i}: error: cannot find symbol`,
      `        Value val_${i} = null;`,
      '        ^',
      '  symbol:   class Value',
      '  location: class JdiDapServer'
    );
  }
  lines.push(
    '100 errors',
    'only showing the first 100 errors, of 475 total; use -Xmaxerrs if you would like to see more'
  );
  return lines.join('\n') + '\n';
}

function firstSentence(text: string): string {
  const idx = text.search(/\.(?:\s|$)/);
  return idx === -1 ? text : text.slice(0, idx + 1);
}

function assertInstalledPackageAdvice(message: string): void {
  expect(message).not.toMatch(/pnpm\s+--filter/i);
  expect(message).not.toMatch(/build:adapter/i);
  expect(message).toMatch(/JDI_BRIDGE_DIR|JDK 21\+|reinstall/i);
}

function assertCompileFailureContract(message: string, opts: { expectOutDirInFirstSentence?: boolean } = {}): void {
  const sentence1 = firstSentence(message);
  if (opts.expectOutDirInFirstSentence !== false) {
    expect(sentence1).toMatch(/failed to compile the java jdi bridge/i);
    expect(sentence1).toMatch(/java[\\/]out/i);
  }
  assertInstalledPackageAdvice(message);
}

function captureBuildAdapterError(adapter: JavaDebugAdapter): string {
  try {
    adapter.buildAdapterCommand(adapterConfig);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  throw new Error('Expected buildAdapterCommand to throw');
}

describe('javac diagnostic blocks (#1564)', () => {
  function render(...lines: string[]): string {
    return formatJdiBridgeFailure({ kind: 'javac_failed', diagnostics: lines.join('\n') });
  }

  it('does not promote echoed source containing : error: to a headline', () => {
    const message = render(
      'Bridge.java:10: error: cannot find symbol',
      '    log("JDI: error: " + missingSym);',
      '                         ^',
      '  symbol:   variable missingSym',
      '  location: class Bridge'
    );
    expect(message).not.toContain('log("JDI');
    expect(message).toContain('  symbol:   variable missingSym\n  location: class Bridge');
  });

  const missing = 'Bridge.java:5: error: cannot find symbol';
  const detail = '  symbol:   class Missing';
  const location = '  location: class Bridge';

  it('keeps the error explanation separate from a following warning', () => {
    const message = render(
      'Bridge.java:10: error: cannot find symbol',
      '        private VirtualMachine vm;',
      '                ^',
      '  symbol:   class VirtualMachine',
      location,
      'Bridge.java:20: warning: [unchecked] unchecked call to add(E) as a member of the raw type List',
      '        list.add("x");',
      '                ^',
      '  where E is a type-variable:',
      '    E extends Object declared in interface List'
    );
    expect(message).toContain('  symbol:   class VirtualMachine\n' + location);
    expect(message).not.toMatch(/warning:|list\.add|where E|E extends/);
  });

  it('excludes a column-zero import containing : error: before a caret', () => {
    const headline = 'Bridge.java:1: error: package com.example.missing does not exist';
    const message = render(headline, 'import com.example.missing.*; // note: error: missing dep', '^');
    expect(message).toContain(headline);
    expect(message).not.toContain('import com.example');
  });

  it('treats a column-zero error: label before a caret as source', () => {
    const headline = 'Bridge.java:1: error: cannot find symbol';
    const symbol = '  symbol:   method missingSym()';
    const message = render(headline, 'error: missingSym();', '       ^', symbol, location);
    expect(message).toContain([headline, symbol, location].join('\n'));
    expect(message).not.toContain('error: missingSym();');
  });

  it('keeps details that precede the source and caret', () => {
    expect(render(missing, detail, '    Missing value;', '    ^', location))
      .toContain([missing, detail, location].join('\n'));
  });

  it('excludes unindented summaries and notes after an error', () => {
    const message = render(missing, '1 error', 'Note: more information', '  unrelated detail');
    expect(message).toContain(missing);
    expect(message).not.toMatch(/1 error|Note:|unrelated detail/);
  });

  it('does not spend a detail slot on whitespace', () => {
    const reason = '  reason: unknown type';
    expect(render(missing, detail, '   ', location, reason))
      .toContain([missing, detail, location, reason].join('\n'));
  });

  it('redacts a secret on a detail line', () => {
    const message = render(missing, '  symbol:   variable API_KEY=secret', location);
    expect(message).not.toContain('API_KEY=secret');
    expect(message).toContain('[REDACTED');
    expect(message).toContain(location);
  });

  it('keeps a blank-source explanation with the second error', () => {
    const first = 'error: file not found: Extra.java';
    expect(render(first, missing, '', '^', detail, location))
      .toContain([first, missing, detail, location].join('\n'));
  });

  it('keeps the explanation after a standalone blank source line', () => {
    expect(render(missing, '', '^', detail, location)).toContain([missing, detail, location].join('\n'));
  });

  it('counts an indented : error: line toward the detail limit only', () => {
    const explanation = '  reason: error: unresolved type';
    const message = render(missing, explanation, detail, location, '  fourth detail');
    expect(message).toContain([missing, explanation, detail, location].join('\n'));
    expect(message).not.toContain('fourth detail');
  });

  it('skips an indented caret and keeps the explanation after it', () => {
    const message = render(missing, '', '    ^', detail);
    expect(message).not.toContain('^');
    expect(message).toContain(detail);
  });

  it('stops at the first headline that does not fit even if a later one fits', () => {
    const message = render('error: first'.padEnd(1900, 'x'), 'error: second'.padEnd(200, 'y'), 'error: third'.padEnd(50, 'z'));
    expect(message).toContain('(first 1 of 3 distinct errors)');
    expect(message).not.toMatch(/error: (second|third)/);
  });

  it('labels character truncation even with fewer than fifteen errors', () => {
    const errors = Array.from({ length: 5 }, (_, i) => ('error: problem ' + i).padEnd(950, 'x'));
    expect(render(...errors)).toContain('(first 2 of 5 distinct errors)');
  });

  it('keeps the beginning of an oversized first headline', () => {
    const headline = 'JdiDapServer.java:1: error: ' + 'x'.repeat(5000);
    expect(render(headline)).toContain(headline.slice(0, 2000) + '…');
  });

  it('keeps the ellipsis on the headline when only a newline fits', () => {
    const headline = missing.padEnd(1999, 'x');
    expect(render(headline, detail)).toContain(headline + '…');
  });
});

describe('JDI bridge first-use compile failures (issue #1540)', () => {
  let adapter: JavaDebugAdapter;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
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
    vi.unstubAllEnvs();
  });

  it('keeps the module hint when a localized diagnostic falls outside the tail', () => {
    const diagnostics = 'Bridge.java:1: Fehler: Paket com.sun.jdi ist nicht vorhanden\n' + 'weiterer Fehler\n'.repeat(20);
    const message = formatJdiBridgeFailure({ kind: 'javac_failed', diagnostics });
    expect(message).toContain('jdk.jdi module');
  });

  it('keeps up to three explanation lines per error but skips source and caret pairs', () => {
    const diagnostics = [
      'Bridge.java:1: error: cannot access X',
      '    X value;',
      '    ^',
      '  bad class file: X.class',
      '    class file has wrong version 67.0, should be 65.0',
      '    Please remove it.',
      '    extra detail',
      'Bridge.java:2: error: cannot find symbol',
      '  symbol: class Y'
    ].join('\r\n');
    const message = formatJdiBridgeFailure({ kind: 'javac_failed', diagnostics });
    expect(message).toContain('  bad class file: X.class\n    class file has wrong version 67.0, should be 65.0\n    Please remove it.');
    expect(message).toContain('  symbol: class Y');
    expect(message).not.toMatch(/X value;|\^|extra detail/);
  });

  it('counts only headlines that fit before the character limit', () => {
    const diagnostics = Array.from({ length: 20 }, (_, i) =>
      ('Bridge.java:' + i + ': error: problem ' + i).padEnd(950, 'x')).join('\n');
    const message = formatJdiBridgeFailure({ kind: 'javac_failed', diagnostics });
    expect(message).toContain('(first 2 of 20 distinct errors)');
    expect(message.match(/error: problem/g)).toHaveLength(2);
  });

  it('doctor reports a PATH-only search when JAVA_HOME is unset', async () => {
    vi.stubEnv('JAVA_HOME', undefined);
    setupSourceOnly({ hasJavac: false });
    const result = await new JavaAdapterFactory().validate();
    const warning = result.warnings.find((w) => /no javac was found/i.test(w));
    expect(warning).toContain('PATH (JAVA_HOME is not set)');
    expect(warning).not.toContain('JAVA_HOME/bin');
  });

  interface FailureCase {
    name: string;
    setup: () => void;
    expectOutDirInFirstSentence?: boolean;
    expectedFirstSentence: RegExp;
    expectedBody: RegExp[];
    forbiddenBody?: RegExp[];
  }

  const cases: FailureCase[] = [
    {
      name: '1. no javac / JRE only (N-1: names search locations and server restart)',
      setup: () => {
        vi.stubEnv('JAVA_HOME', path.resolve(path.sep, 'opt', 'jre-21'));
        setupSourceOnly({ hasJavac: false });
      },
      expectedFirstSentence: /javac not found.*JAVA_HOME[\\/]bin.*PATH/i,
      expectedBody: [/JDK 21\+/i, /restart the MCP server/i, /JDI_BRIDGE_DIR/]
    },
    {
      name: '2. javac older than the bridge needs (JDK 17 rejecting --release 21)',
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
      name: '3. javac without jdk.jdi (M-1: 494-line real shape keeps middle root cause; m-6 adds jdk.jdi hint)',
      setup: () => {
        setupSourceOnly({ hasJavac: true });
        const output = buildMissingJdkJdiJavacOutput();
        mockExecFileSync.mockImplementation((_cmd, args) => {
          const argv = (args ?? []) as string[];
          if (argv.includes('-version')) return 'javac 21.0.10\n';
          const err = new Error('Command failed: javac') as Error & { status: number; stderr: Buffer };
          err.status = 1;
          err.stderr = Buffer.from(output);
          throw err;
        });
      },
      expectedFirstSentence: /javac.*exited with code 1/i,
      expectedBody: [
        /package com\.sun\.jdi does not exist/,
        /package com\.sun\.jdi\.connect does not exist/,
        /jdk\.jdi module/i,
        /JDI_BRIDGE_DIR/
      ]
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
      expectedBody: [/EACCES/, /make .* writable/i, /JDI_BRIDGE_DIR/],
      forbiddenBody: [/jdk\.jdi/i]
    },
    {
      name: '5. source file is missing from an installed package (N-5: does not claim compile attempted)',
      setup: () => {
        mockExistsSync.mockReturnValue(false);
      },
      expectOutDirInFirstSentence: false,
      expectedFirstSentence: /^The JDI bridge is not compiled and its source \(JdiDapServer\.java\) was not found in the installed package \(looked in /i,
      expectedBody: [/reinstall/i, /JDI_BRIDGE_DIR/],
      forbiddenBody: [/Failed to compile/i]
    }
  ];

  it.each(cases)('buildAdapterCommand surfaces observed cause and installed-package advice: $name', (tc) => {
    tc.setup();

    const status = ensureJdiBridge();
    expect(status.dir).toBeNull();
    expect(status.error).toBeDefined();

    const message = captureBuildAdapterError(adapter);
    assertCompileFailureContract(message, { expectOutDirInFirstSentence: tc.expectOutDirInFirstSentence });
    expect(firstSentence(message)).toMatch(tc.expectedFirstSentence);
    for (const pattern of tc.expectedBody) {
      expect(message).toMatch(pattern);
    }
    for (const forbidden of tc.forbiddenBody ?? []) {
      expect(message).not.toMatch(forbidden);
    }
    expect(message).toBe(status.error);
  });

  it('M-1: redacts secrets before selecting error headlines, bounds distinct errors, and falls back to redacted tail without error: lines', () => {
    setupSourceOnly({ hasJavac: true });
    // (a) error: lines with a secret on an error line + >15 distinct error headlines
    const manyErrors = Array.from({ length: 20 }, (_, i) => `JdiDapServer.java:${i + 1}: error: distinct_problem_${i}`);
    manyErrors.splice(3, 0, 'JdiDapServer.java:99: error: bad GITHUB_TOKEN=ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD');
    mockExecFileSync.mockImplementation((_cmd, args) => {
      if (((args ?? []) as string[]).includes('-version')) return 'javac 21.0.4\n';
      const err = new Error('Command failed: javac') as Error & { status: number; stderr: Buffer };
      err.status = 1;
      err.stderr = Buffer.from(manyErrors.join('\n') + '\n');
      throw err;
    });

    const msgWithErrors = captureBuildAdapterError(adapter);
    assertCompileFailureContract(msgWithErrors);
    expect(msgWithErrors).toContain('distinct_problem_0');
    expect(msgWithErrors).toContain('[REDACTED');
    expect(msgWithErrors).not.toContain('ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD');
    expect(msgWithErrors).toMatch(/\(first 15 of \d+ distinct errors\)/);
    // m-6: no jdk.jdi hint when com.sun.jdi is not mentioned
    expect(msgWithErrors).not.toMatch(/jdk\.jdi/i);

    // (b) no error: lines at all -> falls back to bounded, redacted tail
    const plainLines = Array.from({ length: 25 }, (_, i) => `wrapper line ${i}`);
    plainLines.push('AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY');
    plainLines.push('fatal wrapper exit');
    mockExecFileSync.mockImplementation((_cmd, args) => {
      if (((args ?? []) as string[]).includes('-version')) return 'javac 21.0.4\n';
      const err = new Error('Command failed: javac') as Error & { status: number; stderr: Buffer };
      err.status = 1;
      err.stderr = Buffer.from(plainLines.join('\n') + '\n');
      throw err;
    });

    const msgFallback = captureBuildAdapterError(adapter);
    expect(msgFallback).toContain('fatal wrapper exit');
    expect(msgFallback).toContain('[REDACTED');
    expect(msgFallback).not.toContain('wJalrXUtnFEMI');
    expect(msgFallback).toMatch(/\(last 15 of 27 lines\)/);
    expect(msgFallback).not.toMatch(/jdk\.jdi/i);
  });

  it('m-1: ETIMEDOUT text in javac stderr is reported as javac_failed, never as a false timeout', () => {
    setupSourceOnly({ hasJavac: true });
    mockExecFileSync.mockImplementation((_cmd, args) => {
      if (((args ?? []) as string[]).includes('-version')) return 'javac 21.0.4\n';
      const err = new Error('Command failed: javac\nerror: Connect ETIMEDOUT while loading processor') as Error & {
        status: number;
        stderr: Buffer;
      };
      err.status = 1;
      err.stderr = Buffer.from('error: Connect ETIMEDOUT while loading annotation processor from repo\n');
      throw err;
    });

    const message = captureBuildAdapterError(adapter);
    assertCompileFailureContract(message);
    expect(firstSentence(message)).toMatch(/exited with code 1/i);
    expect(firstSentence(message)).not.toMatch(/timed out/i);
    expect(message).toContain('Connect ETIMEDOUT');
  });

  it('m-2: post-failure javac -version probe uses timeout: 5000 and falls through to javac_failed if it times out', () => {
    setupSourceOnly({ hasJavac: true });
    const versionCalls: unknown[] = [];
    mockExecFileSync.mockImplementation((_cmd, args, opts) => {
      if (((args ?? []) as string[]).includes('-version')) {
        versionCalls.push(opts);
        throw Object.assign(new Error('spawnSync javac ETIMEDOUT'), { code: 'ETIMEDOUT' });
      }
      const err = new Error('Command failed: javac') as Error & { status: number; stderr: Buffer };
      err.status = 2;
      err.stderr = Buffer.from('error: unexpected compiler failure\n');
      throw err;
    });

    const message = captureBuildAdapterError(adapter);
    assertCompileFailureContract(message);
    expect(versionCalls).toHaveLength(1);
    expect(versionCalls[0]).toMatchObject({ timeout: 5000 });
    expect(firstSentence(message)).toMatch(/exited with code 2/i);
    expect(firstSentence(message)).not.toMatch(/too old|timed out/i);
  });

  it('m-3: classifies Windows javac "error while writing" (with no suffix) as output_dir_not_writable without jdk.jdi hint', () => {
    setupSourceOnly({ hasJavac: true });
    mockExecFileSync.mockImplementation((_cmd, args) => {
      if (((args ?? []) as string[]).includes('-version')) return 'javac 21.0.10\n';
      const err = new Error('Command failed: javac') as Error & { status: number; stderr: Buffer };
      err.status = 1;
      err.stderr = Buffer.from(
        'C:\\proj\\JdiDapServer.java:47: error: error while writing FrameRef: C:\\proj\\out\\JdiDapServer$FrameRef.class\n'
      );
      throw err;
    });

    const message = captureBuildAdapterError(adapter);
    assertCompileFailureContract(message);
    expect(firstSentence(message)).toMatch(/not writable/i);
    expect(message).toContain('error while writing FrameRef');
    expect(message).not.toMatch(/jdk\.jdi/i);
  });

  it.each(['EEXIST', 'ENOTDIR'] as const)('m-4 / m-8: mkdir %s reports "exists and is not a directory" with remove/rename next step', (code) => {
    setupSourceOnly({ hasJavac: true });
    mockMkdirSync.mockImplementation(() => {
      throw Object.assign(new Error(`${code}: file already exists, mkdir`), { code });
    });

    const message = captureBuildAdapterError(adapter);
    assertCompileFailureContract(message);
    expect(firstSentence(message)).toMatch(new RegExp(`exists and is not a directory \\(${code}\\)`, 'i'));
    expect(message).toMatch(/remove or rename/i);
    expect(message).not.toMatch(/make .* writable/i);
    expect(message).toMatch(/JDI_BRIDGE_DIR/);
  });

  it('m-8: detects older javac via post-failure -version probe when javac exits non-zero with a generic error (run C2)', () => {
    setupSourceOnly({ hasJavac: true });
    mockExecFileSync.mockImplementation((_cmd, args) => {
      if (((args ?? []) as string[]).includes('-version')) return 'javac 17.0.10\n';
      const err = new Error('Command failed: javac') as Error & { status: number; stderr: Buffer };
      err.status = 2;
      err.stderr = Buffer.from('javac: generic failure\n');
      throw err;
    });

    const message = captureBuildAdapterError(adapter);
    assertCompileFailureContract(message);
    expect(firstSentence(message)).toMatch(/17\.0\.10.*too old/i);
    expect(message).toContain('javac: generic failure');
  });

  it('m-8: spawn EACCES on javac executable is javac_failed, not output_dir_not_writable', () => {
    setupSourceOnly({ hasJavac: true });
    mockExecFileSync.mockImplementation(() => {
      throw Object.assign(new Error('spawnSync javac EACCES'), { code: 'EACCES', syscall: 'spawnSync javac' });
    });

    const message = captureBuildAdapterError(adapter);
    assertCompileFailureContract(message);
    expect(firstSentence(message)).toMatch(/failed to start \(EACCES\)/i);
    expect(firstSentence(message)).not.toMatch(/not writable/i);
  });

  it('m-8: preserves javac diagnostics when they arrive on stdout only', () => {
    setupSourceOnly({ hasJavac: true });
    mockExecFileSync.mockImplementation((_cmd, args) => {
      if (((args ?? []) as string[]).includes('-version')) return 'javac 21.0.4\n';
      const err = new Error('Command failed: javac') as Error & { status: number; stdout: Buffer; stderr: Buffer };
      err.status = 1;
      err.stderr = Buffer.from('');
      err.stdout = Buffer.from('JdiDapServer.java:12: error: stdout-only diagnostic\n');
      throw err;
    });

    const message = captureBuildAdapterError(adapter);
    assertCompileFailureContract(message);
    expect(message).toContain('stdout-only diagnostic');
  });

  it('bounds very long single-line javac diagnostics', () => {
    setupSourceOnly({ hasJavac: true });
    const hugeLine = 'JdiDapServer.java:1: error: ' + 'x'.repeat(5000);
    mockExecFileSync.mockImplementation((_cmd, args) => {
      if (((args ?? []) as string[]).includes('-version')) return 'javac 21.0.4\n';
      const err = new Error('Command failed: javac') as Error & { status: number; stderr: Buffer };
      err.status = 1;
      err.stderr = Buffer.from(hugeLine);
      throw err;
    });

    const message = captureBuildAdapterError(adapter);
    assertCompileFailureContract(message);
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
    expect(compileCalls[0]).toContain('-J-Duser.language=en');
    const createdDirs = mockMkdirSync.mock.calls.map(([dir]) => String(dir));
    expect(createdDirs).toHaveLength(1);
    expect(createdDirs[0]).toMatch(/java[\\/]out$/i);
  });

  it('M-2: doctor and validateEnvironment report present state without predictions when javac is found', async () => {
    setupSourceOnly({ hasJavac: true });

    const factoryResult = await new JavaAdapterFactory().validate();
    const envResult = await adapter.validateEnvironment();

    const factoryWarning = factoryResult.warnings.find((w) => /JDI bridge/i.test(w));
    const envWarning = envResult.warnings.find((w) => w.code === 'JDI_BRIDGE_NOT_COMPILED');

    expect(factoryWarning).toBeDefined();
    expect(envWarning).toBeDefined();
    expect(factoryWarning).toBe(envWarning!.message);
    expect(factoryWarning).toMatch(/JDI bridge is not compiled; a launch will try to compile it into .*java[\\/]out with /i);
    expect(factoryWarning).toContain(FAKE_JAVAC);
    expect(factoryWarning).toContain('its version is not checked here');
    expect(factoryWarning).not.toMatch(/Failed to compile|will compile it/i);
    assertInstalledPackageAdvice(factoryWarning!);
    expect(mockExecFileSync).not.toHaveBeenCalled();
    expect(mockMkdirSync).not.toHaveBeenCalled();
  });

  it('M-2: doctor and validateEnvironment use present tense (no "Failed to compile") when javac or source is missing', async () => {
    // Missing javac (JRE only)
    setupSourceOnly({ hasJavac: false });
    const noJavacFactory = await new JavaAdapterFactory().validate();
    const noJavacEnv = await adapter.validateEnvironment();
    const noJavacWarning = noJavacFactory.warnings.find((w) => /no javac was found/i.test(w));
    expect(noJavacWarning).toBeDefined();
    expect(noJavacWarning).toContain(`no javac was found (looked in JAVA_HOME/bin (${path.join(FAKE_JAVA_HOME, 'bin')}) and PATH), so a launch cannot compile it.`);
    expect(noJavacWarning).not.toMatch(/Failed to compile/i);
    assertInstalledPackageAdvice(noJavacWarning!);
    expect(noJavacWarning).toBe(noJavacEnv.warnings.find((w) => w.code === 'JDI_BRIDGE_NOT_COMPILED')?.message);

    // Missing source file
    mockExistsSync.mockReturnValue(false);
    const missingSrcFactory = await new JavaAdapterFactory().validate();
    const missingSrcEnv = await adapter.validateEnvironment();
    const missingSrcWarning = missingSrcFactory.warnings.find((w) => /JdiDapServer\.java.*not found/i.test(w));
    expect(missingSrcWarning).toBeDefined();
    expect(missingSrcWarning).toMatch(/^JDI bridge is not compiled, and its source \(JdiDapServer\.java\) was not found in the installed package/i);
    expect(missingSrcWarning).not.toMatch(/Failed to compile/i);
    assertInstalledPackageAdvice(missingSrcWarning!);
    expect(missingSrcWarning).toBe(missingSrcEnv.warnings.find((w) => w.code === 'JDI_BRIDGE_NOT_COMPILED')?.message);
  });

  it('m-5: doctor does not remember a prior compile failure across calls (always reads current state)', async () => {
    setupSourceOnly({ hasJavac: false });
    captureBuildAdapterError(adapter);

    // Later javac becomes available at JAVA_HOME — doctor reflects current state, not stale remembered failure
    setupSourceOnly({ hasJavac: true });
    const factoryResult = await new JavaAdapterFactory().validate();
    const warning = factoryResult.warnings.find((w) => /JDI bridge/i.test(w));
    expect(warning).toMatch(/a launch will try to compile it/i);
    expect(warning).not.toMatch(/javac not found/i);
  });
});
