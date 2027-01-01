import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import { EventEmitter } from 'node:events';
import { JsDebugAdapterPolicy } from '@debugmcp/shared';
import * as path from 'path';
import type { ILogger } from '@debugmcp/shared';

// Mocks for helper modules used by transformLaunchConfig
vi.mock('../../src/utils/config-transformer.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/utils/config-transformer.js')>(
    '../../src/utils/config-transformer.js'
  );
  return {
    ...actual,
    isESMProject: vi.fn(actual.isESMProject),
    hasTsConfigPaths: vi.fn(actual.hasTsConfigPaths),
    determineOutFiles: vi.fn(actual.determineOutFiles)
  };
});

vi.mock('../../src/utils/typescript-detector.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/utils/typescript-detector.js')>(
    '../../src/utils/typescript-detector.js'
  );
  return {
    ...actual,
    detectBinary: vi.fn(actual.detectBinary)
  };
});

import {
  isESMProject,
  hasTsConfigPaths,
  determineOutFiles
} from '../../src/utils/config-transformer.js';

import { detectBinary } from '../../src/utils/typescript-detector.js';
// The state directory is decided by the shared package over the real file system; here it is a
// fixed path that a case can make unavailable.
const { stateDirMock } = vi.hoisted(() => ({ stateDirMock: vi.fn<() => string>() }));
vi.mock('@debugmcp/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@debugmcp/shared')>()),
  privateStatePath: (...segments: string[]) => path.join(stateDirMock(), ...segments)
}));
const STATE_DIR = path.resolve('/state-of-this-account');
beforeEach(() => { stateDirMock.mockReset().mockReturnValue(STATE_DIR); });

import { JavascriptDebugAdapter } from '../../src/index.js';
import { activateInspector, type InspectorActivationOptions, type InspectorProbe } from '../../src/utils/inspector-activation.js';
import { scrubInheritedExitCodeShim } from '../../src/javascript-debug-adapter.js';

// Minimal AdapterDependencies stub for constructor
const deps = {
  logger: {
    info: () => {},
    error: () => {},
    debug: () => {},
    warn: () => {}
  }
} as unknown as import('@debugmcp/shared').AdapterDependencies;

function norm(p: unknown): string {
  return typeof p === 'string' ? p.replace(/\\+/g, '/') : '';
}

describe('JavascriptDebugAdapter.transformLaunchConfig', () => {
  let adapter: JavascriptDebugAdapter;
  let envBefore: NodeJS.ProcessEnv;

  beforeEach(() => {
    adapter = new JavascriptDebugAdapter(deps);
    vi.clearAllMocks();
    envBefore = { ...process.env };
  });

  afterEach(() => {
    // restore env
    for (const k of Object.keys(process.env)) {
      delete (process.env as Record<string, string | undefined>)[k];
    }
    for (const [k, v] of Object.entries(envBefore)) {
      (process.env as Record<string, string | undefined>)[k] = v;
    }
    vi.restoreAllMocks();
  });

  it.each([
    ['plain runner', ['node_modules', 'vitest', 'vitest.mjs'], undefined, true],
    ['pnpm runner', ['node_modules', '.pnpm', 'vitest@1', 'node_modules', 'vitest', 'vitest.mjs'], undefined, true],
    ['explicit cwd', ['node_modules', 'jest', 'bin', 'jest.js'], 'custom', false],
    ['explicit project cwd', ['node_modules', 'mocha', 'bin', 'mocha.js'], '.', false],
    ['ordinary program', ['src', 'app.js'], undefined, false],
    ['segment lookalike', ['node_modules_helper', 'app.js'], undefined, false]
  ] as const)('uses the expected cwd and notice for %s', async (_name, segments, explicit, defaulted) => {
    const root = path.resolve('/project');
    const program = path.join(root, ...segments);
    const config = { program, ...(explicit ? { cwd: path.join(root, explicit) } : {}) };
    const transformed = await adapter.transformLaunchConfig(config);

    expect(transformed.cwd).toBe(explicit ? config.cwd : defaulted ? root : path.dirname(program));
    const diagnostics = adapter.consumeLaunchConfigDiagnostics();
    expect(diagnostics.filter(diagnostic => diagnostic.key === 'runner-cwd')).toEqual(defaulted ? [
      {
        key: 'runner-cwd',
        scope: 'launch',
        message: `Working directory defaulted to ${root}, the folder containing the outermost node_modules directory. Set dapLaunchArgs.cwd to use a different working directory; if adapterLaunchConfig.cwd is present, change or remove it because it takes precedence.`
      }
    ] : []);
  });

  it.each([
    ['node_modules', 'vitest', 'vitest.mjs'],
    ['node_modules', '.pnpm', 'vitest@1', 'node_modules', 'vitest', 'vitest.mjs']
  ])('replaces only a launcher-derived cwd for an installed runner: %j', async (...segments) => {
    const root = path.resolve('/project');
    const program = path.join(root, ...segments);
    const config = { program, cwd: path.dirname(program) };
    const transformed = await adapter.transformLaunchConfig(config, { cwdProvided: false });
    expect(transformed.cwd).toBe(root);
    expect(adapter.consumeLaunchConfigDiagnostics().filter(d => d.key === 'runner-cwd')).toEqual([
      {
        key: 'runner-cwd',
        scope: 'launch',
        message: `Working directory defaulted to ${root}, the folder containing the outermost node_modules directory. Set dapLaunchArgs.cwd to use a different working directory; if adapterLaunchConfig.cwd is present, change or remove it because it takes precedence.`
      }
    ]);

    const explicit = await adapter.transformLaunchConfig(config, { cwdProvided: true });
    expect(explicit.cwd).toBe(config.cwd);
    expect(adapter.consumeLaunchConfigDiagnostics().filter(d => d.key === 'runner-cwd')).toEqual([]);
  });

  it('keeps the launcher cwd when an ordinary program has no different default', async () => {
    const config = { program: path.resolve('/project/src/app.js'), cwd: path.resolve('/project') };
    const transformed = await adapter.transformLaunchConfig(config, { cwdProvided: false });
    expect(transformed.cwd).toBe(config.cwd);
    expect(adapter.consumeLaunchConfigDiagnostics().filter(d => d.key === 'runner-cwd')).toEqual([]);
  });

  it.each([
    ['node_modules', 'pkg', 'run.js'],
    ['..', 'node_modules', 'pkg', 'run.js']
  ])('anchors a relative runner before changing the launcher cwd: %j', async (...segments) => {
    const cwd = path.resolve('/project/scripts');
    const program = path.join(...segments);
    const absoluteProgram = path.resolve(cwd, program);
    const expectedRoot = segments[0] === '..' ? path.dirname(cwd) : cwd;
    const transformed = await adapter.transformLaunchConfig({ program, cwd }, { cwdProvided: false });
    expect(transformed.cwd).toBe(expectedRoot);
    expect(path.isAbsolute(transformed.cwd as string)).toBe(true);
    expect(transformed.program).toBe(absoluteProgram);
    const notices = adapter.consumeLaunchConfigDiagnostics().filter(d => d.scope === 'launch' && d.message.includes('Working directory defaulted'));
    expect(notices).toHaveLength(1);
    expect(notices[0].message).toContain(`defaulted to ${expectedRoot},`);
  });

  it('defaults an empty cwd without a transform context and records one launch notice', async () => {
    const root = path.resolve('/project');
    const transformed = await adapter.transformLaunchConfig({ program: path.join(root, 'node_modules', 'pkg', 'run.js'), cwd: '' });
    expect(transformed.cwd).toBe(root);
    const notices = adapter.consumeLaunchConfigDiagnostics().filter(d => d.scope === 'launch' && d.message.includes('Working directory defaulted'));
    expect(notices).toHaveLength(1);
  });

  it('should transform JS config with defaults', async () => {
    const program = path.resolve('/proj/app.js');
    const cfg = await adapter.transformLaunchConfig({
      program,
      stopOnEntry: true
    } as any);

    expect(cfg.type).toBe('pwa-node');
    expect(cfg.request).toBe('launch');
    expect(cfg.stopOnEntry).toBe(true);
    expect(cfg.smartStep).toBe(true);
    // js-debug's own default (issue #684): maps on, with launch's outFiles/exclusion
    expect(cfg.sourceMaps).toBe(true);
    expect(cfg.outFiles).toEqual(['**/*.(m|c|)js', '!**/node_modules/**']);
    expect(cfg.resolveSourceMapLocations).toEqual(['**', '!**/node_modules/**']);
    expect(norm(cfg.cwd)).toBe(norm(path.dirname(program)));
    expect(Array.isArray(cfg.args)).toBe(true);
    expect((cfg.args as string[]).length).toBe(0);
    expect(cfg.skipFiles).toEqual(['<node_internals>/**', '**/node_modules/**']);

    // env merged with NODE_ENV default 'development'
    const env = cfg.env as Record<string, string>;
    expect(typeof env).toBe('object');
    expect(env.NODE_ENV).toBe('development');
    // Ensure process.env not mutated
    expect(process.env.NODE_ENV).toBe(envBefore.NODE_ENV);
    expect(norm(cfg.runtimeExecutable as string)).toBe(norm(process.execPath));
  });

  it('JS with sourceMaps true applies default outFiles when not provided', async () => {
    const program = path.resolve('/proj/app.js');
    (determineOutFiles as any).mockImplementation((user?: string[]) => {
      if (Array.isArray(user)) return user;
      return ['**/*.(m|c|)js', '!**/node_modules/**'];
    });

    const cfg = await adapter.transformLaunchConfig({
      program,
      sourceMaps: true
    } as any);

    expect(cfg.sourceMaps).toBe(true);
    expect(cfg.outFiles).toEqual(['**/*.(m|c|)js', '!**/node_modules/**']);
    expect(cfg.resolveSourceMapLocations).toEqual(['**', '!**/node_modules/**']);
  });

  it('should set TS defaults and outFiles with ts-node present', async () => {
    const program = path.resolve('/proj/app.ts');

    // Synchronous detectBinary used by transformLaunchConfig
    vi.mocked(detectBinary).mockImplementation((name: string) => {
      if (name === 'ts-node') return '/bin/ts-node';
      return undefined;
    });

    const cfg = await adapter.transformLaunchConfig({
      program
    } as any);

    expect(cfg.sourceMaps).toBe(true);
    expect((cfg.outFiles as string[])).toContain('**/*.(m|c|)js');
    // runtimeExecutable defaults to host Node.js when ts-node is present (hooks added)
    expect(norm(cfg.runtimeExecutable as string)).toBe(norm(process.execPath));
    // runtimeArgs should include ts-node hooks
    const ra = (cfg.runtimeArgs || []) as string[];
    const hasRegister = ra.includes('-r') && ra.includes('ts-node/register');
    const hasTranspile = ra.includes('-r') && ra.includes('ts-node/register/transpile-only');
    expect(hasRegister || hasTranspile).toBe(true);
  });

  it('should use tsx when available (priority over ts-node)', async () => {
    const program = path.resolve('/proj/app.ts');

    vi.mocked(detectBinary).mockImplementation((name: string) => {
      if (name === 'tsx') return '/bin/tsx';
      return undefined;
    });

    const cfg = await adapter.transformLaunchConfig({
      program
    } as any);

    expect(norm(cfg.runtimeExecutable as string)).toBe(norm('/bin/tsx'));
    expect(cfg.runtimeArgs).toBeUndefined(); // no hooks added when using tsx (aside from user-provided)
  });

  it('should add ts-node ESM loader for ESM project (.mts) when ts-node present', async () => {
    const program = path.resolve('/proj/app.mts');

    vi.mocked(detectBinary).mockImplementation((name: string) => {
      if (name === 'ts-node') return '/bin/ts-node';
      return undefined;
    });

    (isESMProject as any).mockReturnValue(true);

    const cfg = await adapter.transformLaunchConfig({
      program
    } as any);

    const ra = (cfg.runtimeArgs || []) as string[];
    const idx = ra.findIndex((x) => x === '--loader');
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(ra[idx + 1]).toBe('ts-node/esm');
  });

  it('should add tsconfig-paths/register when tsconfig has paths', async () => {
    const program = path.resolve('/proj/app.ts');

    vi.mocked(detectBinary).mockImplementation((name: string) => {
      if (name === 'ts-node') return '/bin/ts-node';
      return undefined;
    });
    (hasTsConfigPaths as any).mockReturnValue(true);

    const cfg = await adapter.transformLaunchConfig({
      program
    } as any);

    const ra = (cfg.runtimeArgs || []) as string[];
    const findRIdxes = ra.reduce<number[]>((acc, v, i) => (v === '-r' ? acc.concat(i) : acc), []);
    const values = findRIdxes.map((i) => ra[i + 1]);
    expect(values).toContain('tsconfig-paths/register');
  });

  it('should preserve user-provided runtimeArgs and append last', async () => {
    const program = path.resolve('/proj/app.ts');
    vi.mocked(detectBinary).mockImplementation((name: string) => {
      if (name === 'ts-node') return '/bin/ts-node';
      return undefined;
    });

    const cfg = await adapter.transformLaunchConfig({
      program,
      runtimeArgs: ['--my-flag']
    } as any);

    const ra = (cfg.runtimeArgs || []) as string[];
    expect(ra[ra.length - 1]).toBe('--my-flag');
  });

  it('does not add or rewrite Node inspector flags: stopOnEntry is js-debug\'s, and a user --inspect is forwarded as given (issue #858)', async () => {
    // js-debug strips any --inspect-brk from runtimeArgs into stopOnEntry
    // (vendored bundle, resolveParams), so the --inspect-brk=9229 the
    // transform used to append was inert — and promoting a user's --inspect
    // to --inspect-brk forced an entry stop nobody asked for.
    const program = path.resolve('/proj/app.js');
    const withEntry = await adapter.transformLaunchConfig({ program, stopOnEntry: true } as any);
    expect(withEntry.stopOnEntry).toBe(true);
    expect(((withEntry.runtimeArgs ?? []) as string[]).some((a) => a.startsWith('--inspect'))).toBe(false);

    const withInspect = await adapter.transformLaunchConfig({ program, stopOnEntry: false, runtimeArgs: ['--inspect'] } as any);
    expect(withInspect.runtimeArgs).toEqual(['--inspect']);
    expect(withInspect.stopOnEntry).toBe(false);
  });

  it('runtimeExecutable override: "tsx" results in empty hooks', async () => {
    const program = path.resolve('/proj/app.ts');
    const cfg = await adapter.transformLaunchConfig({
      program,
      runtimeExecutable: 'tsx',
      runtimeArgs: ['--custom']
    } as any);

    expect(cfg.runtimeExecutable).toBe('tsx');
    expect(cfg.runtimeArgs).toEqual(['--custom']); // only user-provided
  });

  it('runtimeExecutable override: "ts-node" results in no duplicate hooks', async () => {
    const program = path.resolve('/proj/app.ts');
    const cfg = await adapter.transformLaunchConfig({
      program,
      runtimeExecutable: 'ts-node',
      runtimeArgs: ['-r', 'ts-node/register', '-r', 'ts-node/register/transpile-only']
    } as any);

    const ra = (cfg.runtimeArgs || []) as string[];
    // Should be exactly as provided (idempotent)
    const countRegister = ra.filter((x) => x === 'ts-node/register').length;
    const countTranspile = ra.filter((x) => x === 'ts-node/register/transpile-only').length;
    expect(countRegister).toBe(1);
    expect(countTranspile).toBe(1);
  });

  it('JS passes through user-provided outFiles', async () => {
    const program = path.resolve('/proj/app.js');
    const cfg = await adapter.transformLaunchConfig({
      program,
      sourceMaps: true,
      outFiles: ['dist/**/*.js']
    } as any);
    expect(cfg.outFiles).toEqual(['dist/**/*.js']);
  });

  it('JS: an explicit sourceMaps false opts out of maps and passes caller outFiles through (issue #684)', async () => {
    const program = path.resolve('/proj/app.js');
    const cfg = await adapter.transformLaunchConfig({
      program,
      sourceMaps: false,
      outFiles: ['dist/**/*.js']
    } as any);
    expect(cfg.sourceMaps).toBe(false);
    expect(cfg.outFiles).toEqual(['dist/**/*.js']);
    expect(cfg.resolveSourceMapLocations).toBeUndefined();
  });

  it('justMyCode false keeps node internals blackboxed but not node_modules (issue #678)', async () => {
    const program = path.resolve('/proj/app.js');
    const cfg = await adapter.transformLaunchConfig({
      program,
      justMyCode: false
    } as any);
    expect(cfg.justMyCode).toBe(false);
    expect(cfg.skipFiles).toEqual(['<node_internals>/**']);
  });

  it('justMyCode false turns off skipped-code stepping (issue #678)', async () => {
    // Keep ordinary steps in dependencies when the caller asks to see them.
    // Explicit pauses no longer depend on smartStep (upstream #2413).
    const program = path.resolve('/proj/app.js');
    const cfg = await adapter.transformLaunchConfig({ program, justMyCode: false } as any);
    expect(cfg.smartStep).toBe(false);
  });

  it('keeps smartStep on for the default launch and honours an explicit caller value either way (issue #678)', async () => {
    const program = path.resolve('/proj/app.js');
    expect((await adapter.transformLaunchConfig({ program } as any)).smartStep).toBe(true);
    expect((await adapter.transformLaunchConfig({ program, justMyCode: false, smartStep: true } as any)).smartStep).toBe(true);
    expect((await adapter.transformLaunchConfig({ program, smartStep: false } as any)).smartStep).toBe(false);
  });

  it('a caller skipFiles list replaces the defaults instead of being merged into them (issue #678)', async () => {
    const program = path.resolve('/proj/app.js');
    const cfg = await adapter.transformLaunchConfig({
      program,
      skipFiles: ['**/foo/**']
    } as any);
    expect(cfg.skipFiles).toEqual(['**/foo/**']);
  });

  it('env merge should not mutate process.env', async () => {
    const program = path.resolve('/proj/app.js');
    const before = { ...process.env };
    const cfg = await adapter.transformLaunchConfig({
      program,
      env: { CUSTOM_ENV: '1' }
    } as any);

    const env = cfg.env as Record<string, string>;
    expect(env.CUSTOM_ENV).toBe('1');
    expect(process.env.CUSTOM_ENV).toBe(before.CUSTOM_ENV);
  });

  describe('exit code shim injection (issue #247)', () => {
    // The shim resolution consults dependencies.fileSystem.existsSync (same
    // pattern as buildAdapterCommand's vendor lookup)
    const depsWithFs = {
      ...deps,
      fileSystem: { existsSync: () => true }
    } as unknown as import('@debugmcp/shared').AdapterDependencies;

    it('injects MCP_DEBUGGER_EXITCODE_FILE and a NODE_OPTIONS --require of the shim', async () => {
      const withFs = new JavascriptDebugAdapter(depsWithFs);
      const cfg = await withFs.transformLaunchConfig({
        program: path.resolve('/proj/app.js')
      } as any);

      const env = cfg.env as Record<string, string>;
      expect(path.basename(env.MCP_DEBUGGER_EXITCODE_FILE)).toMatch(/^mcp-exitcode-[0-9a-f-]+\.txt$/);
      expect(path.dirname(env.MCP_DEBUGGER_EXITCODE_FILE)).toBe(STATE_DIR);
      expect(env.NODE_OPTIONS ?? '').toMatch(/--require "[^"]*exitcode-shim\.cjs"/);
      // Forward slashes only: backslash escaping in NODE_OPTIONS is ambiguous on Windows
      const requireArg = /--require "([^"]*)"/.exec(env.NODE_OPTIONS)![1];
      expect(requireArg).not.toContain('\\');
    });

    it('reports a missing shim as a launch notice instead of degrading silently (issue #796)', async () => {
      const withoutShim = new JavascriptDebugAdapter({
        ...deps,
        fileSystem: { existsSync: () => false }
      } as unknown as import('@debugmcp/shared').AdapterDependencies);
      const cfg = await withoutShim.transformLaunchConfig({
        program: path.resolve('/proj/app.js')
      } as any);

      const env = cfg.env as Record<string, string>;
      expect(env.MCP_DEBUGGER_EXITCODE_FILE).toBeUndefined();
      expect(env.NODE_OPTIONS ?? '').not.toContain('exitcode-shim');
      expect(withoutShim.consumeLaunchConfigDiagnostics()).toContainEqual(
        expect.objectContaining({
          key: 'exitcode-shim.cjs',
          scope: 'launch',
          message: expect.stringContaining('exit codes will not be captured: exitcode-shim.cjs not found')
        })
      );
    });

    it('captures no exit code, and says so, when no private state directory can be had', async () => {
      stateDirMock.mockImplementation(() => { throw new Error('no writable temp directory'); });
      const withFs = new JavascriptDebugAdapter(depsWithFs);
      const cfg = await withFs.transformLaunchConfig({ program: path.resolve('/proj/app.js') } as any);

      const env = cfg.env as Record<string, string>;
      expect(env.MCP_DEBUGGER_EXITCODE_FILE).toBeUndefined();
      expect(env.NODE_OPTIONS ?? '').not.toContain('exitcode-shim');
      expect(withFs.consumeLaunchConfigDiagnostics()).toContainEqual(
        expect.objectContaining({ scope: 'launch', message: expect.stringContaining('no private state directory') })
      );
    });

    it('preserves pre-existing NODE_OPTIONS content', async () => {
      const withFs = new JavascriptDebugAdapter(depsWithFs);
      const cfg = await withFs.transformLaunchConfig({
        program: path.resolve('/proj/app.js'),
        env: { NODE_OPTIONS: '--max-old-space-size=2048' }
      } as any);

      const env = cfg.env as Record<string, string>;
      expect(env.NODE_OPTIONS).toContain('--max-old-space-size=2048');
      expect(env.NODE_OPTIONS).toMatch(/--require "[^"]*exitcode-shim\.cjs"/);
    });

    // A server that is itself a js-debug debuggee inherits the outer session's
    // shim env (issue #731): the outer --require token, the outer session's
    // exit-code file, and the claim the shim stamped on the server. Each inner
    // launch must scrub all three and stamp its own, or the inner debuggee
    // inherits the claim, registers no exit handler, and reports no exitCode.
    const OUTER_BOOTLOADER = '--require "/outer/js-debug/bootloader.js"';
    const OUTER_SHIM = '--require "/prior/exitcode-shim.cjs"';

    it('replaces an inherited exit-code shim env with its own for the inner debuggee (issue #731)', async () => {
      process.env.NODE_OPTIONS = `${OUTER_BOOTLOADER} ${OUTER_SHIM}`;
      process.env.MCP_DEBUGGER_EXITCODE_FILE = '/outer/session/exit.txt';
      process.env.MCP_DEBUGGER_EXITCODE_CLAIMED = '1';
      const withFs = new JavascriptDebugAdapter(depsWithFs);
      const cfg = await withFs.transformLaunchConfig({
        program: path.resolve('/proj/app.js')
      } as any);

      const env = cfg.env as Record<string, string>;
      const shims = env.NODE_OPTIONS.match(/--require "[^"]*exitcode-shim\.cjs"/g) ?? [];
      expect(shims).toHaveLength(1);
      expect(shims[0]).not.toContain('/prior/');
      expect(env.NODE_OPTIONS).toContain(OUTER_BOOTLOADER);
      expect(env.MCP_DEBUGGER_EXITCODE_FILE).toMatch(/mcp-exitcode-[0-9a-f-]+\.txt$/);
      expect(env.MCP_DEBUGGER_EXITCODE_FILE).not.toBe('/outer/session/exit.txt');
      // '' rather than a deletion: a defensive explicit overlay that costs
      // nothing. js-debug builds the debuggee env on top of its own process
      // env, which buildAdapterCommand scrubs too — spelling the cleared claim
      // out leaves nothing to an ordering assumption, and '' re-arms the shim
      // (it tests === '1')
      expect(env.MCP_DEBUGGER_EXITCODE_CLAIMED).toBe('');
    });

    it('scrubs the inherited shim keys whatever their case (process.env is case-insensitive on Windows)', async () => {
      // A NON-EMPTY remainder under the mixed-case key: that is what the fresh
      // token could displace. Writing the remainder back under Node_Options
      // while stamping ours under NODE_OPTIONS left win32's spawn to keep one
      // of the two, and the bootloader token was the one that went.
      process.env.Node_Options = `${OUTER_BOOTLOADER} ${OUTER_SHIM}`;
      process.env.Mcp_Debugger_Exitcode_File = '/outer/session/exit.txt';
      process.env.Mcp_Debugger_Exitcode_Claimed = '1';
      const withFs = new JavascriptDebugAdapter(depsWithFs);
      const cfg = await withFs.transformLaunchConfig({
        program: path.resolve('/proj/app.js')
      } as any);

      const env = cfg.env as Record<string, string>;
      const byName = (name: string) => Object.entries(env).filter(([k]) => k.toUpperCase() === name);
      expect(byName('MCP_DEBUGGER_EXITCODE_FILE').map(([, v]) => v)).toEqual([
        expect.stringMatching(/mcp-exitcode-[0-9a-f-]+\.txt$/)
      ]);
      expect(byName('MCP_DEBUGGER_EXITCODE_CLAIMED').map(([, v]) => v)).toEqual(['']);
      // Exactly one NODE_OPTIONS, spelled canonically, carrying both the
      // survivor and our single fresh token.
      expect(byName('NODE_OPTIONS').map(([k]) => k)).toEqual(['NODE_OPTIONS']);
      expect(env.NODE_OPTIONS).toContain(OUTER_BOOTLOADER);
      expect(env.NODE_OPTIONS).not.toContain('/prior/');
      expect(env.NODE_OPTIONS.match(/exitcode-shim\.cjs/g) ?? []).toHaveLength(1);
    });

    it('still drops the inherited exit-code file when its own shim asset cannot be resolved', async () => {
      process.env.NODE_OPTIONS = OUTER_SHIM;
      process.env.MCP_DEBUGGER_EXITCODE_FILE = '/outer/session/exit.txt';
      process.env.MCP_DEBUGGER_EXITCODE_CLAIMED = '1';
      const depsNoShim = {
        ...deps,
        fileSystem: { existsSync: () => false }
      } as unknown as import('@debugmcp/shared').AdapterDependencies;
      const withoutShim = new JavascriptDebugAdapter(depsNoShim);

      const cfg = await withoutShim.transformLaunchConfig({
        program: path.resolve('/proj/app.js')
      } as any);

      // Otherwise the inner proxy worker would read — and delete — the OUTER
      // session's exit-code file on the inner debuggee's termination
      const env = cfg.env as Record<string, string>;
      expect(env.MCP_DEBUGGER_EXITCODE_FILE).toBeUndefined();
      expect(env.NODE_OPTIONS ?? '').not.toContain('exitcode-shim');
      expect(env.MCP_DEBUGGER_EXITCODE_CLAIMED).toBe('');
    });

    it('skips injection cleanly when the shim asset cannot be resolved', async () => {
      const depsNoShim = {
        ...deps,
        fileSystem: { existsSync: () => false }
      } as unknown as import('@debugmcp/shared').AdapterDependencies;
      const withoutShim = new JavascriptDebugAdapter(depsNoShim);

      const cfg = await withoutShim.transformLaunchConfig({
        program: path.resolve('/proj/app.js')
      } as any);

      const env = cfg.env as Record<string, string>;
      expect(env.MCP_DEBUGGER_EXITCODE_FILE).toBeUndefined();
      expect(env.NODE_OPTIONS ?? '').not.toContain('exitcode-shim');
    });

    // The scrub runs on EVERY launch, so what it does to a NODE_OPTIONS
    // carrying no shim at all is the common case, not the edge case. It used
    // to collapse all runs of whitespace, which silently rewrote a quoted
    // path containing two consecutive spaces into an unresolvable one and
    // killed the debuggee at startup. Driven on the exported function rather
    // than through a launch: the transform legitimately appends its own token,
    // so byte-identity is only observable here.
    describe('scrubInheritedExitCodeShim (issue #731)', () => {
      const DOUBLE_SPACED = '--require "C:/Program  Files/x/preload.js" --trace-warnings';

      it('leaves a NODE_OPTIONS with no shim token byte-identical', () => {
        const env: Record<string, string> = { NODE_OPTIONS: DOUBLE_SPACED };

        scrubInheritedExitCodeShim(env);

        expect(env.NODE_OPTIONS).toBe(DOUBLE_SPACED);
      });

      it('keeps every surviving token intact when it does remove a shim', () => {
        const env: Record<string, string> = {
          NODE_OPTIONS: `${DOUBLE_SPACED} --require "/prior/exitcode-shim.cjs"`
        };

        scrubInheritedExitCodeShim(env);

        expect(env.NODE_OPTIONS).toBe(DOUBLE_SPACED);
      });

      it('removes an unquoted shim token together with its leading whitespace', () => {
        const env: Record<string, string> = {
          NODE_OPTIONS: '--require /prior/exitcode-shim.cjs --trace-warnings'
        };

        scrubInheritedExitCodeShim(env);

        expect(env.NODE_OPTIONS).toBe('--trace-warnings');
      });

      it('does not treat a path that merely starts with the shim name as the shim', () => {
        const prefix = '--require "/proj/exitcode-shim.cjs.d/hook.js"';
        const env: Record<string, string> = { NODE_OPTIONS: prefix };

        scrubInheritedExitCodeShim(env);

        expect(env.NODE_OPTIONS).toBe(prefix);
      });

      it('drops NODE_OPTIONS entirely when the shim was all it held', () => {
        const env: Record<string, string> = { NODE_OPTIONS: '--require "/prior/exitcode-shim.cjs"' };

        scrubInheritedExitCodeShim(env);

        expect(env).not.toHaveProperty('NODE_OPTIONS');
      });

      // process.env is case-insensitive on Windows but a { ...process.env }
      // copy is not, so the inherited value can arrive under any spelling.
      // Writing the remainder back under the mixed-case key lost it: Node's
      // win32 spawn keeps one of the two, and the fresh token goes under the
      // canonical name.
      it('canonicalizes a mixed-case key so the remainder is not lost to the fresh token', () => {
        const env: Record<string, string> = {
          Node_Options: '--require "/outer/bootloader.js" --require "/prior/exitcode-shim.cjs"'
        };

        scrubInheritedExitCodeShim(env);

        const keys = Object.keys(env).filter((k) => k.toUpperCase() === 'NODE_OPTIONS');
        expect(keys).toEqual(['NODE_OPTIONS']);
        expect(env.NODE_OPTIONS).toBe('--require "/outer/bootloader.js"');
      });

      it('joins a mixed-case remainder onto an existing canonical value', () => {
        const env: Record<string, string> = {
          NODE_OPTIONS: '--trace-warnings',
          Node_Options: '--require "/outer/bootloader.js" --require "/prior/exitcode-shim.cjs"'
        };

        scrubInheritedExitCodeShim(env);

        const keys = Object.keys(env).filter((k) => k.toUpperCase() === 'NODE_OPTIONS');
        expect(keys).toEqual(['NODE_OPTIONS']);
        expect(env.NODE_OPTIONS).toContain('--trace-warnings');
        expect(env.NODE_OPTIONS).toContain('--require "/outer/bootloader.js"');
      });
    });

    // The pre-PR opt-out: a caller who wants the debuggee to run WITHOUT our
    // exit handler sets the claim themselves. The scrub must not eat it, so it
    // runs on the inherited process env before the caller's env is overlaid,
    // not after (issue #731).
    it('leaves a caller-supplied exit-code claim alone while still scrubbing the inherited one', async () => {
      process.env.NODE_OPTIONS = '--require "/prior/exitcode-shim.cjs"';
      process.env.MCP_DEBUGGER_EXITCODE_FILE = '/outer/session/exit.txt';
      process.env.MCP_DEBUGGER_EXITCODE_CLAIMED = '1';
      const withFs = new JavascriptDebugAdapter(depsWithFs);

      const cfg = await withFs.transformLaunchConfig({
        program: path.resolve('/proj/app.js'),
        env: { MCP_DEBUGGER_EXITCODE_CLAIMED: '1' }
      } as any);

      const env = cfg.env as Record<string, string>;
      expect(env.MCP_DEBUGGER_EXITCODE_CLAIMED).toBe('1');
      expect(env.NODE_OPTIONS ?? '').not.toContain('/prior/');
      expect(env.MCP_DEBUGGER_EXITCODE_FILE).not.toBe('/outer/session/exit.txt');
    });

    it('leaves attach configs untouched', async () => {
      const withFs = new JavascriptDebugAdapter(depsWithFs);
      const cfg = await withFs.transformAttachConfig({
        port: 9229
      } as any);

      const env = (cfg.env ?? {}) as Record<string, string>;
      expect(env.MCP_DEBUGGER_EXITCODE_FILE).toBeUndefined();
      expect(env.NODE_OPTIONS ?? '').not.toContain('exitcode-shim');
    });
  });

  describe('transformAttachConfig source-map defaults (issue #655)', () => {
    it('defaults resolveSourceMapLocations to the launch exclusion and cwd to the server cwd', async () => {
      const adapter = new JavascriptDebugAdapter(deps);
      const cfg = await adapter.transformAttachConfig({ request: 'attach', port: 9229 } as any) as Record<string, unknown>;
      expect(cfg.resolveSourceMapLocations).toEqual(['**', '!**/node_modules/**']);
      expect(cfg.cwd).toBe(process.cwd());
      // Deliberately not defaulted: blackboxing node_modules would recreate
      // the #513 pause step-chase; the policy hides those frames instead.
      expect(cfg.skipFiles).toBeUndefined();
      expect(cfg.sourceMaps).toBeUndefined();
      expect(cfg.outFiles).toBeUndefined();
    });

    it('keeps a caller resolveSourceMapLocations — including an explicit null — and a caller cwd', async () => {
      const adapter = new JavascriptDebugAdapter(deps);
      const list = await adapter.transformAttachConfig({
        request: 'attach', port: 9229, resolveSourceMapLocations: ['/app/**'], cwd: '/app'
      } as any) as Record<string, unknown>;
      expect(list.resolveSourceMapLocations).toEqual(['/app/**']);
      expect(list.cwd).toBe('/app');

      const everywhere = await adapter.transformAttachConfig({
        request: 'attach', port: 9229, resolveSourceMapLocations: null
      } as any) as Record<string, unknown>;
      expect(everywhere.resolveSourceMapLocations).toBeNull();
    });

    it('uses the workspace root as cwd in container mode', async () => {
      const prev = { c: process.env.MCP_CONTAINER, w: process.env.MCP_WORKSPACE_ROOT };
      process.env.MCP_CONTAINER = 'true';
      process.env.MCP_WORKSPACE_ROOT = '/ws';
      try {
        const adapter = new JavascriptDebugAdapter(deps);
        const cfg = await adapter.transformAttachConfig({ request: 'attach', port: 9229 } as any) as Record<string, unknown>;
        expect(cfg.cwd).toBe('/ws');
      } finally {
        if (prev.c === undefined) delete process.env.MCP_CONTAINER; else process.env.MCP_CONTAINER = prev.c;
        if (prev.w === undefined) delete process.env.MCP_WORKSPACE_ROOT; else process.env.MCP_WORKSPACE_ROOT = prev.w;
      }
    });
  });

  describe('transformAttachConfig passthrough (issues #450/#466)', () => {
    it('normalizes the pwa-node attach shape and defaults the host', async () => {
      const adapter = new JavascriptDebugAdapter(deps);
      const cfg = await adapter.transformAttachConfig({
        request: 'attach',
        port: 9229,
        stopOnEntry: true,
        justMyCode: false,
        timeout: 15000
      } as any) as Record<string, unknown>;

      expect(cfg.type).toBe('pwa-node');
      expect(cfg.request).toBe('attach');
      expect(cfg.host).toBe('127.0.0.1');
      expect(cfg.port).toBe(9229);
      expect(cfg.stopOnEntry).toBe(true);
      expect(cfg.justMyCode).toBe(false);
      expect(cfg.timeout).toBe(15000);
    });

    it('forwards advanced js-debug options and strips reserved keys', async () => {
      const adapter = new JavascriptDebugAdapter(deps);
      const cfg = await adapter.transformAttachConfig({
        request: 'launch', // must not survive: attach transforms pin the request
        __attachMode: true,
        processName: 'server.js',
        identifierType: 'name',
        host: '10.0.0.5',
        port: 9229,
        localRoot: '/local/src',
        remoteRoot: '/app',
        sourceMaps: false,
        skipFiles: ['<node_internals>/**'],
        continueOnAttach: true
      } as any) as Record<string, unknown>;

      expect(cfg.request).toBe('attach');
      expect(cfg.__attachMode).toBeUndefined();
      expect(cfg.processName).toBeUndefined();
      expect(cfg.identifierType).toBeUndefined();
      expect(cfg.host).toBe('10.0.0.5');
      expect(cfg.localRoot).toBe('/local/src');
      expect(cfg.remoteRoot).toBe('/app');
      expect(cfg.sourceMaps).toBe(false);
      expect(cfg.skipFiles).toEqual(['<node_internals>/**']);
      expect(cfg.continueOnAttach).toBe(true);
    });

    it.each(['same', 'different', 'unknown'] as const)('guards child following before DAP attach for %s owner (#1522)', async owner => {
      const probe = vi.fn().mockResolvedValue(owner === 'different' ? { uid: 1001, serverUid: 1000, listener: '127.0.0.1:9229' } : undefined);
      Object.assign(adapter, { probeChildOwner: probe });
      const sendDapRequest = vi.fn().mockResolvedValue({});
      const events = new EventEmitter();
      const args = { request: 'attach', host: '127.0.0.1', port: 9229, autoAttachChildProcesses: true };
      const attach = async () => {
        const launchConfig = await adapter.transformAttachConfig(args as any);
        const handshake = JsDebugAdapterPolicy.performHandshake!({
          proxyManager: Object.assign(events, { isRunning: () => true, sendDapRequest }),
          sessionId: 'parent', dapLaunchArgs: args, launchConfig, breakpoints: new Map(), scriptPath: 'app.js'
        } as any);
        await Promise.resolve();
        events.emit('dap-event', 'initialized');
        await handshake;
      };
      if (owner === 'different') {
        await expect(attach()).rejects.toThrow(/autoAttachChildProcesses.*listening on 127.0.0.1:9229.*uid 1001.*server runs as uid 1000[.] If that process is the target, processes it starts could not connect.*wait.*without end.*without.*attach.*does not follow children.*forwarder.*processId/i);
        expect(sendDapRequest).not.toHaveBeenCalled();
      } else {
        await attach();
        expect(sendDapRequest).toHaveBeenCalledWith('attach', expect.objectContaining({ autoAttachChildProcesses: true }));
      }
      expect(probe).toHaveBeenCalledWith(expect.objectContaining({ host: '127.0.0.1', port: 9229 }));
    });

    it('refuses before PID activation and skips ownership checks when off (#1522)', async () => {
      const probeChildOwner = vi.fn().mockResolvedValue({ uid: 1001, serverUid: 1000, pid: 123 });
      const activateInspector = vi.fn();
      Object.assign(adapter, { probeChildOwner, activateInspector });
      await adapter.transformAttachConfig({ request: 'attach', port: 9229 } as any);
      expect(probeChildOwner).not.toHaveBeenCalled();
      await expect(adapter.transformAttachConfig({
        request: 'attach', processId: '123', autoAttachChildProcesses: true
      } as any)).rejects.toThrow(/autoAttachChildProcesses.*123.*uid 1001.*uid 1000[.] Processes the target starts could not connect(?!.*forwarder)/);
      expect(probeChildOwner).toHaveBeenCalledWith(expect.objectContaining({ pid: 123 }));
      expect(activateInspector).not.toHaveBeenCalled();
    });

    it('checks the port selected by the handshake when attachSimplePort is present (#1522)', async () => {
      const probeChildOwner = vi.fn().mockResolvedValue(undefined);
      Object.assign(adapter, { probeChildOwner, activateInspector: async () => ({ host: '127.0.0.1', port: 9229 }) });
      await adapter.transformAttachConfig({
        request: 'attach', port: 9229, processId: 123, attachSimplePort: '9230', autoAttachChildProcesses: true
      } as any);
      expect(probeChildOwner).toHaveBeenCalledWith(expect.objectContaining({ port: 9230, pid: undefined }));
    });

    it('passes the direct WebSocket address to the ownership check (#1522)', async () => {
      const probeChildOwner = vi.fn().mockResolvedValue(undefined);
      Object.assign(adapter, { probeChildOwner });
      const websocketAddress = 'ws://[::1]:9231/id';
      await adapter.transformAttachConfig({ request: 'attach', websocketAddress, autoAttachChildProcesses: true } as any);
      expect(probeChildOwner).toHaveBeenCalledWith(expect.objectContaining({ websocketAddress }));
    });

    it('defaults autoAttachChildProcesses to false on attach (issue #1286)', async () => {
      const adapter = new JavascriptDebugAdapter(deps);
      const cfg = await adapter.transformAttachConfig({ request: 'attach', port: 9229 } as any);
      expect(cfg.autoAttachChildProcesses).toBe(false);
      expect(adapter.consumeLaunchConfigDiagnostics()).toEqual([]);
    });

    it.each([
      { value: 'true', type: 'string' },
      { value: null, type: 'null' }
    ])('treats attach autoAttachChildProcesses $type as absent and diagnoses its type', async ({ value, type }) => {
      const adapter = new JavascriptDebugAdapter(deps);
      const cfg = await adapter.transformAttachConfig({
        request: 'attach', port: 9229, autoAttachChildProcesses: value
      } as any);
      expect(cfg.autoAttachChildProcesses).toBe(false);
      const diagnostics = adapter.consumeLaunchConfigDiagnostics();
      expect(diagnostics[0]).not.toHaveProperty('scope');
      expect(diagnostics).toEqual([
        {
          key: 'autoAttachChildProcesses',
          message: `expected a boolean, received ${type}; treated as absent, so the attach default (off) applies`
        }
      ]);
    });

    it('respects a caller-supplied autoAttachChildProcesses (issue #501)', async () => {
      const adapter = new JavascriptDebugAdapter(deps);
      const optIn = await adapter.transformAttachConfig({
        request: 'attach',
        port: 9229,
        autoAttachChildProcesses: true
      } as any) as Record<string, unknown>;
      expect(optIn.autoAttachChildProcesses).toBe(true);

      const optOut = await adapter.transformAttachConfig({
        request: 'attach',
        port: 9229,
        autoAttachChildProcesses: false
      } as any) as Record<string, unknown>;
      expect(optOut.autoAttachChildProcesses).toBe(false);
      expect(adapter.consumeLaunchConfigDiagnostics()).toEqual([]);
    });

    it.each([true, false, null, 'true', undefined])('diagnoses caller attachExistingChildren %s without an operation scope', async (attachExistingChildren) => {
      const adapter = new JavascriptDebugAdapter(deps);
      await adapter.transformAttachConfig({ request: 'attach', port: 9229, attachExistingChildren } as any);
      expect(adapter.supportedAttachKeys).toContain('attachExistingChildren');
      const diagnostics = adapter.consumeLaunchConfigDiagnostics();
      expect(diagnostics).toEqual([{
        key: 'attachExistingChildren',
        message: "ignored: an attach never scans for children that are already running (the scan can take the parent for one of its children); attach to a child's own inspector port instead"
      }]);
      expect(diagnostics[0]).not.toHaveProperty('scope');
    });

    it('lists autoAttachChildProcesses as a supported attach key (issue #501)', () => {
      const adapter = new JavascriptDebugAdapter(deps);
      expect(adapter.supportedAttachKeys).toContain('autoAttachChildProcesses');
      // processId is consumed by the inspector activation, never echoed (issue #903)
      expect(adapter.consumedAttachKeys).toEqual(['processId']);
    });

    it('defaults smartStep to false on attach (issue #513)', async () => {
      const adapter = new JavascriptDebugAdapter(deps);
      const cfg = await adapter.transformAttachConfig({
        request: 'attach',
        port: 9229
      } as any) as Record<string, unknown>;

      // Attach retains opt-in skipped-code stepping. The original pause
      // defect is fixed upstream (#2413, already in v1.140.0).
      expect(cfg.smartStep).toBe(false);
    });

    it('respects a caller-supplied smartStep (issue #513)', async () => {
      const adapter = new JavascriptDebugAdapter(deps);
      const optIn = await adapter.transformAttachConfig({
        request: 'attach',
        port: 9229,
        smartStep: true
      } as any) as Record<string, unknown>;
      expect(optIn.smartStep).toBe(true);

      const optOut = await adapter.transformAttachConfig({
        request: 'attach',
        port: 9229,
        smartStep: false
      } as any) as Record<string, unknown>;
      expect(optOut.smartStep).toBe(false);
    });
  });
});

describe('JavascriptDebugAdapter.transformAttachConfig by processId (issue #871)', () => {
  type Activation = { pid: number | string; host?: string; port?: number };
  type Result = { host: string; port: number; alreadyActive: boolean; title: string };

  /** The adapter with its PID → inspector step replaced (nothing is signalled). */
  function adapterWithActivation(impl?: (o: Activation) => Promise<Result>) {
    const adapter = new JavascriptDebugAdapter(deps);
    const activate = vi.fn(impl ?? (async (o: Activation) => ({
      host: '127.0.0.1', port: o.port ?? 9229, alreadyActive: false, title: `node[${o.pid}]`
    })));
    (adapter as unknown as { activateInspector: typeof activate }).activateInspector = activate;
    return { adapter, activate };
  }

  it('activates the inspector of the PID and hands js-debug the port it opened; processId itself is not forwarded', async () => {
    const { adapter, activate } = adapterWithActivation();
    const cfg = await adapter.transformAttachConfig({ request: 'attach', processId: 4242 } as any) as Record<string, unknown>;

    expect(activate).toHaveBeenCalledWith({ pid: 4242, host: '127.0.0.1', port: undefined });
    expect(cfg.port).toBe(9229);
    expect(cfg.host).toBe('127.0.0.1');
    expect(cfg.processId).toBeUndefined();
    expect(cfg.request).toBe('attach');
    expect(cfg.type).toBe('pwa-node');
  });

  it('with processId and port, activation targets that port (a --inspect-port target) and its answer wins', async () => {
    const { adapter, activate } = adapterWithActivation(async (o) => ({
      host: '127.0.0.1', port: o.port!, alreadyActive: true, title: `node[${o.pid}]`
    }));
    const cfg = await adapter.transformAttachConfig({ request: 'attach', processId: '4242', port: 9230 } as any) as Record<string, unknown>;

    expect(activate).toHaveBeenCalledWith({ pid: '4242', host: '127.0.0.1', port: 9230 });
    expect(cfg.port).toBe(9230);
  });

  it('a port-only attach never touches the activation step', async () => {
    const { adapter, activate } = adapterWithActivation();
    const cfg = await adapter.transformAttachConfig({ request: 'attach', host: '10.0.0.5', port: 9229 } as any) as Record<string, unknown>;
    expect(activate).not.toHaveBeenCalled();
    expect(cfg.host).toBe('10.0.0.5');
    expect(cfg.port).toBe(9229);
  });

  it('an activation failure fails the attach with its own message', async () => {
    const { adapter } = adapterWithActivation(async () => {
      throw new Error('JavaScript attach: PID 4242 is not a Node.js process');
    });
    await expect(adapter.transformAttachConfig({ request: 'attach', processId: 4242 } as any))
      .rejects.toThrow(/PID 4242 is not a Node\.js process/);
  });

  describe('what the attach leaves in the target (issue #1261)', () => {
    it('an inspector that answered after the signal is handed over once, with its address and the PID', async () => {
      const { adapter } = adapterWithActivation();
      await adapter.transformAttachConfig({ request: 'attach', processId: '4242', port: 5935 } as any);
      const footprint = adapter.consumeAttachFootprint();
      expect(footprint?.field).toBe('inspector');
      expect(footprint?.atAttach).toMatch(/^signalled: 127\.0\.0\.1:5935 refused this attach's first probe, this attach then signalled PID 4242, /);
      expect(adapter.consumeAttachFootprint()).toBeUndefined();
    });

    it('an inspector that was already open is handed over as left as it was', async () => {
      const { adapter } = adapterWithActivation(async (o) => ({ host: '127.0.0.1', port: o.port ?? 9229, alreadyActive: true, title: 'x' }));
      await adapter.transformAttachConfig({ request: 'attach', processId: 4242 } as any);
      expect(adapter.consumeAttachFootprint()?.atAttach).toMatch(/^already open: an inspector answered this attach's first probe on 127\.0\.0\.1:9229/);
    });

    /** The real activation, with its process and network replaced: `probes` answer in order, the last one repeats. */
    function adapterWithScriptedActivation(probes: InspectorProbe[], extra: Partial<InspectorActivationOptions> = {}) {
      const adapter = new JavascriptDebugAdapter(deps);
      const signal = vi.fn();
      const listTargets = vi.fn(async () => (probes.length > 1 ? probes.shift()! : probes[0]));
      (adapter as unknown as { activateInspector: typeof activateInspector }).activateInspector = (options) => activateInspector({
        ...options,
        platform: 'linux', container: false, selfPid: 1,
        processExists: () => true, isNodeProcess: async () => true, inspectorSignalDisabled: async () => false,
        signal, listTargets, pidOf: async () => undefined,
        // One probe after the signal: the scripted inspector answers the first poll.
        deadlineMs: 1000, pollMs: 0,
        ...extra
      });
      return { adapter, signal };
    }
    const nodeTarget = (id: string) => ({ id, title: 'server.js', type: 'node', webSocketDebuggerUrl: `ws://127.0.0.1:9229/${id}` });

    // The review's construction: something else opens the inspector between this attach's first probe and its signal.
    it('an inspector that another debugger opened between the first probe and the signal is not claimed as this attach\'s doing', async () => {
      const { adapter, signal } = adapterWithScriptedActivation([{ status: 'closed' }, { status: 'inspector', targets: [nodeTarget('other-debugger')] }]);
      await adapter.transformAttachConfig({ request: 'attach', processId: 4242 } as any);
      expect(signal).toHaveBeenCalledTimes(1);
      const footprint = adapter.consumeAttachFootprint()!;
      // Only the observed order: refused, signalled, answers now.
      expect(footprint.atAttach).toBe(
        "signalled: 127.0.0.1:9229 refused this attach's first probe, this attach then signalled PID 4242, " +
          'and an inspector answered there after the signal, unauthenticated; this server does not close it'
      );
      expect(footprint.atAttach).not.toMatch(/opened by|until|restart/);
    });

    // The review's construction: the target opens elsewhere, another process's inspector takes the expected port.
    it('a failure after the signal still hands over a footprint that says the PID was signalled', async () => {
      const { adapter } = adapterWithScriptedActivation(
        [{ status: 'closed' }, { status: 'inspector', targets: [nodeTarget('b')] }],
        { pidOf: async () => 31337 }
      );
      await expect(adapter.transformAttachConfig({ request: 'attach', processId: 4242, port: 5915 } as any))
        .rejects.toThrow(/^JavaScript attach: PID 4242 was signalled to open its inspector, but 127\.0\.0\.1:5915 is already held by a Node inspector for a different process \(PID 31337/);
      expect(adapter.consumeAttachFootprint()?.atAttach).toBe(
        'signalled: this attach signalled PID 4242, and no inspector of it was identified on 127.0.0.1:5915; ' +
          'one may now be open on another port, and this server does not close it'
      );
    });

    it('an attach by port, or one whose activation failed, leaves none; nor does an earlier attach\'s outlive the next transform', async () => {
      const { adapter, activate } = adapterWithActivation();
      await adapter.transformAttachConfig({ request: 'attach', processId: 4242 } as any);
      await adapter.transformAttachConfig({ request: 'attach', host: '127.0.0.1', port: 9229 } as any);
      expect(adapter.consumeAttachFootprint()).toBeUndefined();

      await adapter.transformAttachConfig({ request: 'attach', processId: 4242 } as any);
      activate.mockRejectedValueOnce(new Error('JavaScript attach: PID 4242 is not a Node.js process'));
      await expect(adapter.transformAttachConfig({ request: 'attach', processId: 4242 } as any)).rejects.toThrow(/not a Node\.js process/);
      expect(adapter.consumeAttachFootprint()).toBeUndefined();
    });
  });

  it('refuses an attach with neither port nor processId instead of letting js-debug dial localhost:9229', async () => {
    const { adapter, activate } = adapterWithActivation();
    await expect(adapter.transformAttachConfig({ request: 'attach', host: '127.0.0.1' } as any))
      .rejects.toThrow(/JavaScript attach needs port .* or a local processId/);
    expect(activate).not.toHaveBeenCalled();
  });

  it('normalizes a standalone attachSimplePort to the inspector port (#1650)', async () => {
    const { adapter, activate } = adapterWithActivation();
    const cfg = await adapter.transformAttachConfig({ request: 'attach', attachSimplePort: '9999' } as any);
    expect(cfg.port).toBe(9999);
    expect(activate).not.toHaveBeenCalled();
  });

  it('still accepts a websocketAddress attach, the one port-less form js-debug honours', async () => {
    const { adapter, activate } = adapterWithActivation();
    const cfg = await adapter.transformAttachConfig({
      request: 'attach', websocketAddress: 'ws://127.0.0.1:9229/abc'
    } as any) as Record<string, unknown>;
    expect(activate).not.toHaveBeenCalled();
    expect(cfg.websocketAddress).toBe('ws://127.0.0.1:9229/abc');
    expect(cfg.port).toBeUndefined();
  });

  it('refuses a port of 0 and an empty websocketAddress the same way (review of #896)', async () => {
    const { adapter, activate } = adapterWithActivation();
    await expect(adapter.transformAttachConfig({ request: 'attach', port: 0 } as any))
      .rejects.toThrow(/JavaScript attach needs port/);
    await expect(adapter.transformAttachConfig({ request: 'attach', websocketAddress: '' } as any))
      .rejects.toThrow(/JavaScript attach needs port/);
    expect(activate).not.toHaveBeenCalled();
  });
});

/** Deps with a file system that knows a fixed set of paths, and remembers what was ensured. */
function depsWithFileSystem(existing: string[], ensured: string[] = []) {
  const known = new Set(existing.map(norm));
  return {
    logger: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
    fileSystem: {
      existsSync: (p: string) => known.has(norm(p)),
      ensureDirSync: (p: string) => { ensured.push(p); }
    }
  } as unknown as import('@debugmcp/shared').AdapterDependencies & {
    logger: { info: Mock<ILogger['info']>; warn: Mock<ILogger['warn']> };
  };
}

describe('JavascriptDebugAdapter.transformLaunchConfig passthrough (issue #703)', () => {
  it('forwards js-debug keys the transform does not derive; derived keys win and consumed inputs never leak', async () => {
    const adapter = new JavascriptDebugAdapter(deps);
    const program = path.resolve('/proj/app.js');
    const cfg = await adapter.transformLaunchConfig({
      program,
      stopOnEntry: false,
      justMyCode: true,
      trace: { logFile: '/tmp/js-debug.json', stdio: false },
      perScriptSourcemaps: 'yes',
      pauseForSourceMap: false,
      timeouts: { sourceMapMinPause: 0 },
      env: { FOO: 'bar' },
      skipFiles: ['<node_internals>/**'],
      request: 'attach',
      __attachMode: true
    } as any) as Record<string, unknown>;

    // js-debug keys ride along untouched
    expect(cfg.trace).toEqual({ logFile: '/tmp/js-debug.json', stdio: false });
    expect(cfg.perScriptSourcemaps).toBe('yes');
    expect(cfg.pauseForSourceMap).toBe(false);
    expect(cfg.timeouts).toEqual({ sourceMapMinPause: 0 });

    // consumed generic inputs are folded into their derived keys, not re-sent
    expect((cfg.env as Record<string, string>).FOO).toBe('bar');
    expect(cfg.skipFiles).toEqual(['<node_internals>/**']);
    expect(cfg.smartStep).toBe(true);

    // launch/attach selection is never forwarded
    expect(cfg.request).toBe('launch');
    expect(cfg.__attachMode).toBeUndefined();
  });

  it('defaults autoAttachChildProcesses to true on launch and keeps a caller false (issue #1082)', async () => {
    const adapter = new JavascriptDebugAdapter(depsWithFileSystem([]));
    const defaulted = await adapter.transformLaunchConfig({
      program: path.resolve('/proj/app.js')
    } as any) as Record<string, unknown>;
    expect(defaulted.autoAttachChildProcesses).toBe(true);

    const optedOut = await adapter.transformLaunchConfig({
      program: path.resolve('/proj/app.js'),
      autoAttachChildProcesses: false
    } as any) as Record<string, unknown>;
    expect(optedOut.autoAttachChildProcesses).toBe(false);
  });

  it('pins the launch shape mcp-debugger owns, lets autoAttachChildProcesses follow the caller, and says so', async () => {
    const d = depsWithFileSystem([]);
    const adapter = new JavascriptDebugAdapter(d);
    const cfg = await adapter.transformLaunchConfig({
      program: path.resolve('/proj/app.js'),
      console: 'integratedTerminal',
      outputCapture: 'console',
      type: 'node',
      name: 'mine',
      autoAttachChildProcesses: true,
      trace: true
    } as any) as Record<string, unknown>;
    expect(cfg.console).toBe('internalConsole');
    expect(cfg.outputCapture).toBe('std');
    expect(cfg.type).toBe('pwa-node');
    expect(cfg.name).toBe('Debug JavaScript/TypeScript');
    expect(cfg.autoAttachChildProcesses).toBe(true);
    expect(cfg.trace).toBe(true);
    const warned = d.logger.warn.mock.calls.map(([m]) => String(m)).join('\n');
    expect(warned).toMatch(/pins the js-debug launch shape: console, outputCapture, type, name/);
    const info = d.logger.info.mock.calls.map(([m]) => String(m)).join('\n');
    expect(info).toMatch(/forwarded to js-debug: trace$/m);
  });

  it('never forwards the keys that break a parent launch, nor a null trace, and warns', async () => {
    const d = depsWithFileSystem([]);
    const adapter = new JavascriptDebugAdapter(d);
    const cfg = await adapter.transformLaunchConfig({
      program: path.resolve('/proj/app.js'),
      __pendingTargetId: 'x',
      attachSimplePort: 9230,
      trace: null,
      ['__proto__']: { polluted: true }
    } as any) as Record<string, unknown>;
    expect('__pendingTargetId' in cfg).toBe(false);
    expect('attachSimplePort' in cfg).toBe(false);
    expect('trace' in cfg).toBe(false);
    expect((cfg as { polluted?: unknown }).polluted).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(cfg, '__proto__')).toBe(false);
    const warned = d.logger.warn.mock.calls.map(([m]) => String(m)).join('\n');
    expect(warned).toMatch(/not applicable to a launch: __pendingTargetId, attachSimplePort, trace/);
  });

  it('a caller resolveSourceMapLocations (an array or null) wins over the launch default; anything else falls back with a warning', async () => {
    const d = depsWithFileSystem([]);
    const adapter = new JavascriptDebugAdapter(d);
    const program = path.resolve('/proj/app.js');
    const explicit = await adapter.transformLaunchConfig({ program, resolveSourceMapLocations: ['/proj/dist/**'] } as any) as Record<string, unknown>;
    expect(explicit.resolveSourceMapLocations).toEqual(['/proj/dist/**']);

    const everywhere = await adapter.transformLaunchConfig({ program, resolveSourceMapLocations: null } as any) as Record<string, unknown>;
    expect(everywhere.resolveSourceMapLocations).toBeNull();

    const byDefault = await adapter.transformLaunchConfig({ program } as any) as Record<string, unknown>;
    expect(byDefault.resolveSourceMapLocations).toEqual(['**', '!**/node_modules/**']);

    const bad = await adapter.transformLaunchConfig({ program, resolveSourceMapLocations: 'dist/**' } as any) as Record<string, unknown>;
    expect(bad.resolveSourceMapLocations).toEqual(['**', '!**/node_modules/**']);
    expect(d.logger.warn.mock.calls.map(([m]) => String(m)).join('\n')).toMatch(/resolveSourceMapLocations: expected null or an array/);

    const attach = await adapter.transformAttachConfig({ host: 'h', port: 1, resolveSourceMapLocations: { no: true } } as any) as Record<string, unknown>;
    expect(attach.resolveSourceMapLocations).toEqual(['**', '!**/node_modules/**']);
  });
});

describe('JavascriptDebugAdapter.transformLaunchConfig workspace root and source-map pause (issue #699)', () => {
  it('roots js-debug at the nearest package.json above the program and leaves pauseForSourceMap off for a .js program', async () => {
    const ensured: string[] = [];
    const d = depsWithFileSystem([path.resolve('/proj/package.json')], ensured);
    const adapter = new JavascriptDebugAdapter(d);
    const program = path.resolve('/proj/dist/bin/cli.js');
    const cfg = await adapter.transformLaunchConfig({ program } as any) as Record<string, unknown>;
    expect(norm(cfg.__workspaceFolder)).toBe(norm(path.resolve('/proj')));
    expect(cfg.pauseForSourceMap).toBe(false);
    // js-debug reads the predictor cache back, so it lives in this account's state directory
    expect(cfg.__workspaceCachePath).toBe(path.join(STATE_DIR, 'js-debug-predictor'));
    expect(ensured).toEqual([]);
  });

  it('falls back to the program directory without a package.json, and sends no cache path when no private state directory can be had', async () => {
    stateDirMock.mockImplementation(() => { throw new Error('no writable temp directory'); });
    const adapter = new JavascriptDebugAdapter(deps);
    const program = path.resolve('/proj/dist/app.js');
    const cfg = await adapter.transformLaunchConfig({ program } as any) as Record<string, unknown>;
    expect(norm(cfg.__workspaceFolder)).toBe(norm(path.dirname(program)));
    expect('__workspaceCachePath' in cfg).toBe(false);
  });

  it('an explicit __workspaceFolder and __workspaceCachePath win', async () => {
    const d = depsWithFileSystem([path.resolve('/proj/package.json')]);
    const adapter = new JavascriptDebugAdapter(d);
    const cfg = await adapter.transformLaunchConfig({
      program: path.resolve('/proj/dist/app.js'),
      __workspaceFolder: path.resolve('/root'),
      __workspaceCachePath: path.resolve('/cache')
    } as any) as Record<string, unknown>;
    expect(norm(cfg.__workspaceFolder)).toBe(norm(path.resolve('/root')));
    expect(norm(cfg.__workspaceCachePath)).toBe(norm(path.resolve('/cache')));
  });

  it('sends no root when source maps are off (nothing to predict), and honours outFiles: [] as the scan opt-out', async () => {
    const d = depsWithFileSystem([path.resolve('/proj/package.json')]);
    const adapter = new JavascriptDebugAdapter(d);
    const program = path.resolve('/proj/dist/app.js');
    const off = await adapter.transformLaunchConfig({ program, sourceMaps: false } as any) as Record<string, unknown>;
    expect('__workspaceFolder' in off).toBe(false);
    expect('__workspaceCachePath' in off).toBe(false);

    const optOut = await adapter.transformLaunchConfig({ program, outFiles: [] } as any) as Record<string, unknown>;
    expect(optOut.outFiles).toEqual([]);
    expect(norm(optOut.__workspaceFolder)).toBe(norm(path.resolve('/proj')));
  });

  it('keeps pauseForSourceMap on for a TypeScript program run through a transpiler, and honours an explicit value', async () => {
    vi.mocked(detectBinary).mockReturnValue(undefined);
    const adapter = new JavascriptDebugAdapter(deps);
    const ts = await adapter.transformLaunchConfig({ program: path.resolve('/proj/src/app.ts') } as any) as Record<string, unknown>;
    expect(ts.pauseForSourceMap).toBe(true);

    const forced = await adapter.transformLaunchConfig({
      program: path.resolve('/proj/dist/app.js'), pauseForSourceMap: true
    } as any) as Record<string, unknown>;
    expect(forced.pauseForSourceMap).toBe(true);
  });
});
