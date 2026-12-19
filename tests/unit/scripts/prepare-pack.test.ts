/**
 * Regression tests for `scripts/prepare-pack.js` (issue #1270).
 *
 * `sync-versions.cjs` writes manifests with a trailing `\n`, while `prepare-pack.js`
 * used to back up `packages/mcp-debugger/package.json` as `JSON.stringify(pkg, null, 2)`
 * (no trailing newline). After a version cut, every build's pack cycle left the CLI
 * manifest modified by one byte.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getWorkspaceVersions,
  preparePack,
  resolveWorkspaceDeps,
  restorePack
} from '../../../scripts/prepare-pack';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const PREPARE_PACK_SRC = path.join(ROOT, 'scripts', 'prepare-pack.js');
const IS_MAIN_SRC = path.join(ROOT, 'scripts', 'lib', 'is-main.mjs');
const CLI_MANIFEST = path.join(ROOT, 'packages', 'mcp-debugger', 'package.json');

describe('scripts/prepare-pack.js (issue #1270)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function createFixture(cliManifestBytes: Buffer | string) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prepare-pack-test-'));
    tempDirs.push(dir);

    const scriptsDir = path.join(dir, 'scripts');
    const libDir = path.join(scriptsDir, 'lib');
    fs.mkdirSync(libDir, { recursive: true });
    fs.copyFileSync(PREPARE_PACK_SRC, path.join(scriptsDir, 'prepare-pack.js'));
    fs.copyFileSync(IS_MAIN_SRC, path.join(libDir, 'is-main.mjs'));

    const sharedDir = path.join(dir, 'packages', 'shared');
    const codelldbDir = path.join(dir, 'packages', 'codelldb-linux-x64');
    const cliDir = path.join(dir, 'packages', 'mcp-debugger');
    fs.mkdirSync(sharedDir, { recursive: true });
    fs.mkdirSync(codelldbDir, { recursive: true });
    fs.mkdirSync(cliDir, { recursive: true });

    const sharedManifest = Buffer.from(
      JSON.stringify({ name: '@debugmcp/shared', version: '9.9.9-beta.1' }, null, 2) + '\n',
      'utf8'
    );
    const codelldbManifest = Buffer.from(
      JSON.stringify({ name: '@debugmcp/codelldb-linux-x64', version: '1.12.3' }, null, 2) + '\n',
      'utf8'
    );
    fs.writeFileSync(path.join(sharedDir, 'package.json'), sharedManifest);
    fs.writeFileSync(path.join(codelldbDir, 'package.json'), codelldbManifest);

    const cliBytes = Buffer.isBuffer(cliManifestBytes)
      ? cliManifestBytes
      : Buffer.from(cliManifestBytes, 'utf8');
    const cliManifestPath = path.join(cliDir, 'package.json');
    fs.writeFileSync(cliManifestPath, cliBytes);

    return {
      dir,
      scriptPath: path.join(scriptsDir, 'prepare-pack.js'),
      cliManifestPath,
      backupPath: path.join(cliDir, 'package.json.backup'),
      sharedManifestPath: path.join(sharedDir, 'package.json'),
      sharedManifest,
      codelldbManifestPath: path.join(codelldbDir, 'package.json'),
      codelldbManifest,
      originalCliBytes: cliBytes
    };
  }

  function runPreparePack(scriptPath: string, command: string) {
    return spawnSync(process.execPath, [scriptPath, command], {
      cwd: path.dirname(path.dirname(scriptPath)),
      encoding: 'utf8',
      windowsHide: true
    });
  }

  it('preserves a trailing LF newline across prepare and restore (sync-versions output)', () => {
    const manifestText =
      JSON.stringify(
        {
          name: '@debugmcp/mcp-debugger',
          version: '9.9.9-beta.1',
          optionalDependencies: {
            '@debugmcp/codelldb-linux-x64': 'workspace:*'
          },
          devDependencies: {
            '@debugmcp/shared': 'workspace:*'
          }
        },
        null,
        2
      ) + '\n';

    const fixture = createFixture(manifestText);

    const prep = runPreparePack(fixture.scriptPath, 'prepare');
    expect(prep.status, prep.stderr).toBe(0);

    const prepared = JSON.parse(fs.readFileSync(fixture.cliManifestPath, 'utf8'));
    expect(prepared.optionalDependencies['@debugmcp/codelldb-linux-x64']).toBe('1.12.3');
    expect(prepared.devDependencies['@debugmcp/shared']).toBe('9.9.9-beta.1');

    const rest = runPreparePack(fixture.scriptPath, 'restore');
    expect(rest.status, rest.stderr).toBe(0);

    expect(fs.existsSync(fixture.backupPath)).toBe(false);
    expect(fs.readFileSync(fixture.cliManifestPath)).toEqual(fixture.originalCliBytes);
  });

  it('preserves a manifest without a trailing newline across prepare and restore', () => {
    const manifestWithoutNewline = JSON.stringify(
      {
        name: '@debugmcp/mcp-debugger',
        version: '9.9.9-beta.1',
        devDependencies: {
          '@debugmcp/shared': 'workspace:*'
        }
      },
      null,
      2
    );
    expect(manifestWithoutNewline.endsWith('\n')).toBe(false);

    const fixture = createFixture(manifestWithoutNewline);

    expect(runPreparePack(fixture.scriptPath, 'prepare').status).toBe(0);
    expect(runPreparePack(fixture.scriptPath, 'restore').status).toBe(0);

    expect(fs.readFileSync(fixture.cliManifestPath)).toEqual(fixture.originalCliBytes);
  });

  it('preserves CRLF line endings and custom indentation verbatim and leaves sibling manifests untouched', () => {
    const customCrlfManifest = [
      '{',
      '    "name": "@debugmcp/mcp-debugger",',
      '    "version": "9.9.9-beta.1",',
      '    "dependencies": {',
      '        "@debugmcp/shared": "workspace:*"',
      '    }',
      '}',
      ''
    ].join('\r\n');

    const fixture = createFixture(customCrlfManifest);

    // Run prepare twice before restore to exercise stale-backup recovery as well.
    expect(runPreparePack(fixture.scriptPath, 'prepare').status).toBe(0);
    expect(runPreparePack(fixture.scriptPath, 'prepare').status).toBe(0);
    expect(runPreparePack(fixture.scriptPath, 'restore').status).toBe(0);

    expect(fs.readFileSync(fixture.cliManifestPath)).toEqual(fixture.originalCliBytes);
    expect(fs.readFileSync(fixture.sharedManifestPath)).toEqual(fixture.sharedManifest);
    expect(fs.readFileSync(fixture.codelldbManifestPath)).toEqual(fixture.codelldbManifest);
  });

  it('is importable without executing the CLI or exiting non-zero', () => {
    const check = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const mod = await import(${JSON.stringify(new URL('../../../scripts/prepare-pack.js', import.meta.url).href)});` +
          'if (typeof mod.preparePack !== "function" || typeof mod.restorePack !== "function" || typeof mod.resolveWorkspaceDeps !== "function") process.exit(2);'
      ],
      { cwd: ROOT, encoding: 'utf8', windowsHide: true }
    );
    expect(check.status, check.stderr).toBe(0);
    expect(check.stdout).toBe('');
  });

  it('checked-in packages/mcp-debugger/package.json ends with a newline like the other manifests', () => {
    const raw = fs.readFileSync(CLI_MANIFEST, 'utf8');
    expect(raw.endsWith('\n')).toBe(true);
  });

  it('exports typed helpers that round-trip in-process without modifying bytes', () => {
    const rawText = '{\n  "name": "@debugmcp/mcp-debugger",\n  "version": "1.0.0",\n  "dependencies": {\n    "@debugmcp/shared": "workspace:*"\n  }\n}\n';
    const fixture = createFixture(rawText);
    const packagesDir = path.join(fixture.dir, 'packages');
    const packageDir = path.join(packagesDir, 'mcp-debugger');

    expect(getWorkspaceVersions(packagesDir)).toEqual({
      '@debugmcp/shared': '9.9.9-beta.1',
      '@debugmcp/codelldb-linux-x64': '1.12.3'
    });
    expect(
      resolveWorkspaceDeps(
        { dependencies: { '@debugmcp/shared': 'workspace:*', chalk: '^5.0.0' } },
        { '@debugmcp/shared': '9.9.9-beta.1' }
      )
    ).toEqual({
      dependencies: { '@debugmcp/shared': '9.9.9-beta.1', chalk: '^5.0.0' }
    });

    preparePack({ packageDir, packagesDir });
    restorePack({ packageDir });
    expect(fs.readFileSync(fixture.cliManifestPath)).toEqual(fixture.originalCliBytes);
  });
});
