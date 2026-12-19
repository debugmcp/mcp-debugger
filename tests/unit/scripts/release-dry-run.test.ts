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
function sliceDryRunSection(startMarker: string, endMarker: string, includeSummary = false): string {
  const full = fs.readFileSync(DRY_RUN_SCRIPT, 'utf8').replace(/\r\n/g, '\n');
  const preambleEnd = full.indexOf('# --- 1. Version consistency ---');
  const start = full.indexOf(startMarker);
  const end = full.indexOf(endMarker, start);
  const summaryStart = full.indexOf('# --- Summary ---');
  if (preambleEnd === -1 || start === -1 || end === -1 || summaryStart === -1) {
    throw new Error(`Could not slice markers (${startMarker} .. ${endMarker}) from release-dry-run.sh`);
  }
  const preamble = full.slice(0, preambleEnd);
  const section = full.slice(start, end);
  if (includeSummary) {
    const summary = full.slice(summaryStart);
    return `${preamble}\nROOT_VER="0.27.0"\n${section}\n${summary}\n`;
  }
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
      includeSummary?: boolean;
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
          '# Every package must already exist on npm',
          options.includeSummary ?? false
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

    it('passes the selected repository explicitly to all subsequent gh workflow/run calls on successful dispatch', () => {
      const callsLog = path.join(makeTempDir('dry-run-all-gh-calls-'), 'calls.log');
      const { repoDir, binDir, snippetPath } = setupRepoWithFakeGh({
        remotes: [
          ['origin', 'git@github.com:debugmcp/mcp-debugger.git'],
          ['upstream', 'git@github.com:other-org/mcp-debugger.git']
        ],
        includeSummary: true,
        fakeGhBody: `
cmd="\${1:-} \${2:-}"
shift 2 || true
repo_arg=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -R|--repo) repo_arg="$2"; shift 2 ;;
    --repo=*) repo_arg="\${1#--repo=}"; shift ;;
    -R*) repo_arg="\${1#-R}"; shift ;;
    *) shift ;;
  esac
done
echo "$cmd|arg=$repo_arg|env=\${GH_REPO:-}" >> ${JSON.stringify(callsLog.replace(/\\/g, '/'))}
if [[ -z "$repo_arg" ]]; then
  echo "missing explicit --repo argument for $cmd" >&2
  exit 1
fi
case "$cmd" in
  "secret list")
    printf 'DOCKER_USERNAME\\t2026-01-01\\nDOCKER_PASSWORD\\t2026-01-01\\n'
    ;;
  "workflow run")
    ;;
  "run list")
    echo "987654"
    ;;
  "run watch")
    ;;
  "run view")
    echo "docker-hub|success"
    ;;
  *)
    exit 1
    ;;
esac
`
      });

      // 1. Selected from origin in a multi-remote checkout
      const resOrigin = spawnSync(BASH, [snippetPath], {
        cwd: repoDir,
        env: { ...withPrependedPath(cleanGitEnv(), binDir), DRY_RUN_WORKFLOW_SLEEP_SECONDS: '0' },
        encoding: 'utf8',
        windowsHide: true
      });
      expect(resOrigin.status, `stdout:\n${resOrigin.stdout}\nstderr:\n${resOrigin.stderr}`).toBe(0);
      expect(resOrigin.stdout).toContain('docker-hub');
      expect(resOrigin.stdout).toContain('All checks passed.');
      const originCalls = fs.readFileSync(callsLog, 'utf8').trim().split('\n');
      expect(originCalls).toEqual([
        'secret list|arg=debugmcp/mcp-debugger|env=debugmcp/mcp-debugger',
        'workflow run|arg=debugmcp/mcp-debugger|env=debugmcp/mcp-debugger',
        'run list|arg=debugmcp/mcp-debugger|env=debugmcp/mcp-debugger',
        'run watch|arg=debugmcp/mcp-debugger|env=debugmcp/mcp-debugger',
        'run view|arg=debugmcp/mcp-debugger|env=debugmcp/mcp-debugger'
      ]);

      // 2. Selected from GH_REPO override
      fs.writeFileSync(callsLog, '');
      const resOverride = spawnSync(BASH, [snippetPath], {
        cwd: repoDir,
        env: {
          ...withPrependedPath(cleanGitEnv(), binDir),
          GH_REPO: 'override-org/override-repo',
          DRY_RUN_WORKFLOW_SLEEP_SECONDS: '0'
        },
        encoding: 'utf8',
        windowsHide: true
      });
      expect(resOverride.status, `stdout:\n${resOverride.stdout}\nstderr:\n${resOverride.stderr}`).toBe(0);
      const overrideCalls = fs.readFileSync(callsLog, 'utf8').trim().split('\n');
      expect(overrideCalls).toEqual([
        'secret list|arg=override-org/override-repo|env=override-org/override-repo',
        'workflow run|arg=override-org/override-repo|env=override-org/override-repo',
        'run list|arg=override-org/override-repo|env=override-org/override-repo',
        'run watch|arg=override-org/override-repo|env=override-org/override-repo',
        'run view|arg=override-org/override-repo|env=override-org/override-repo'
      ]);
    });

    it('guards gh run list and gh run view failures so set -e does not abort before the summary', () => {
      // 1. gh run list exits 1
      const listFail = setupRepoWithFakeGh({
        remotes: [['origin', 'https://github.com/debugmcp/mcp-debugger.git']],
        includeSummary: true,
        fakeGhBody: `
case "\${1:-} \${2:-}" in
  "secret list") printf 'DOCKER_USERNAME\\t2026-01-01\\nDOCKER_PASSWORD\\t2026-01-01\\n' ;;
  "workflow run") exit 0 ;;
  "run list") echo "HTTP 502: Bad Gateway" >&2; exit 1 ;;
  *) exit 1 ;;
esac
`
      });
      const resList = spawnSync(BASH, [listFail.snippetPath], {
        cwd: listFail.repoDir,
        env: { ...withPrependedPath(cleanGitEnv(), listFail.binDir), DRY_RUN_WORKFLOW_SLEEP_SECONDS: '0' },
        encoding: 'utf8',
        windowsHide: true
      });
      expect(resList.status).toBe(1);
      expect(resList.stdout).toContain('HTTP 502: Bad Gateway');
      expect(resList.stdout).toContain('Some checks failed.');

      // 2. gh run view exits 1
      const viewFail = setupRepoWithFakeGh({
        remotes: [['origin', 'https://github.com/debugmcp/mcp-debugger.git']],
        includeSummary: true,
        fakeGhBody: `
case "\${1:-} \${2:-}" in
  "secret list") printf 'DOCKER_USERNAME\\t2026-01-01\\nDOCKER_PASSWORD\\t2026-01-01\\n' ;;
  "workflow run") exit 0 ;;
  "run list") echo "777" ;;
  "run watch") exit 0 ;;
  "run view") echo "HTTP 503: Service Unavailable" >&2; exit 1 ;;
  *) exit 1 ;;
esac
`
      });
      const resView = spawnSync(BASH, [viewFail.snippetPath], {
        cwd: viewFail.repoDir,
        env: { ...withPrependedPath(cleanGitEnv(), viewFail.binDir), DRY_RUN_WORKFLOW_SLEEP_SECONDS: '0' },
        encoding: 'utf8',
        windowsHide: true
      });
      expect(resView.status).toBe(1);
      expect(resView.stdout).toContain('HTTP 503: Service Unavailable');
      expect(resView.stdout).toContain('Some checks failed.');
    });
  });

  describe('Version consistency and release.yml no-default check (issue #1273)', () => {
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

    function validReleaseYmlStub(options: {
      wdExtraLines?: string[];
      extraStepLines?: string[];
      guardRunLine?: string;
    } = {}): string {
      const guardRun =
        options.guardRunLine ??
        '      run: node scripts/check-release-ref.mjs "$RELEASE_REF" "$RELEASE_REF_TYPE"';
      return [
        'name: Release',
        '',
        'on:',
        '  push:',
        '    tags:',
        "      - 'v*.*.*'",
        '  workflow_dispatch:',
        ...(options.wdExtraLines ?? []),
        '',
        'jobs:',
        '  build-and-test:',
        '    steps:',
        '    - uses: actions/setup-java@v6',
        '    - uses: actions/setup-go@v7',
        '    - name: Check release ref is a tag',
        guardRun,
        '    - run: VERSION=${RELEASE_REF#refs/tags/v}',
        '    - run: node scripts/resolve-workspace-deps.cjs',
        ...(options.extraStepLines ?? []),
        ''
      ].join('\n');
    }

    function createVersionFixture(options: {
      rootVersion: string;
      pyprojectVersion: string;
      wdExtraLines?: string[];
      extraStepLines?: string[];
      guardRunLine?: string;
    }) {
      const dir = makeTempDir('dry-run-versions-');
      const { rootVersion, pyprojectVersion, wdExtraLines, extraStepLines, guardRunLine } = options;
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

      // Copy scripts needed by Sections 1 and 7
      fs.mkdirSync(path.join(dir, 'scripts', 'lib'), { recursive: true });
      for (const rel of [
        'check-mcp-registry-metadata.mjs',
        'sync-versions.cjs',
        'resolve-workspace-deps.cjs'
      ]) {
        fs.copyFileSync(path.join(ROOT, 'scripts', rel), path.join(dir, 'scripts', rel));
      }
      if (fs.existsSync(path.join(ROOT, 'scripts', 'check-release-ref.mjs'))) {
        fs.copyFileSync(
          path.join(ROOT, 'scripts', 'check-release-ref.mjs'),
          path.join(dir, 'scripts', 'check-release-ref.mjs')
        );
      }
      fs.copyFileSync(
        path.join(ROOT, 'scripts', 'lib', 'is-main.mjs'),
        path.join(dir, 'scripts', 'lib', 'is-main.mjs')
      );

      fs.mkdirSync(path.join(dir, '.github', 'workflows'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, '.github', 'workflows', 'release.yml'),
        validReleaseYmlStub({ wdExtraLines, extraStepLines, guardRunLine })
      );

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

      const versionSnippetPath = path.join(dir, 'version-section.sh');
      fs.writeFileSync(
        versionSnippetPath,
        sliceDryRunSection('# --- 1. Version consistency ---', '# --- 2. CHANGELOG')
      );

      const workflowSnippetPath = path.join(dir, 'workflow-section.sh');
      fs.writeFileSync(
        workflowSnippetPath,
        sliceDryRunSection('# --- 7. release.yml sanity checks ---', '# --- 8. Git state ---')
      );

      return { dir, versionSnippetPath, workflowSnippetPath };
    }

    function runSnippet(cwd: string, snippetPath: string) {
      return spawnSync(BASH, [snippetPath], {
        cwd,
        env: { ...cleanGitEnv(), NODE_PATH: path.join(ROOT, 'node_modules') },
        encoding: 'utf8',
        windowsHide: true
      });
    }

    it('fails Section 7 on unquoted/quoted inputs:, dot/bracket github.event.inputs, or a commented-out guard command', () => {
      for (const inputsHeader of ['    inputs:', '    "inputs":', "    'inputs':"]) {
        const withInputs = createVersionFixture({
          rootVersion: '0.28.0-beta.1',
          pyprojectVersion: '0.28.0-beta.1',
          wdExtraLines: [inputsHeader, '      ref:', '        required: false']
        });
        const resInputs = runSnippet(withInputs.dir, withInputs.workflowSnippetPath);
        expect(resInputs.status, `${inputsHeader} -> stdout:\n${resInputs.stdout}`).toBe(1);
        expect(resInputs.stdout).toMatch(/inputs/i);
      }

      for (const exprLine of [
        '    - run: echo "${{ github.event.inputs.ref }}"',
        '    - run: echo "${{ github.event.inputs[\'ref\'] }}"'
      ]) {
        const withInputsExpr = createVersionFixture({
          rootVersion: '0.28.0-beta.1',
          pyprojectVersion: '0.28.0-beta.1',
          extraStepLines: [exprLine]
        });
        const resExpr = runSnippet(withInputsExpr.dir, withInputsExpr.workflowSnippetPath);
        expect(resExpr.status, `${exprLine} -> stdout:\n${resExpr.stdout}`).toBe(1);
        expect(resExpr.stdout).toContain('github.event.inputs');
      }

      const commentedGuard = createVersionFixture({
        rootVersion: '0.28.0-beta.1',
        pyprojectVersion: '0.28.0-beta.1',
        guardRunLine:
          '      run: echo ok # node scripts/check-release-ref.mjs "$RELEASE_REF" "$RELEASE_REF_TYPE"'
      });
      const resGuard = runSnippet(commentedGuard.dir, commentedGuard.workflowSnippetPath);
      expect(resGuard.status, `commented guard -> stdout:\n${resGuard.stdout}`).toBe(1);
      expect(resGuard.stdout).toContain('check-release-ref.mjs');
    });

    it('passes Section 7 when workflow_dispatch has no inputs, no inputs.ref, and calls check-release-ref.mjs', () => {
      const { dir, workflowSnippetPath } = createVersionFixture({
        rootVersion: '0.28.0-beta.1',
        pyprojectVersion: '0.28.0-beta.1'
      });

      const res = runSnippet(dir, workflowSnippetPath);
      expect(res.status, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`).toBe(0);
    });

    it('fails naming mcp_debugger_launcher/pyproject.toml and both values when pyproject version is stale', () => {
      const { dir, versionSnippetPath } = createVersionFixture({
        rootVersion: '0.28.0-beta.1',
        pyprojectVersion: '0.27.0'
      });

      const res = runSnippet(dir, versionSnippetPath);
      expect(res.status, res.stdout).toBe(1);
      expect(res.stdout).toContain('mcp_debugger_launcher/pyproject.toml');
      expect(res.stdout).toContain('0.27.0');
      expect(res.stdout).toContain('0.28.0-beta.1');
    });

    it('passes Sections 1 and 7 on the checked-in repository tree', () => {
      const tmp = makeTempDir('dry-run-real-check-');
      const versionSnippetPath = path.join(tmp, 'version-section.sh');
      const workflowSnippetPath = path.join(tmp, 'workflow-section.sh');
      fs.writeFileSync(
        versionSnippetPath,
        sliceDryRunSection('# --- 1. Version consistency ---', '# --- 2. CHANGELOG')
      );
      fs.writeFileSync(
        workflowSnippetPath,
        sliceDryRunSection('# --- 7. release.yml sanity checks ---', '# --- 8. Git state ---')
      );

      const res1 = runSnippet(ROOT, versionSnippetPath);
      expect(res1.status, `stdout:\n${res1.stdout}\nstderr:\n${res1.stderr}`).toBe(0);

      const res7 = runSnippet(ROOT, workflowSnippetPath);
      expect(res7.status, `stdout:\n${res7.stdout}\nstderr:\n${res7.stderr}`).toBe(0);
    });

    it('holds across the full cut sequence: sync-versions -> prepare/restore pack cycle -> dry-run Sections 1 & 7', () => {
      const { dir, versionSnippetPath, workflowSnippetPath } = createVersionFixture({
        rootVersion: '0.27.0',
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

      // 3. release-dry-run.sh Sections 1 and 7 both pass on 9.9.9-beta.1 without touching release.yml
      const dryRun1 = runSnippet(dir, versionSnippetPath);
      expect(dryRun1.status, `stdout:\n${dryRun1.stdout}\nstderr:\n${dryRun1.stderr}`).toBe(0);
      expect(dryRun1.stdout).toContain('mcp_debugger_launcher/pyproject.toml version matches (9.9.9-beta.1)');

      const dryRun7 = runSnippet(dir, workflowSnippetPath);
      expect(dryRun7.status, `stdout:\n${dryRun7.stdout}\nstderr:\n${dryRun7.stderr}`).toBe(0);
    });
  });
});
