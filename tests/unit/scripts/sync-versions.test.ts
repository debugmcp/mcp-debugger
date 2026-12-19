/**
 * Regression tests for `scripts/sync-versions.cjs` (issue #1273).
 *
 * `sync-versions.cjs <version>` moved `package.json` manifests and `server.json`,
 * leaving `.github/workflows/release.yml` (`workflow_dispatch.inputs.ref.default`)
 * and `mcp_debugger_launcher/pyproject.toml` (`[project].version`) as hand edits
 * that were repeatedly missed during beta cuts.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  readPyprojectVersion,
  readWorkflowDispatchRef,
  syncVersions,
  updatePyprojectVersion,
  updateWorkflowDispatchRef
} from '../../../scripts/sync-versions.cjs';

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

    // Regular workspace package + adapter with peerDependency on @debugmcp/shared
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

    // CodeLLDB pin + platform package (stays at pin)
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

    // server.json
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

    // .github/workflows/release.yml
    fs.mkdirSync(path.join(dir, '.github', 'workflows'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.github', 'workflows', 'release.yml'),
      [
        'name: Release',
        '',
        'on:',
        '  push:',
        '    tags:',
        "      - 'v*.*.*'",
        '  workflow_dispatch:',
        '    inputs:',
        '      ref:',
        "        description: 'Git ref (tag or branch) to release from'",
        '        required: true',
        "        default: 'refs/tags/v0.27.0'",
        '',
        'permissions: {}',
        ''
      ].join('\n')
    );

    // mcp_debugger_launcher/pyproject.toml (with another section to verify surgical edit)
    fs.mkdirSync(path.join(dir, 'mcp_debugger_launcher'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'mcp_debugger_launcher', 'pyproject.toml'),
      [
        '[project]',
        'name = "debug-mcp-server-launcher"',
        'version = "0.27.0"',
        'description = "Launcher for debug-mcp-server."',
        'dependencies = [',
        '  "debugpy>=1.8.14",',
        '  "click>=8.0.0"',
        ']',
        '',
        '[build-system]',
        'requires = ["setuptools>=61.0", "wheel"]',
        'build-backend = "setuptools.build_meta"',
        ''
      ].join('\n')
    );

    return {
      dir,
      scriptPath: path.join(dir, 'scripts', 'sync-versions.cjs'),
      releaseYmlPath: path.join(dir, '.github', 'workflows', 'release.yml'),
      pyprojectPath: path.join(dir, 'mcp_debugger_launcher', 'pyproject.toml')
    };
  }

  function nodeEnv(): NodeJS.ProcessEnv {
    return {
      ...process.env,
      NODE_PATH: path.join(ROOT, 'node_modules')
    };
  }

  it('updates workflow_dispatch.inputs.ref.default in release.yml and [project].version in pyproject.toml', () => {
    const fixture = createFixture();

    const first = spawnSync(process.execPath, [fixture.scriptPath, '9.9.9-beta.1'], {
      cwd: fixture.dir,
      env: nodeEnv(),
      encoding: 'utf8',
      windowsHide: true
    });
    expect(first.status, first.stderr).toBe(0);

    const releaseYml = fs.readFileSync(fixture.releaseYmlPath, 'utf8');
    expect(releaseYml).toContain("default: 'refs/tags/v9.9.9-beta.1'");
    expect(releaseYml).toContain('permissions: {}');

    const pyproject = fs.readFileSync(fixture.pyprojectPath, 'utf8');
    expect(pyproject).toContain('version = "9.9.9-beta.1"');
    expect(pyproject).toContain('"debugpy>=1.8.14"');

    // CodeLLDB platform package remains at its vendor-manifest pin
    const codelldbPkg = JSON.parse(
      fs.readFileSync(path.join(fixture.dir, 'packages', 'codelldb-linux-x64', 'package.json'), 'utf8')
    );
    expect(codelldbPkg.version).toBe('1.12.3');

    // Running again at the same version is a no-op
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
          'if (typeof mod.syncVersions !== "function" || typeof mod.readPyprojectVersion !== "function" || typeof mod.readWorkflowDispatchRef !== "function") process.exit(2);',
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

  it('parses and updates release.yml and pyproject.toml surgically, rejecting malformed inputs', async () => {
    const crlfToml = '[project]\r\nname = "launcher"\r\n# version = "0.0.0"\r\nversion = \'0.27.0\'\r\n\r\n[tool.other]\r\nversion = "1.0.0"\r\n';
    expect(readPyprojectVersion(crlfToml)).toBe('0.27.0');
    const updatedToml = updatePyprojectVersion(crlfToml, '0.28.0-beta.1');
    expect(updatedToml.changed).toBe(true);
    expect(updatedToml.oldVersion).toBe('0.27.0');
    expect(updatedToml.content).toContain('version = "0.28.0-beta.1"\r\n');
    expect(updatedToml.content).toContain('[tool.other]\r\nversion = "1.0.0"');
    expect(() => updatePyprojectVersion('[tool.other]\nversion = "1.0.0"\n', '0.28.0')).toThrow(
      /Could not find \[project\] version/
    );

    const yml = [
      'on:',
      '  workflow_dispatch:',
      '    inputs:',
      '      ref:',
      '        # tag to build',
      "        description: 'Git ref'",
      '        default: "refs/tags/v0.27.0"',
      '      other:',
      "        default: 'untouched'",
      ''
    ].join('\r\n');
    expect(readWorkflowDispatchRef(yml)).toBe('refs/tags/v0.27.0');
    const updatedYml = updateWorkflowDispatchRef(yml, '0.28.0-beta.1');
    expect(updatedYml.changed).toBe(true);
    expect(updatedYml.oldRef).toBe('refs/tags/v0.27.0');
    expect(updatedYml.expectedRef).toBe('refs/tags/v0.28.0-beta.1');
    expect(updatedYml.content).toContain("default: 'refs/tags/v0.28.0-beta.1'\r\n");
    expect(updatedYml.content).toContain("default: 'untouched'");
    expect(() => updateWorkflowDispatchRef('name: Release\non: [push]\n', '0.28.0')).toThrow(
      /Could not find workflow_dispatch\.inputs\.ref\.default/
    );

    const fixture = createFixture();
    const res = await syncVersions({ rootDir: fixture.dir, targetVersion: '1.2.3' });
    expect(res.updatedCount).toBeGreaterThan(0);
    expect(readPyprojectVersion(fs.readFileSync(fixture.pyprojectPath, 'utf8'))).toBe('1.2.3');
    expect(readWorkflowDispatchRef(fs.readFileSync(fixture.releaseYmlPath, 'utf8'))).toBe('refs/tags/v1.2.3');
  });
});
