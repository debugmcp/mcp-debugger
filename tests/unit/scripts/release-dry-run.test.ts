/**
 * Regression tests for `scripts/release-dry-run.sh` (issues #1268 and #1273):
 *
 * - #1268: `gh secret list` ran without naming a repository and swallowed stderr,
 *   so any checkout with more than one git remote ("multiple remotes detected…")
 *   or any `gh` failure falsely reported `DOCKER_USERNAME` and `DOCKER_PASSWORD`
 *   as missing.
 * - #1273: Section 1 checked workspace `package.json` files and `server.json`,
 *   but neither `.github/workflows/release.yml` (`workflow_dispatch.inputs.ref.default`)
 *   nor `mcp_debugger_launcher/pyproject.toml` (`[project].version`).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const DRY_RUN_SCRIPT = path.join(ROOT, 'scripts', 'release-dry-run.sh');

function cleanGitEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_') && key !== 'GH_REPO')
  );
}

function withPrependedPath(baseEnv: NodeJS.ProcessEnv, binDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
  env[pathKey] = `${binDir}${path.delimiter}${env[pathKey] ?? ''}`;
  return env;
}

function resolveBash(): string {
  if (process.platform !== 'win32') return 'bash';
  const execPath = execFileSync('git', ['--exec-path'], {
    encoding: 'utf8',
    windowsHide: true
  }).trim();
  let dir = execPath;
  for (let i = 0; i < 6; i++) {
    for (const rel of [
      ['bin', 'bash.exe'],
      ['usr', 'bin', 'bash.exe']
    ]) {
      const candidate = path.join(dir, ...rel);
      if (fs.existsSync(candidate)) return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return 'bash';
}

const BASH = resolveBash();

/**
 * Slice `scripts/release-dry-run.sh` to its shared preamble plus a single section,
 * ending with `exit $FAIL`, so tests run the real bash lines offline without
 * invoking `npm run build`, `npm pack`, or live GitHub/npm endpoints.
 */
function sliceDryRunSection(startMarker: string, endMarker: string): string {
  const full = fs.readFileSync(DRY_RUN_SCRIPT, 'utf8').replace(/\r\n/g, '\n');
  const preambleEnd = full.indexOf('# --- 1. Version consistency ---');
  const start = full.indexOf(startMarker);
  const end = full.indexOf(endMarker, start);
  if (preambleEnd === -1 || start === -1 || end === -1) {
    throw new Error(`Could not slice markers (${startMarker} .. ${endMarker}) from release-dry-run.sh`);
  }
  const preamble = full.slice(0, preambleEnd);
  const section = full.slice(start, end);
  return `${preamble}\n${section}\nexit $FAIL\n`;
}

describe('scripts/release-dry-run.sh', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  describe('Publishing credentials / gh secret list (issue #1268)', () => {
    function setupRepoWithFakeGh(options: {
      remotes: Array<[string, string]>;
      fakeGhBody: string;
    }) {
      const dir = makeTempDir('dry-run-secrets-');
      const repoDir = path.join(dir, 'repo');
      const binDir = path.join(dir, 'bin');
      fs.mkdirSync(repoDir, { recursive: true });
      fs.mkdirSync(binDir, { recursive: true });

      const gitOpts = { cwd: repoDir, env: cleanGitEnv(), encoding: 'utf8' as const, windowsHide: true };
      execFileSync('git', ['init', '-q'], gitOpts);
      for (const [name, url] of options.remotes) {
        execFileSync('git', ['remote', 'add', name, url], gitOpts);
      }

      const fakeGhPath = path.join(binDir, 'gh');
      fs.writeFileSync(fakeGhPath, `#!/usr/bin/env bash\nset -euo pipefail\n${options.fakeGhBody}\n`, {
        mode: 0o755
      });

      const snippetPath = path.join(dir, 'secrets-section.sh');
      fs.writeFileSync(
        snippetPath,
        sliceDryRunSection(
          '# --- 6. Check GitHub secrets ---',
          '# Every package must already exist on npm'
        )
      );

      return { dir, repoDir, binDir, snippetPath, argsLogPath: path.join(dir, 'gh-args.log') };
    }

    const realisticMultiRemoteFakeGh = (argsLogFile: string, secretsStdout: string) => `
echo "$*" >> ${JSON.stringify(argsLogFile.replace(/\\/g, '/'))}
if [[ "\${1:-}" == "secret" && "\${2:-}" == "list" ]]; then
  shift 2
  repo="\${GH_REPO:-}"
  while [[ $# -gt 0 ]]; do
    case "$1" in
      -R|--repo) repo="$2"; shift 2 ;;
      --repo=*) repo="\${1#--repo=}"; shift ;;
      -R*) repo="\${1#-R}"; shift ;;
      *) shift ;;
    esac
  done
  if [[ -z "$repo" ]]; then
    remote_count=$(git remote | wc -l | tr -d ' ')
    if [[ "$remote_count" -gt 1 ]]; then
      echo "multiple remotes detected. Specify which repo to use by providing the -R or --repo argument" >&2
      exit 1
    fi
  fi
  printf '%b' ${JSON.stringify(secretsStdout)}
  exit 0
fi
# Workflow dispatch in dry-run is skipped cleanly in offline test
exit 1
`;

    it('passes origin repository to gh secret list when multiple remotes exist', () => {
      const argsLog = path.join(makeTempDir('dry-run-log-'), 'gh-args.log');
      const { repoDir, binDir, snippetPath } = setupRepoWithFakeGh({
        remotes: [
          ['origin', 'https://github.com/debugmcp/mcp-debugger.git'],
          ['upstream', 'https://github.com/someone-else/mcp-debugger.git']
        ],
        fakeGhBody: realisticMultiRemoteFakeGh(
          argsLog,
          'DOCKER_USERNAME\\t2026-01-01\\nDOCKER_PASSWORD\\t2026-01-01\\n'
        )
      });

      const res = spawnSync(BASH, [snippetPath], {
        cwd: repoDir,
        env: withPrependedPath(cleanGitEnv(), binDir),
        encoding: 'utf8',
        windowsHide: true
      });

      expect(res.status, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`).toBe(0);
      expect(res.stdout).toContain('GitHub secret DOCKER_USERNAME exists');
      expect(res.stdout).toContain('GitHub secret DOCKER_PASSWORD exists');
      const loggedCalls = fs.readFileSync(argsLog, 'utf8');
      expect(loggedCalls).toMatch(/secret list .*(-R|--repo)[ =]debugmcp\/mcp-debugger/);
    });

    it('parses SSH origin URLs and honours GH_REPO when set', () => {
      const argsLog = path.join(makeTempDir('dry-run-log-ssh-'), 'gh-args.log');
      const { repoDir, binDir, snippetPath } = setupRepoWithFakeGh({
        remotes: [
          ['origin', 'git@github.com:debugmcp/mcp-debugger.git'],
          ['fork', 'git@github.com:contributor/mcp-debugger.git']
        ],
        fakeGhBody: realisticMultiRemoteFakeGh(
          argsLog,
          'DOCKER_USERNAME\\t2026-01-01\\nDOCKER_PASSWORD\\t2026-01-01\\n'
        )
      });

      // 1. Without GH_REPO: derives debugmcp/mcp-debugger from SSH origin
      const fromOrigin = spawnSync(BASH, [snippetPath], {
        cwd: repoDir,
        env: withPrependedPath(cleanGitEnv(), binDir),
        encoding: 'utf8',
        windowsHide: true
      });
      expect(fromOrigin.status).toBe(0);
      expect(fs.readFileSync(argsLog, 'utf8')).toMatch(/secret list .*(-R|--repo)[ =]debugmcp\/mcp-debugger/);

      // 2. With GH_REPO: prefers GH_REPO over origin
      fs.writeFileSync(argsLog, '');
      const envWithGhRepo = { ...withPrependedPath(cleanGitEnv(), binDir), GH_REPO: 'custom-org/custom-repo' };
      const fromEnv = spawnSync(BASH, [snippetPath], {
        cwd: repoDir,
        env: envWithGhRepo,
        encoding: 'utf8',
        windowsHide: true
      });
      expect(fromEnv.status).toBe(0);
      expect(fs.readFileSync(argsLog, 'utf8')).toMatch(/secret list .*(-R|--repo)[ =]custom-org\/custom-repo/);
    });

    it('reports that secret listing failed with gh message instead of reporting secrets as missing', () => {
      const { repoDir, binDir, snippetPath } = setupRepoWithFakeGh({
        remotes: [['origin', 'https://github.com/debugmcp/mcp-debugger.git']],
        fakeGhBody: `
if [[ "\${1:-}" == "secret" && "\${2:-}" == "list" ]]; then
  echo "HTTP 401: Bad credentials (https://api.github.com/repos/debugmcp/mcp-debugger/actions/secrets)" >&2
  exit 1
fi
exit 1
`
      });

      const res = spawnSync(BASH, [snippetPath], {
        cwd: repoDir,
        env: withPrependedPath(cleanGitEnv(), binDir),
        encoding: 'utf8',
        windowsHide: true
      });

      expect(res.status).toBe(1);
      expect(res.stdout).toMatch(/listing failed|failed to list/i);
      expect(res.stdout).toContain('HTTP 401: Bad credentials');
      expect(res.stdout).not.toContain('GitHub secret DOCKER_USERNAME not found');
      expect(res.stdout).not.toContain('GitHub secret DOCKER_PASSWORD not found');
    });
  });

  describe('Version consistency for release.yml and pyproject.toml (issue #1273)', () => {
    const REPO_VERSIONED_PACKAGES = [
      'shared',
      'adapter-mock',
      'adapter-python',
      'adapter-ruby',
      'adapter-go',
      'adapter-java',
      'adapter-javascript',
      'adapter-rust',
      'adapter-dotnet',
      'adapter-cpp',
      'adapter-cobol',
      'adapter-dart',
      'codelldb-common',
      'mcp-debugger'
    ];
    const PLATFORM_PACKAGES = [
      'codelldb-win32-x64',
      'codelldb-darwin-x64',
      'codelldb-darwin-arm64',
      'codelldb-linux-x64',
      'codelldb-linux-arm64'
    ];

    function createVersionFixture(options: {
      rootVersion: string;
      dispatchDefaultRef: string;
      pyprojectVersion: string;
    }) {
      const dir = makeTempDir('dry-run-versions-');
      const { rootVersion, dispatchDefaultRef, pyprojectVersion } = options;
      const serverName = 'io.github.debugmcp/mcp-debugger';

      fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ name: 'mcp-debugger-monorepo', version: rootVersion }, null, 2) + '\n'
      );

      for (const pkg of REPO_VERSIONED_PACKAGES) {
        const pkgDir = path.join(dir, 'packages', pkg);
        fs.mkdirSync(pkgDir, { recursive: true });
        const extra = pkg === 'mcp-debugger' ? { mcpName: serverName } : {};
        fs.writeFileSync(
          path.join(pkgDir, 'package.json'),
          JSON.stringify({ name: `@debugmcp/${pkg}`, version: rootVersion, ...extra }, null, 2) + '\n'
        );
      }

      const pin = '1.12.3';
      fs.writeFileSync(
        path.join(dir, 'packages', 'codelldb-common', 'vendor-manifest.json'),
        JSON.stringify({ codelldb: { version: pin } }, null, 2) + '\n'
      );
      for (const pkg of PLATFORM_PACKAGES) {
        const pkgDir = path.join(dir, 'packages', pkg);
        fs.mkdirSync(pkgDir, { recursive: true });
        fs.writeFileSync(
          path.join(pkgDir, 'package.json'),
          JSON.stringify({ name: `@debugmcp/${pkg}`, version: pin }, null, 2) + '\n'
        );
      }

      fs.writeFileSync(
        path.join(dir, 'server.json'),
        JSON.stringify(
          {
            name: serverName,
            description: 'Step-through debugging for AI agents',
            version: rootVersion,
            packages: [
              {
                registryType: 'npm',
                identifier: '@debugmcp/mcp-debugger',
                version: rootVersion,
                transport: { type: 'stdio' }
              },
              {
                registryType: 'oci',
                identifier: `docker.io/debugmcp/mcp-debugger:${rootVersion}`,
                transport: { type: 'stdio' }
              }
            ]
          },
          null,
          2
        ) + '\n'
      );
      fs.writeFileSync(
        path.join(dir, 'Dockerfile'),
        `FROM node:22\nLABEL io.modelcontextprotocol.server.name="${serverName}"\n`
      );

      // Copy scripts needed by Section 1
      fs.mkdirSync(path.join(dir, 'scripts', 'lib'), { recursive: true });
      fs.copyFileSync(
        path.join(ROOT, 'scripts', 'check-mcp-registry-metadata.mjs'),
        path.join(dir, 'scripts', 'check-mcp-registry-metadata.mjs')
      );
      fs.copyFileSync(
        path.join(ROOT, 'scripts', 'sync-versions.cjs'),
        path.join(dir, 'scripts', 'sync-versions.cjs')
      );
      fs.copyFileSync(
        path.join(ROOT, 'scripts', 'lib', 'is-main.mjs'),
        path.join(dir, 'scripts', 'lib', 'is-main.mjs')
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
          `        default: '${dispatchDefaultRef}'`,
          ''
        ].join('\n')
      );

      // mcp_debugger_launcher/pyproject.toml
      fs.mkdirSync(path.join(dir, 'mcp_debugger_launcher'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'mcp_debugger_launcher', 'pyproject.toml'),
        [
          '[project]',
          'name = "debug-mcp-server-launcher"',
          `version = "${pyprojectVersion}"`,
          'description = "Launcher"',
          ''
        ].join('\n')
      );

      const snippetPath = path.join(dir, 'version-section.sh');
      fs.writeFileSync(
        snippetPath,
        sliceDryRunSection('# --- 1. Version consistency ---', '# --- 2. CHANGELOG')
      );

      return { dir, snippetPath };
    }

    function runVersionSection(cwd: string, snippetPath: string) {
      return spawnSync(BASH, [snippetPath], {
        cwd,
        env: { ...cleanGitEnv(), NODE_PATH: path.join(ROOT, 'node_modules') },
        encoding: 'utf8',
        windowsHide: true
      });
    }

    it('fails naming .github/workflows/release.yml and both values when workflow_dispatch default ref is stale', () => {
      const { dir, snippetPath } = createVersionFixture({
        rootVersion: '0.28.0-beta.1',
        dispatchDefaultRef: 'refs/tags/v0.27.0',
        pyprojectVersion: '0.28.0-beta.1'
      });

      const res = runVersionSection(dir, snippetPath);
      expect(res.status, res.stdout).toBe(1);
      expect(res.stdout).toContain('.github/workflows/release.yml');
      expect(res.stdout).toContain('refs/tags/v0.27.0');
      expect(res.stdout).toContain('refs/tags/v0.28.0-beta.1');
    });

    it('fails naming mcp_debugger_launcher/pyproject.toml and both values when pyproject version is stale', () => {
      const { dir, snippetPath } = createVersionFixture({
        rootVersion: '0.28.0-beta.1',
        dispatchDefaultRef: 'refs/tags/v0.28.0-beta.1',
        pyprojectVersion: '0.27.0'
      });

      const res = runVersionSection(dir, snippetPath);
      expect(res.status, res.stdout).toBe(1);
      expect(res.stdout).toContain('mcp_debugger_launcher/pyproject.toml');
      expect(res.stdout).toContain('0.27.0');
      expect(res.stdout).toContain('0.28.0-beta.1');
    });

    it('passes when release.yml default ref and pyproject.toml version match root package.json', () => {
      const { dir, snippetPath } = createVersionFixture({
        rootVersion: '0.28.0-beta.1',
        dispatchDefaultRef: 'refs/tags/v0.28.0-beta.1',
        pyprojectVersion: '0.28.0-beta.1'
      });

      const res = runVersionSection(dir, snippetPath);
      expect(res.status, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`).toBe(0);
    });

    it('passes on the checked-in repository tree', () => {
      const tmp = makeTempDir('dry-run-real-check-');
      const snippetPath = path.join(tmp, 'version-section.sh');
      fs.writeFileSync(
        snippetPath,
        sliceDryRunSection('# --- 1. Version consistency ---', '# --- 2. CHANGELOG')
      );

      const res = runVersionSection(ROOT, snippetPath);
      expect(res.status, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`).toBe(0);
    });

    it('holds across the full cut sequence: sync-versions -> prepare/restore pack cycle -> dry-run checks', () => {
      // Start at 0.27.0 with a CLI manifest lacking a trailing newline, then cut 9.9.9-beta.1
      const { dir, snippetPath } = createVersionFixture({
        rootVersion: '0.27.0',
        dispatchDefaultRef: 'refs/tags/v0.27.0',
        pyprojectVersion: '0.27.0'
      });
      fs.writeFileSync(path.join(dir, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");
      fs.copyFileSync(
        path.join(ROOT, 'scripts', 'prepare-pack.js'),
        path.join(dir, 'scripts', 'prepare-pack.js')
      );
      const cliPkgPath = path.join(dir, 'packages', 'mcp-debugger', 'package.json');
      const initialCliPkg = {
        name: '@debugmcp/mcp-debugger',
        mcpName: 'io.github.debugmcp/mcp-debugger',
        version: '0.27.0',
        optionalDependencies: { '@debugmcp/codelldb-linux-x64': 'workspace:*' },
        devDependencies: { '@debugmcp/shared': 'workspace:*' }
      };
      // Write without trailing newline, reproducing pre-#1270 main
      fs.writeFileSync(cliPkgPath, JSON.stringify(initialCliPkg, null, 2));
      for (const pkg of PLATFORM_PACKAGES) {
        const p = path.join(dir, 'packages', pkg, 'package.json');
        const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
        fs.writeFileSync(
          p,
          JSON.stringify({ ...parsed, os: ['linux'], cpu: ['x64'] }, null, 2) + '\n'
        );
      }

      const env = { ...cleanGitEnv(), NODE_PATH: path.join(ROOT, 'node_modules') };

      // 1. sync-versions.cjs 9.9.9-beta.1
      const syncRes = spawnSync(
        process.execPath,
        [path.join(dir, 'scripts', 'sync-versions.cjs'), '9.9.9-beta.1'],
        { cwd: dir, env, encoding: 'utf8', windowsHide: true }
      );
      expect(syncRes.status, syncRes.stderr).toBe(0);
      const syncedCliBytes = fs.readFileSync(cliPkgPath);
      expect(syncedCliBytes.toString('utf8').endsWith('\n')).toBe(true);

      // 2. prepare + restore pack cycle leaves CLI manifest byte-identical
      const prepRes = spawnSync(
        process.execPath,
        [path.join(dir, 'scripts', 'prepare-pack.js'), 'prepare'],
        { cwd: dir, env, encoding: 'utf8', windowsHide: true }
      );
      expect(prepRes.status, prepRes.stderr).toBe(0);
      const restRes = spawnSync(
        process.execPath,
        [path.join(dir, 'scripts', 'prepare-pack.js'), 'restore'],
        { cwd: dir, env, encoding: 'utf8', windowsHide: true }
      );
      expect(restRes.status, restRes.stderr).toBe(0);
      expect(fs.readFileSync(cliPkgPath)).toEqual(syncedCliBytes);

      // 3. release-dry-run.sh version consistency check passes on 9.9.9-beta.1
      const dryRunRes = runVersionSection(dir, snippetPath);
      expect(dryRunRes.status, `stdout:\n${dryRunRes.stdout}\nstderr:\n${dryRunRes.stderr}`).toBe(0);
      expect(dryRunRes.stdout).toContain('mcp_debugger_launcher/pyproject.toml version matches (9.9.9-beta.1)');
      expect(dryRunRes.stdout).toContain(
        '.github/workflows/release.yml workflow_dispatch.inputs.ref.default matches (refs/tags/v9.9.9-beta.1)'
      );
    });
  });
});
