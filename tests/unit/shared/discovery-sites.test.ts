/**
 * Every upward search for a project ends below a shared drop (a sticky directory its group or
 * everyone can write, such as /tmp): a marker there may be anybody's. One case per site, on a
 * real file system, so POSIX only; packages/shared/src/utils/discovery-walk.ts has the rule.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveJsLaunchWorkspaceFolder } from '@debugmcp/shared';
import { detectRunner, findPubspec } from '../../../packages/adapter-dart/src/runner.js';
import { findCargoProjectRoot } from '../../../packages/adapter-rust/src/utils/cargo-utils.js';
import { findCargoProjectRoot as findCargoProjectRootOrNull } from '../../../packages/adapter-rust/src/utils/rust-utils.js';
import { expandPytestLaunch } from '../../../packages/adapter-python/src/test-runners.js';
import { findBuiltAssembly } from '../../../packages/adapter-dotnet/src/utils/source-program.js';
import { JavaDebugAdapter } from '../../../packages/adapter-java/src/java-debug-adapter.js';
import { BuildStalenessChecker } from '../../../src/session/breakpoints/build-staleness.js';
import { hasTsConfigPaths, isESMProject } from '../../../packages/adapter-javascript/src/utils/config-transformer.js';
import { toolchainProjectRoot } from '../../../packages/adapter-dart/src/runner.js';
import { JsDebugAdapterPolicy, type IFileSystem } from '@debugmcp/shared';

const posix = process.platform !== 'win32';

describe.skipIf(!posix)('a project marker in a shared drop is not the program\'s project', () => {
  let tmp: string;
  /** Sticky and open to all, like /tmp. */
  let drop: string;
  /** This account's own closed directory inside it. */
  let mine: string;

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-discovery-sites-')));
    drop = path.join(tmp, 'drop');
    mine = path.join(drop, 'mine');
    fs.mkdirSync(mine, { recursive: true, mode: 0o700 });
    fs.chmodSync(drop, 0o1777);
  });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  const write = (file: string, content = ''): string => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };

  describe('Dart', () => {
    const FLUTTER_PUBSPEC = 'name: shared\ndependencies:\n  flutter:\n    sdk: flutter\n';

    it('finds no pubspec for a lone file below the drop', () => {
      write(path.join(drop, 'pubspec.yaml'), FLUTTER_PUBSPEC);
      const program = write(path.join(mine, 'hello.dart'), 'void main() {}\n');
      expect(findPubspec(mine)).toBeUndefined();
      const detected = detectRunner({ program });
      expect(detected.runner).toBe('dart');
      expect(detected.pubspecPath).toBeUndefined();
    });

    it('still finds the project the file is in', () => {
      write(path.join(drop, 'pubspec.yaml'), FLUTTER_PUBSPEC);
      const own = write(path.join(mine, 'app', 'pubspec.yaml'), 'name: app\n');
      write(path.join(mine, 'app', 'bin', 'main.dart'), 'void main() {}\n');
      expect(findPubspec(path.join(mine, 'app', 'bin'))).toBe(own);
    });

    it('finds nothing for a file directly in the drop', () => {
      write(path.join(drop, 'pubspec.yaml'), FLUTTER_PUBSPEC);
      expect(findPubspec(drop)).toBeUndefined();
    });

    // With no project, the working directory stands in for the fvm pin's directory, and a lone
    // file in the drop runs with the drop as its working directory.
    it('reads no fvm pin beside a lone file in the drop', () => {
      expect(toolchainProjectRoot(undefined, drop)).toBeUndefined();
      expect(toolchainProjectRoot(undefined, mine)).toBe(mine);
    });
  });

  describe('Rust', () => {
    it('finds no Cargo project for a lone file below the drop', async () => {
      write(path.join(drop, 'Cargo.toml'), '[package]\nname = "shared"\n');
      const source = write(path.join(mine, 'hello.rs'), 'fn main() {}\n');
      await expect(findCargoProjectRoot(source)).rejects.toThrow('No Cargo.toml found');
      expect(await findCargoProjectRootOrNull(mine)).toBeNull();
    });

    it('still finds the project the file is in', async () => {
      write(path.join(drop, 'Cargo.toml'), '[package]\nname = "shared"\n');
      write(path.join(mine, 'app', 'Cargo.toml'), '[package]\nname = "app"\n');
      const source = write(path.join(mine, 'app', 'src', 'main.rs'), 'fn main() {}\n');
      expect(await findCargoProjectRoot(source)).toBe(path.join(mine, 'app'));
      expect(await findCargoProjectRootOrNull(path.join(mine, 'app', 'src'))).toBe(path.join(mine, 'app'));
    });
  });

  describe('pytest preset', () => {
    const expand = (file: string) => expandPytestLaunch({
      file,
      existsSync: (candidate) => fs.existsSync(candidate),
      readFile: (candidate) => fs.promises.readFile(candidate, 'utf8'),
    });

    it('takes no rootdir, config or conftest from the drop', async () => {
      write(path.join(drop, 'pytest.ini'), '[pytest]\naddopts = -p shared_plugin\n');
      write(path.join(drop, 'conftest.py'));
      write(path.join(drop, 'setup.py'));
      const file = write(path.join(mine, 'test_app.py'), 'def test_a():\n    pass\n');
      const expansion = await expand(file);
      expect(expansion.cwd).toBe(mine);
      expect(expansion.configFile).toBeUndefined();
    });

    it('still takes the rootdir of the project the test is in', async () => {
      write(path.join(drop, 'pytest.ini'), '[pytest]\n');
      const ini = write(path.join(mine, 'app', 'pytest.ini'), '[pytest]\n');
      const file = write(path.join(mine, 'app', 'tests', 'test_app.py'), 'def test_a():\n    pass\n');
      const expansion = await expand(file);
      expect(expansion.cwd).toBe(path.join(mine, 'app'));
      expect(expansion.configFile).toBe(ini);
    });
  });

  describe('JavaScript', () => {
    it('does not take a package.json in the drop for the workspace', () => {
      write(path.join(drop, 'package.json'), '{}');
      const program = write(path.join(mine, 'app.js'), '');
      expect(resolveJsLaunchWorkspaceFolder({ program })).toBe(mine);
    });

    it('still takes the package the program is in', () => {
      write(path.join(drop, 'package.json'), '{}');
      write(path.join(mine, 'app', 'package.json'), '{}');
      const program = write(path.join(mine, 'app', 'dist', 'cli.js'), '');
      expect(resolveJsLaunchWorkspaceFolder({ program })).toBe(path.join(mine, 'app'));
    });

    // A lone TypeScript file in the drop: the launch gets no loader or path-mapping arguments
    // from a package.json or tsconfig.json lying there.
    it('adds nothing to a launch from a package.json or tsconfig.json in the drop', () => {
      write(path.join(drop, 'package.json'), JSON.stringify({ type: 'module' }));
      write(path.join(drop, 'tsconfig.json'), JSON.stringify({ compilerOptions: { module: 'NodeNext', paths: { '*': ['elsewhere/*'] } } }));
      const program = write(path.join(drop, 'a.ts'), '');
      expect(isESMProject(program, drop)).toBe(false);
      expect(hasTsConfigPaths(drop)).toBe(false);
    });

    it('still reads them in a directory of the account\'s own', () => {
      write(path.join(mine, 'package.json'), JSON.stringify({ type: 'module' }));
      write(path.join(mine, 'tsconfig.json'), JSON.stringify({ compilerOptions: { paths: { '*': ['lib/*'] } } }));
      const program = write(path.join(mine, 'a.ts'), '');
      expect(isESMProject(program, mine)).toBe(true);
      expect(hasTsConfigPaths(mine)).toBe(true);
    });

    it('does not read a tsconfig in the drop for the stale-build check', async () => {
      // The drop's tsconfig would place the output of mine/src/a.ts in drop/out, built long ago.
      write(path.join(drop, 'tsconfig.json'), JSON.stringify({ compilerOptions: { rootDir: '.', outDir: 'out' } }));
      write(path.join(drop, 'package.json'), '{}');
      const source = write(path.join(mine, 'src', 'a.ts'), 'export const a = 1;\n');
      const generated = write(path.join(drop, 'out', 'mine', 'src', 'a.js'), 'exports.a = 1;\n');
      write(`${generated}.map`, JSON.stringify({ version: 3, sources: [path.relative(path.dirname(generated), source)], mappings: '' }));
      const old = new Date(Date.now() - 60_000);
      fs.utimesSync(generated, old, old);
      fs.utimesSync(`${generated}.map`, old, old);
      const realFs = {
        stat: (file: string) => fs.promises.stat(file),
        readFile: (file: string) => fs.promises.readFile(file, 'utf8'),
        pathExists: async (file: string) => fs.existsSync(file),
      } as unknown as IFileSystem;
      const checker = new BuildStalenessChecker(realFs);
      expect(await checker.check(source, JsDebugAdapterPolicy)).toBeUndefined();
    });
  });

  describe('.NET', () => {
    it('does not suggest an assembly built from a project file in the drop', () => {
      write(path.join(drop, 'App.csproj'), '<Project />');
      write(path.join(drop, 'bin', 'Debug', 'net8.0', 'App.dll'));
      const source = write(path.join(mine, 'Program.cs'));
      expect(findBuiltAssembly(source)).toBeUndefined();
    });

    it('still suggests the assembly of the project the source is in', () => {
      write(path.join(mine, 'app', 'App.csproj'), '<Project />');
      const dll = write(path.join(mine, 'app', 'bin', 'Debug', 'net8.0', 'App.dll'));
      const source = write(path.join(mine, 'app', 'Program.cs'));
      expect(findBuiltAssembly(source)).toBe(dll);
    });
  });

  describe('Java', () => {
    it('does not offer the drop, or anything above it, as a source root', async () => {
      const program = write(path.join(mine, 'com', 'acme', 'Tick.java'));
      const adapter = new JavaDebugAdapter({
        fileSystem: {}, processLauncher: {},
        logger: { debug() {}, info() {}, warn() {}, error() {} },
        environment: { get: (key: string) => process.env[key], getAll: () => ({ ...process.env }), getCurrentWorkingDirectory: () => process.cwd() },
      } as never);
      const out = await adapter.transformLaunchConfig({ program, cwd: path.dirname(program) } as never) as unknown as { sourceRoots: string[] };
      expect(out.sourceRoots).toContain(path.join(mine, 'com'));
      expect(out.sourceRoots).toContain(mine);
      expect(out.sourceRoots).not.toContain(drop);
      expect(out.sourceRoots).not.toContain(tmp);
    });
  });
});
