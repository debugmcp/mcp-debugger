/**
 * Regression tests for `scripts/sync-versions.cjs` (issue #1273).
 *
 * `sync-versions.cjs <version>` moves workspace `package.json` manifests,
 * `server.json`, and `mcp_debugger_launcher/pyproject.toml` (using the strict
 * single-line `^version = "<anything without a quote>"\r?$` rule — no TOML or
 * YAML parser), and never touches `.github/workflows/release.yml`.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as syncVersionsModule from '../../../scripts/sync-versions.cjs';

const {
  readPyprojectVersion,
  syncVersions,
  updatePyprojectVersion
} = syncVersionsModule;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SYNC_VERSIONS_SRC = path.join(ROOT, 'scripts', 'sync-versions.cjs');

describe('scripts/sync-versions.cjs (issue #1273)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function createFixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-versions-test-'));
    tempDirs.push(dir);

    fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    fs.copyFileSync(SYNC_VERSIONS_SRC, path.join(dir, 'scripts', 'sync-versions.cjs'));

    fs.writeFileSync(path.join(dir, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify(
        {
          name: 'mcp-debugger-monorepo',
          private: true,
          version: '0.27.0',
          dependencies: { '@debugmcp/shared': 'workspace:*' }
        },
        null,
        2
      ) + '\n'
    );

    fs.mkdirSync(path.join(dir, 'packages', 'shared'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'packages', 'shared', 'package.json'),
      JSON.stringify({ name: '@debugmcp/shared', version: '0.27.0' }, null, 2) + '\n'
    );

    fs.mkdirSync(path.join(dir, 'packages', 'adapter-python'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'packages', 'adapter-python', 'package.json'),
      JSON.stringify(
        {
          name: '@debugmcp/adapter-python',
          version: '0.27.0',
          dependencies: { '@debugmcp/shared': 'workspace:*' },
          peerDependencies: { '@debugmcp/shared': '0.27.0' }
        },
        null,
        2
      ) + '\n'
    );

    fs.mkdirSync(path.join(dir, 'packages', 'codelldb-common'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'packages', 'codelldb-common', 'package.json'),
      JSON.stringify({ name: '@debugmcp/codelldb-common', version: '0.27.0' }, null, 2) + '\n'
    );
    fs.writeFileSync(
      path.join(dir, 'packages', 'codelldb-common', 'vendor-manifest.json'),
      JSON.stringify({ codelldb: { version: '1.12.3' } }, null, 2) + '\n'
    );
    fs.mkdirSync(path.join(dir, 'packages', 'codelldb-linux-x64'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'packages', 'codelldb-linux-x64', 'package.json'),
      JSON.stringify(
        {
          name: '@debugmcp/codelldb-linux-x64',
          version: '1.12.3',
          os: ['linux'],
          cpu: ['x64']
        },
        null,
        2
      ) + '\n'
    );

    fs.writeFileSync(
      path.join(dir, 'server.json'),
      JSON.stringify(
        {
          name: 'io.github.debugmcp/mcp-debugger',
          version: '0.27.0',
          packages: [
            { registryType: 'npm', identifier: '@debugmcp/mcp-debugger', version: '0.27.0' },
            { registryType: 'oci', identifier: 'docker.io/debugmcp/mcp-debugger:0.27.0' }
          ]
        },
        null,
        2
      ) + '\n'
    );

    fs.mkdirSync(path.join(dir, 'mcp_debugger_launcher'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'mcp_debugger_launcher', 'pyproject.toml'),
      [
        '[project]',
        'name = "debug-mcp-server-launcher"',
        '# Published version is stamped from the git tag by release.yml.',
        'version = "0.27.0"',
        'description = "Launcher for debug-mcp-server."',
        'dependencies = [',
        '  "debugpy>=1.8.14",',
        '  "click>=8.0.0"',
        ']',
        ''
      ].join('\n')
    );

    return {
      dir,
      scriptPath: path.join(dir, 'scripts', 'sync-versions.cjs'),
      pyprojectPath: path.join(dir, 'mcp_debugger_launcher', 'pyproject.toml')
    };
  }

  function nodeEnv(): NodeJS.ProcessEnv {
    return {
      ...process.env,
      NODE_PATH: path.join(ROOT, 'node_modules')
    };
  }

  it('does not expose YAML/workflow parsers and does not touch .github/workflows/release.yml', () => {
    expect('readWorkflowDispatchRef' in syncVersionsModule).toBe(false);
    expect('updateWorkflowDispatchRef' in syncVersionsModule).toBe(false);

    const fixture = createFixture();
    // Notice fixture has NO .github/workflows/release.yml at all — sync succeeds without it,
    // and when one exists it stays byte-identical.
    const wfDir = path.join(fixture.dir, '.github', 'workflows');
    fs.mkdirSync(wfDir, { recursive: true });
    const wfPath = path.join(wfDir, 'release.yml');
    const wfBytes = Buffer.from(
      "name: Release\non:\n  workflow_dispatch:\n    inputs:\n      ref:\n        required: false\n",
      'utf8'
    );
    fs.writeFileSync(wfPath, wfBytes);

    const first = spawnSync(process.execPath, [fixture.scriptPath, '9.9.9-beta.1'], {
      cwd: fixture.dir,
      env: nodeEnv(),
      encoding: 'utf8',
      windowsHide: true
    });
    expect(first.status, first.stderr).toBe(0);
    expect(fs.readFileSync(wfPath)).toEqual(wfBytes);

    const pyproject = fs.readFileSync(fixture.pyprojectPath, 'utf8');
    expect(pyproject).toContain('version = "9.9.9-beta.1"');
    expect(pyproject).toContain('"debugpy>=1.8.14"');

    const codelldbPkg = JSON.parse(
      fs.readFileSync(path.join(fixture.dir, 'packages', 'codelldb-linux-x64', 'package.json'), 'utf8')
    );
    expect(codelldbPkg.version).toBe('1.12.3');

    const second = spawnSync(process.execPath, [fixture.scriptPath, '9.9.9-beta.1'], {
      cwd: fixture.dir,
      env: nodeEnv(),
      encoding: 'utf8',
      windowsHide: true
    });
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toContain('All packages already at version 9.9.9-beta.1');
  });

  it('can be required without executing syncVersions automatically', () => {
    const fixture = createFixture();

    const check = spawnSync(
      process.execPath,
      [
        '-e',
        'const mod = require(process.argv[1]);' +
          'if (typeof mod.syncVersions !== "function" || typeof mod.readPyprojectVersion !== "function") process.exit(2);',
        fixture.scriptPath
      ],
      {
        cwd: fixture.dir,
        env: nodeEnv(),
        encoding: 'utf8',
        windowsHide: true
      }
    );
    expect(check.status, `stdout:\n${check.stdout}\nstderr:\n${check.stderr}`).toBe(0);
    expect(check.stdout).toBe('');
  });

  describe('one-line pyproject.toml rule (^version = "<no quote>"\\r?$)', () => {
    it('reads and replaces the value when exactly one line matches, preserving CRLF and surrounding lines', () => {
      const crlfToml = [
        '[project]',
        'name = "debug-mcp-server-launcher"',
        '# version = "0.0.0"',
        'version = "0.27.0"',
        'description = "Launcher"',
        ''
      ].join('\r\n');

      expect(readPyprojectVersion(crlfToml)).toBe('0.27.0');
      const updated = updatePyprojectVersion(crlfToml, '9.9.9-beta.1');
      expect(updated.changed).toBe(true);
      expect(updated.oldVersion).toBe('0.27.0');
      expect(updated.content).toBe(
        [
          '[project]',
          'name = "debug-mcp-server-launcher"',
          '# version = "0.0.0"',
          'version = "9.9.9-beta.1"',
          'description = "Launcher"',
          ''
        ].join('\r\n')
      );
      expect(updatePyprojectVersion(updated.content, '9.9.9-beta.1').changed).toBe(false);
    });

    it('fails naming the file when zero lines match', () => {
      const noVersion = '[project]\nname = "launcher"\n';
      expect(() => readPyprojectVersion(noVersion)).toThrow(/mcp_debugger_launcher\/pyproject\.toml/);
      expect(() => updatePyprojectVersion(noVersion, '1.0.0')).toThrow(
        /mcp_debugger_launcher\/pyproject\.toml/
      );

      // Single quotes or leading spaces do not match ^version = "..."
      const singleQuoted = "[project]\nversion = '0.27.0'\n";
      expect(() => readPyprojectVersion(singleQuoted)).toThrow(/pyproject\.toml/);
      expect(() => updatePyprojectVersion(singleQuoted, '1.0.0')).toThrow(/pyproject\.toml/);

      const indented = '[project]\n  version = "0.27.0"\n';
      expect(() => readPyprojectVersion(indented)).toThrow(/pyproject\.toml/);
      expect(() => updatePyprojectVersion(indented, '1.0.0')).toThrow(/pyproject\.toml/);
    });

    it('fails naming the file when two or more lines match (even across tables or multiline strings)', () => {
      const twoMatchesAcrossTables = [
        '[project]',
        'version = "0.27.0"',
        '',
        '[tool.other]',
        'version = "1.0.0"',
        ''
      ].join('\n');
      expect(() => readPyprojectVersion(twoMatchesAcrossTables)).toThrow(
        /mcp_debugger_launcher\/pyproject\.toml/
      );
      expect(() => updatePyprojectVersion(twoMatchesAcrossTables, '0.28.0')).toThrow(
        /mcp_debugger_launcher\/pyproject\.toml/
      );

      const twoMatchesInMultiline = [
        '[project]',
        'description = """',
        'version = "0.1.0"',
        '"""',
        'version = "0.27.0"',
        ''
      ].join('\n');
      expect(() => readPyprojectVersion(twoMatchesInMultiline)).toThrow(
        /mcp_debugger_launcher\/pyproject\.toml/
      );
      expect(() => updatePyprojectVersion(twoMatchesInMultiline, '0.28.0')).toThrow(
        /mcp_debugger_launcher\/pyproject\.toml/
      );

      // Single-quoted version under [project] + double-quoted version under [tool.example]
      // must NOT rewrite [tool.example]'s line: both ^version\s*= lines are counted and refused.
      const mixedQuoteAcrossTables = [
        '[project]',
        'name = "debug-mcp-server-launcher"',
        "version = '0.27.0'",
        '',
        '[tool.example]',
        'version = "1.0.0"',
        ''
      ].join('\n');
      expect(() => readPyprojectVersion(mixedQuoteAcrossTables)).toThrow(
        /mcp_debugger_launcher\/pyproject\.toml/
      );
      expect(() => updatePyprojectVersion(mixedQuoteAcrossTables, '0.28.0')).toThrow(
        /mcp_debugger_launcher\/pyproject\.toml/
      );
    });

    it('exits 1 naming pyproject.toml when missing or ambiguous, without printing "All packages already at version"', async () => {
      const missing = createFixture();
      fs.unlinkSync(missing.pyprojectPath);

      const resMissing = spawnSync(process.execPath, [missing.scriptPath, '0.27.0'], {
        cwd: missing.dir,
        env: nodeEnv(),
        encoding: 'utf8',
        windowsHide: true
      });
      expect(resMissing.status).toBe(1);
      expect(resMissing.stderr).toContain('mcp_debugger_launcher/pyproject.toml');
      expect(resMissing.stdout).not.toContain('All packages already at version');

      const duplicate = createFixture();
      fs.writeFileSync(
        duplicate.pyprojectPath,
        '[project]\nversion = "0.27.0"\n[tool.x]\nversion = "0.27.0"\n'
      );
      const resDup = spawnSync(process.execPath, [duplicate.scriptPath, '0.27.0'], {
        cwd: duplicate.dir,
        env: nodeEnv(),
        encoding: 'utf8',
        windowsHide: true
      });
      expect(resDup.status).toBe(1);
      expect(resDup.stderr).toContain('mcp_debugger_launcher/pyproject.toml');
      expect(resDup.stdout).not.toContain('All packages already at version');

      const inProc = await syncVersions({ rootDir: duplicate.dir, targetVersion: '1.2.3' });
      expect(inProc.errors.length).toBeGreaterThan(0);
    });

    it('updates only the single version line of the real pyproject.toml and leaves the real release.yml untouched', () => {
      const fixture = createFixture();
      const realPyproject = fs.readFileSync(
        path.join(ROOT, 'mcp_debugger_launcher', 'pyproject.toml'),
        'utf8'
      );
      const realReleaseYml = fs.readFileSync(
        path.join(ROOT, '.github', 'workflows', 'release.yml')
      );
      fs.writeFileSync(fixture.pyprojectPath, realPyproject);
      fs.mkdirSync(path.join(fixture.dir, '.github', 'workflows'), { recursive: true });
      const wfPath = path.join(fixture.dir, '.github', 'workflows', 'release.yml');
      fs.writeFileSync(wfPath, realReleaseYml);

      const res = spawnSync(process.execPath, [fixture.scriptPath, '9.9.9-beta.1'], {
        cwd: fixture.dir,
        env: nodeEnv(),
        encoding: 'utf8',
        windowsHide: true
      });
      expect(res.status, res.stderr).toBe(0);
      expect(fs.readFileSync(wfPath)).toEqual(realReleaseYml);

      const beforeLines = realPyproject.split('\n');
      const afterLines = fs.readFileSync(fixture.pyprojectPath, 'utf8').split('\n');
      expect(afterLines.length).toBe(beforeLines.length);
      const diffs = afterLines
        .map((line, i) => ({ line: i + 1, before: beforeLines[i], after: line }))
        .filter((d) => d.before !== d.after);
      expect(diffs).toEqual([
        // The real file's version moves at every cut: pin the shape, not the number.
        { line: 4, before: expect.stringMatching(/^version = "[^"]+"$/), after: 'version = "9.9.9-beta.1"' }
      ]);
    });
  });
});
