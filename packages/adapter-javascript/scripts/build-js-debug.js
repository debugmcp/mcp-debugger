#!/usr/bin/env node
/**
 * Vendor Microsoft js-debug vsDebugServer.js into vendor/js-debug
 *
 * - Fetches prebuilt artifact from GitHub releases (preferred); the pinned
 *   release in vendor-manifest.json is downloaded directly from
 *   releases/download (no GitHub API call, so no rate limit — issues #867/#813)
 * - Optional build-from-source fallback when explicitly enabled
 * - Cross-platform (Windows/macOS/Linux), Node 18+ (uses global fetch)
 * - Deterministic output:
 *    - vendor/js-debug/vsDebugServer.js
 *    - vendor/js-debug/vsDebugServer.js.sha256
 *    - vendor/js-debug/manifest.json (read back on the next run: a vendored
 *      version other than the requested one is re-vendored — issue #1049)
 *
 * Environment variables:
 *   - JS_DEBUG_VERSION: tag or 'latest' (default: the pin in vendor-manifest.json)
 *   - GH_TOKEN: GitHub token to avoid API rate limits (optional; only the API
 *     path — 'latest' or a version override — is subject to them)
 *   - JS_DEBUG_FORCE_REBUILD: 'true' to ignore cache and refetch
 *   - JS_DEBUG_BUILD_FROM_SOURCE: 'true' to build from source if prebuilt fetch fails or is desired
 *
 * Exit codes:
 *   - 0 on success or cache-hit
 *   - non-zero with actionable error message on failure
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { extract as tarExtract } from 'tar';
import yauzl from 'yauzl';
import { createZipExtractor } from '../../../scripts/lib/extract-zip.mjs';
import { ensureDir, copy as fsxCopy } from 'fs-extra';
import {
  selectBestAsset,
  normalizePath,
  pinnedAssetCandidate,
  vendoredArtifactIsCurrent,
  pinnedDerivedDigest
} from './lib/js-debug-helpers.js';
import { determineVendoringPlan } from './lib/vendor-strategy.js';

const extractZip = createZipExtractor(yauzl);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');

// Pinned upstream release + expected digests (supply-chain integrity).
// Downloaded assets are verified against this committed manifest; a version
// override away from the pin requires JS_DEBUG_ALLOW_UNPINNED=true.
const PIN_MANIFEST_FILE = path.join(PKG_ROOT, 'vendor-manifest.json');
const PIN = JSON.parse(fs.readFileSync(PIN_MANIFEST_FILE, 'utf8'))['js-debug'];
const ALLOW_UNPINNED = (process.env.JS_DEBUG_ALLOW_UNPINNED || '').trim() === 'true';

const VERSION = process.env.JS_DEBUG_VERSION || PIN.version;
const FORCE = (process.env.JS_DEBUG_FORCE_REBUILD || '').trim() === 'true';
const GH_TOKEN = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '';
const VENDOR_DIR = path.join(PKG_ROOT, 'vendor', 'js-debug');
const VENDOR_FILE = path.join(VENDOR_DIR, 'vsDebugServer.js');
const VENDOR_FILE_CJS = path.join(VENDOR_DIR, 'vsDebugServer.cjs');
const CHECKSUM_FILE = VENDOR_FILE + '.sha256';
const MANIFEST_FILE = path.join(VENDOR_DIR, 'manifest.json');

const REPO_OWNER = 'microsoft';
const REPO_NAME = 'vscode-js-debug';
const API_BASE = 'https://api.github.com';

function logInfo(msg) {
  process.stdout.write(`[js-debug vendor] ${msg}\n`);
}
function logWarn(msg) {
  process.stderr.write(`[js-debug vendor][warn] ${msg}\n`);
}
function logError(msg) {
  process.stderr.write(`[js-debug vendor][error] ${msg}\n`);
}

/**
 * Abortable fetch with timeout and headers
 * Retries handled by caller
 */
async function fetchJsonWithTimeout(url, { signal, headers = {} } = {}) {
  const resp = await fetch(url, {
    method: 'GET',
    headers: {
      'Accept': 'application/vnd.github+json',
      'User-Agent': 'debugmcp/adapter-javascript',
      ...(GH_TOKEN ? { 'Authorization': `Bearer ${GH_TOKEN}` } : {}),
      ...headers
    },
    signal
  });
  const text = await resp.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // ignore parse error; will report body text if needed
  }
  return { resp, data, text };
}

function delay(ms) {
  return new Promise(res => setTimeout(res, ms));
}

function makeTmpDir(prefix = 'js-debug-') {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function safeRmRf(p) {
  try {
    await fsp.rm(p, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

/**
 * Get GitHub release JSON either /releases/latest or /releases/tags/:tag
 * Retries on transient errors (HTTP 5xx, network), not on 404 tag-not-found.
 */
async function getRelease(version) {
  const url = version === 'latest'
    ? `${API_BASE}/repos/${REPO_OWNER}/${REPO_NAME}/releases/latest`
    : `${API_BASE}/repos/${REPO_OWNER}/${REPO_NAME}/releases/tags/${encodeURIComponent(version)}`;

  const maxAttempts = 3;
  const timeoutMs = 30_000;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const { resp, data, text } = await fetchJsonWithTimeout(url, { signal: controller.signal });
      clearTimeout(t);

      if (resp.status === 200) {
        return data;
      }

      // Handle 404 tag not found without retry
      if (resp.status === 404) {
        const bodyMsg = data?.message || text || 'Tag not found';
        throw new Error(`GitHub release not found for '${version}'. ${bodyMsg}`);
      }

      if (resp.status === 403) {
        const rate = {
          limit: resp.headers.get('X-RateLimit-Limit'),
          remaining: resp.headers.get('X-RateLimit-Remaining'),
          reset: resp.headers.get('X-RateLimit-Reset')
        };
        const bodyMsg = data?.message || text || 'Forbidden';
        throw new Error(
          `GitHub API returned 403 (rate limited or forbidden). ${bodyMsg}\n` +
          `RateLimit: limit=${rate.limit}, remaining=${rate.remaining}, reset=${rate.reset}\n` +
          `Tip: set GH_TOKEN to increase rate limits, or pin JS_DEBUG_VERSION to a specific tag.`
        );
      }

      // Other non-200 responses: retry for 5xx, otherwise throw
      if (resp.status >= 500 && resp.status < 600) {
        throw new Error(`GitHub API ${resp.status} ${resp.statusText || ''}`);
      } else {
        const bodyMsg = data?.message || text || `HTTP ${resp.status}`;
        throw new Error(`GitHub API error: ${bodyMsg}`);
      }
    } catch (err) {
      clearTimeout(t);
      if (attempt === maxAttempts) {
        throw err;
      }
      // exponential backoff
      const backoff = Math.floor(500 * Math.pow(2, attempt - 1));
      logWarn(`Release fetch failed (attempt ${attempt}/${maxAttempts}): ${(err && err.message) || err}. Retrying in ${backoff}ms...`);
      await delay(backoff);
    }
  }
  throw new Error('Unexpected: getRelease exhausted retries.');
}

async function downloadWithRetries(url, destFile) {
  const maxAttempts = 3;
  const timeoutMs = 30_000;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(url, {
        headers: {
          'User-Agent': 'debugmcp/adapter-javascript',
          ...(GH_TOKEN ? { 'Authorization': `Bearer ${GH_TOKEN}` } : {})
        },
        signal: controller.signal
      });

      if (!resp.ok) {
        const status = resp.status;
        const statusText = resp.statusText || '';
        if (status === 403) {
          throw new Error(
            `Download failed: HTTP 403 ${statusText} (${url}). Tip: set GH_TOKEN to increase rate limits.\n` +
            ` - Windows (cmd):  set GH_TOKEN=xxxxx && pnpm -w -F @debugmcp/adapter-javascript run build:adapter\n` +
            ` - Bash:           GH_TOKEN=xxxxx pnpm -w -F @debugmcp/adapter-javascript run build:adapter`
          );
        }
        throw new Error(`Download failed: HTTP ${status} ${statusText} (${url})`);
      }

      const buf = Buffer.from(await resp.arrayBuffer());
      const cl = resp.headers.get('content-length');
      if (cl && buf.length !== Number(cl)) {
        throw new Error(`Download size mismatch: expected ${Number(cl)}, got ${buf.length}`);
      }
      await fsp.writeFile(destFile, buf);

      clearTimeout(t);
      return;
    } catch (err) {
      clearTimeout(t);
      if (attempt === maxAttempts) {
        throw err;
      }
      const backoff = Math.floor(500 * Math.pow(2, attempt - 1));
      logWarn(`Download failed (attempt ${attempt}/${maxAttempts}): ${(err && err.message) || err}. Retrying in ${backoff}ms...`);
      await delay(backoff);
    }
  }
}

async function extractArchive(archiveFile, type, outDir) {
  await ensureDir(outDir);
  if (type === 'tgz') {
    await tarExtract({
      file: archiveFile,
      cwd: path.resolve(outDir),
      // tar 8 keeps the promise-based file API; never enable preservePaths.
      preservePaths: false,
      // Keep structure; do not strip
      strict: true
    });
  } else if (type === 'zip') {
    await extractZip(archiveFile, { dir: outDir });
  } else {
    throw new Error(`Unsupported archive type: ${type}`);
  }
}


async function sampleFiles(rootDir, limit) {
  const out = [];
  const queue = [rootDir];
  while (queue.length && out.length < limit) {
    const dir = queue.shift();
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        queue.push(full);
      } else if (ent.isFile()) {
        out.push(full);
        if (out.length >= limit) break;
      }
    }
  }
  return out;
}
 
/**
 * Locate the DAP server entry within extracted or built contents and normalize to our canonical filename.
 * Prefers, in order:
 *  - dist/vsDebugServer.js (Node/CJS bundle)
 *  - dist/src/dapDebugServer.js (built from source on newer tags)
 *  - extension/src/dapDebugServer.js (VSIX packaging)
 *  - js-debug/src/dapDebugServer.js (prebuilt js-debug-dap archives)
 * Falls back to BFS search for any file named dapDebugServer.js or vsDebugServer.js.
 */
async function findServerEntry(rootDir) {
  const candidates = [
    // Prefer Node/CJS bundle first when available
    'dist/vsDebugServer.js',
    // Then look for built-from-source ESM entry that may still work under CJS wrapper
    'dist/src/dapDebugServer.js',
    // VSIX packaging
    'extension/src/dapDebugServer.js',
    // Fallback to source ESM (may require wrapper)
    'js-debug/src/dapDebugServer.js'
  ];
  for (const rel of candidates) {
    const abs = path.join(rootDir, rel);
    try {
      const st = await fsp.stat(abs);
      if (st.isFile()) {
        return { abs, rel: normalizePath(rel) };
      }
    } catch {
      // continue
    }
  }
 
  // Fallback: BFS for filenames
  const targetNames = new Set(['dapDebugServer.js', 'vsDebugServer.js']);
  const queue2 = [rootDir];
  while (queue2.length) {
    const dir = queue2.shift();
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        queue2.push(full);
      } else if (ent.isFile() && targetNames.has(ent.name)) {
        const rel = normalizePath(path.relative(rootDir, full));
        return { abs: full, rel };
      }
    }
  }
 
  const sample = await sampleFiles(rootDir, 30);
  throw new Error(
    'No DAP server entry found after extraction/build. Expected dapDebugServer.js (newer tags) or vsDebugServer.js (older tags).\n' +
    `Sample files under ${normalizePath(rootDir)}:\n` +
    sample.map(s => ` - ${normalizePath(s)}`).join('\n')
  );
}
 
async function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  await new Promise((resolve, reject) => {
    const rs = fs.createReadStream(filePath);
    rs.on('error', reject);
    rs.on('end', resolve);
    rs.on('data', (chunk) => hash.update(chunk));
  });
  return hash.digest('hex');
}

async function writeChecksum(filePath, checksumPath) {
  const sha = await sha256File(filePath);
  await fsp.writeFile(checksumPath, `${sha}\n`, 'utf8');
  return sha;
}

async function writeManifest({ source, repo, version, asset, sha256, original }) {
  const manifest = {
    source,
    repo,
    version,
    asset,
    sha256,
    ...(original ? { original } : {})
  };
  await fsp.writeFile(MANIFEST_FILE, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
}

/** The manifest a previous vendoring wrote beside the artifact, or null when there is none or it is unreadable. */
function readVendoredManifest() {
  try {
    return JSON.parse(fs.readFileSync(MANIFEST_FILE, 'utf8'));
  } catch {
    return null;
  }
}

/** Collect a spawned child's output; resolve on exit code 0. */
function settleChild(child, label) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    if (child.stdout) child.stdout.on('data', d => (stdout += d.toString()));
    if (child.stderr) child.stderr.on('data', d => (stderr += d.toString()));

    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${label} failed with code ${code}\n${stderr}`));
    });
  });
}

/** Spawn a command without a shell, returning stdout on success. */
function execCmd(cmd, args, opts = {}) {
  const child = spawn(cmd, args, {
    windowsHide: true,
    cwd: opts.cwd || PKG_ROOT,
    stdio: opts.stdio || 'pipe',
    shell: false,
    ...(opts.env ? { env: opts.env } : {})
  });
  return settleChild(child, `${cmd} ${args.join(' ')}`);
}

// The package managers a source build runs. On Windows each is a batch shim
// (npm.cmd, ...), which Node spawns only through a shell, so a tool's arguments
// are fixed words: every caller passes literals, and they are checked again here.
const PACKAGE_TOOLS = new Set(['npm', 'npx', 'yarn', 'pnpm']);
const TOOL_ARG = /^[A-Za-z0-9._=-]+$/;

/** Run a package manager with fixed arguments, returning stdout on success. */
function execTool(tool, args, opts = {}) {
  if (!PACKAGE_TOOLS.has(tool)) {
    return Promise.reject(new Error(`unknown package tool ${JSON.stringify(tool)}`));
  }
  if (process.platform !== 'win32') return execCmd(tool, args, opts);
  const unsafe = args.find(a => !TOOL_ARG.test(a));
  if (unsafe !== undefined) {
    return Promise.reject(new Error(`refusing to pass ${JSON.stringify(unsafe)} to ${tool} through a shell`));
  }
  // Through a shell Node only concatenates the arguments (DEP0190), so the
  // checked words are joined here.
  const child = spawn([`${tool}.cmd`, ...args].join(' '), [], {
    windowsHide: true,
    cwd: opts.cwd || PKG_ROOT,
    stdio: opts.stdio || 'pipe',
    shell: true,
    ...(opts.env ? { env: opts.env } : {})
  });
  return settleChild(child, `${tool} ${args.join(' ')}`);
}

async function isToolAvailable(tool) {
  try {
    await execTool(tool, ['--version']);
    return true;
  } catch {
    return false;
  }
}

async function detectRepoPackageManager(repoDir) {
  // Prefer yarn if yarn.lock present and yarn is available
  const hasYarnLock = fs.existsSync(path.join(repoDir, 'yarn.lock'));
  const yarnOk = await isToolAvailable('yarn');
  if (hasYarnLock && yarnOk) return 'yarn';

  // Next prefer pnpm if pnpm-lock.yaml present and pnpm is available
  const hasPnpmLock = fs.existsSync(path.join(repoDir, 'pnpm-lock.yaml'));
  const pnpmOk = await isToolAvailable('pnpm');
  if (hasPnpmLock && pnpmOk) return 'pnpm';
 
  // Otherwise fall back to npm
  return 'npm';
}

/**
 * Build from source fallback. Invoked when explicitly requested, or as a
 * fallback when the prebuilt release download fails.
 */
async function buildFromSource(version) {
  const tmp = await makeTmpDir('js-debug-src-');
  logInfo(`Building from source in ${normalizePath(tmp)} ...`);
  try {
    const repoUrl = `https://github.com/${REPO_OWNER}/${REPO_NAME}.git`;
    const branchArg = version === 'latest' ? [] : ['--branch', version];
    await execCmd('git', ['clone', '--depth', '1', ...branchArg, repoUrl, tmp], { stdio: 'inherit' });

    const pm = await detectRepoPackageManager(tmp);
    logInfo(`Using package manager: ${pm}`);

    if (pm === 'yarn') {
      await execTool('yarn', ['install', '--frozen-lockfile'], { cwd: tmp, stdio: 'inherit', env: { ...process.env, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1' } });
    } else if (pm === 'pnpm') {
      await execTool('pnpm', ['install'], { cwd: tmp, stdio: 'inherit', env: { ...process.env, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1' } });
    } else {
      // Use npm ci if lockfile present; else npm install
      const useCi = fs.existsSync(path.join(tmp, 'package-lock.json'));
      await execTool('npm', [useCi ? 'ci' : 'install', '--legacy-peer-deps'], { cwd: tmp, stdio: 'inherit', env: { ...process.env, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1' } });
    }
 
    // Build bundle
    if (pm === 'yarn') {
      await execTool('yarn', ['gulp', 'vsDebugServerBundle'], { cwd: tmp, stdio: 'inherit' });
    } else {
      await execTool('npx', ['gulp', 'vsDebugServerBundle'], { cwd: tmp, stdio: 'inherit' });
    }

    // Locate built server entry and normalize
    const candidate = path.join(tmp, 'dist', 'vsDebugServer.js');
    const sourcePath = fs.existsSync(candidate) ? candidate : (await findServerEntry(tmp)).abs;

    // Copy to a permanent location before the temp directory is cleaned up
    const permanentDir = await makeTmpDir('js-debug-built-');
    const permanentPath = path.join(permanentDir, path.basename(sourcePath));
    await fsp.copyFile(sourcePath, permanentPath);
    return permanentPath;
  } finally {
    await safeRmRf(tmp);
  }
}

async function findAllByBasename(rootDir, targetNames) {
  const found = [];
  const queue = [rootDir];
  while (queue.length) {
    const dir = queue.shift();
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        queue.push(full);
      } else if (ent.isFile() && targetNames.has(ent.name)) {
        found.push(full);
      }
    }
  }
  return found;
}

async function main() {
  // Allow skipping vendoring entirely (e.g., in CI where it's handled separately)
  if ((process.env.SKIP_ADAPTER_VENDOR || '').trim().toLowerCase() === 'true') {
    logInfo('Skipping vendoring (SKIP_ADAPTER_VENDOR=true)');
    process.exitCode = 0;
    return;
  }

  // Idempotent skip only if the artifact, its required sidecars AND the version
  // the vendored manifest names all match what this run would vendor. The
  // existence check alone kept a bumped pin invisible on every checkout that
  // had vendored once — and in a Docker image built from one (issue #1049).
  const bootloaderRequired = path.join(VENDOR_DIR, 'bootloader.js');
  const hashRequired = path.join(VENDOR_DIR, 'hash.js');
  if (!FORCE && fs.existsSync(VENDOR_FILE) && fs.existsSync(bootloaderRequired) && fs.existsSync(hashRequired)) {
    const verdict = vendoredArtifactIsCurrent(readVendoredManifest(), VERSION, process.env);
    if (verdict.current) {
      logInfo(`Artifact already present at ${normalizePath(VENDOR_FILE)} with required sidecars (bootloader.js, hash.js); ${verdict.reason}. Set JS_DEBUG_FORCE_REBUILD=true to rebuild.`);
      process.exitCode = 0;
      return;
    }
    logInfo(`Artifact present at ${normalizePath(VENDOR_FILE)} but ${verdict.reason}; re-vendoring.`);
  }
  if (!FORCE && fs.existsSync(VENDOR_FILE) && (!fs.existsSync(bootloaderRequired) || !fs.existsSync(hashRequired))) {
    const missing = [
      !fs.existsSync(bootloaderRequired) ? 'bootloader.js' : null,
      !fs.existsSync(hashRequired) ? 'hash.js' : null
    ].filter(Boolean).join(', ');
    logWarn(`Artifact present but required sidecars missing (${missing}); proceeding to re-vendor to restore sidecars.`);
  }

  await ensureDir(VENDOR_DIR);

  const plan = determineVendoringPlan(process.env);
  if (plan.mode === 'local') {
    const localPath = plan.localPath;
    try {
      const stat = await fsp.stat(localPath);
      if (!stat.isFile()) {
        throw new Error(`JS_DEBUG_LOCAL_PATH does not point to a file: ${normalizePath(localPath)}`);
      }
      const base = path.basename(localPath);
      if (base !== 'vsDebugServer.js' && base !== 'dapDebugServer.js') {
        logWarn(`JS_DEBUG_LOCAL_PATH basename is '${base}'. Expected 'dapDebugServer.js' or 'vsDebugServer.js'. Proceeding to copy and normalize.`);
      }
    } catch (e) {
      logError(`Invalid JS_DEBUG_LOCAL_PATH: ${(e && e.message) || e}`);
      logError('Example usage:\n' +
        ' - Windows (cmd):  cmd /c "set JS_DEBUG_FORCE_REBUILD=true && set JS_DEBUG_LOCAL_PATH=C:\\\\path\\\\to\\\\vsDebugServer.js && pnpm -w -F @debugmcp/adapter-javascript run build:adapter"\n' +
        ' - Bash:           JS_DEBUG_FORCE_REBUILD=true JS_DEBUG_LOCAL_PATH=/abs/path/vsDebugServer.js pnpm -w -F @debugmcp/adapter-javascript run build:adapter');
      process.exitCode = 1;
      return;
    }

    await ensureDir(VENDOR_DIR);
    await fsp.copyFile(localPath, VENDOR_FILE);
    // Also emit a .cjs copy to force CommonJS execution regardless of parent package type
    try { await fsp.copyFile(VENDOR_FILE, VENDOR_FILE_CJS); } catch { /* best effort: the .cjs twin is a convenience copy */ }
    const sha = await writeChecksum(VENDOR_FILE, CHECKSUM_FILE);
    await writeManifest({
      source: 'local',
      repo: `${REPO_OWNER}/${REPO_NAME}`,
      version: 'local-override',
      asset: 'local-path',
      sha256: sha,
      original: normalizePath(localPath)
    });
    const size = (await fsp.stat(VENDOR_FILE)).size;
    logInfo(`Success (local override): vendored vsDebugServer.js (${size} bytes)`);
    logInfo(` - path: ${normalizePath(VENDOR_FILE)}`);
    logInfo(` - sha256: ${sha}`);
    process.exitCode = 0;
    return;
  }

  let tmpDir;
  let resolvedVersion = VERSION;
  try {
    // Attempt prebuilt path first
    tmpDir = await makeTmpDir('js-debug-dl-');

    // The pinned release's asset is downloaded straight from
    // github.com/<repo>/releases/download/, which is outside the GitHub REST
    // quota (60/h per IP unauthenticated — exhausted on shared CI runners and
    // inside Docker builds, issues #867/#813). The API is asked only when the
    // pin cannot name the asset, or when the direct download fails (an
    // upstream re-release under another name), so the behaviour for 'latest'
    // and version overrides is unchanged.
    let best = null;
    let archiveFile = null;
    const pinned = pinnedAssetCandidate(PIN, VERSION);
    if (pinned) {
      archiveFile = path.join(tmpDir, `asset.${pinned.type === 'tgz' ? 'tgz' : 'zip'}`);
      logInfo(`Pinned release ${VERSION}: downloading ${pinned.name} directly (no GitHub API call) ...`);
      try {
        await downloadWithRetries(pinned.url, archiveFile);
        best = pinned;
      } catch (err) {
        logWarn(`Direct download of the pinned asset failed: ${(err && err.message) || err}. Falling back to the GitHub release API.`);
      }
    }

    if (!best) {
      logInfo(`Fetching GitHub release '${VERSION}' for ${REPO_OWNER}/${REPO_NAME} ...`);
      const release = await getRelease(VERSION);
      if (release?.tag_name) {
        resolvedVersion = release.tag_name;
      }

      const assets = Array.isArray(release?.assets) ? release.assets : [];
      best = selectBestAsset(assets);
      archiveFile = path.join(tmpDir, `asset.${best.type === 'tgz' ? 'tgz' : 'zip'}`);

      logInfo(`Selected asset: ${best.name} (${best.type}). Downloading...`);
      await downloadWithRetries(best.url, archiveFile);
    }

    // Supply-chain integrity gate: verify the downloaded archive against the
    // committed digest pin before extracting anything from it. GitHub release
    // assets are mutable, so "same tag" does not imply "same bytes".
    const archiveSha = await sha256File(archiveFile);
    const expectedSha = PIN.assets?.[best.name];
    if (expectedSha) {
      if (archiveSha !== expectedSha) {
        throw new Error(
          `Integrity check FAILED for ${best.name}: expected sha256 ${expectedSha}, got ${archiveSha}. ` +
          'The upstream release asset does not match the pinned digest in vendor-manifest.json. ' +
          'Do NOT bypass this without investigating; if a deliberate upstream re-release is confirmed, update vendor-manifest.json.'
        );
      }
      logInfo(`Integrity check passed: ${best.name} matches pinned sha256.`);
    } else if (ALLOW_UNPINNED) {
      logWarn(`UNPINNED asset ${best.name} (sha256 ${archiveSha}) — allowed by JS_DEBUG_ALLOW_UNPINNED. Pin it in vendor-manifest.json before shipping.`);
    } else {
      throw new Error(
        `Asset ${best.name} has no pinned digest in vendor-manifest.json. ` +
        'Set JS_DEBUG_ALLOW_UNPINNED=true only for local experiments; releases must pin the digest.'
      );
    }

    const extractDir = path.join(tmpDir, 'extract');
    await extractArchive(archiveFile, best.type, extractDir);

    logInfo('Locating DAP server entry in extracted contents...');
    const found = await findServerEntry(extractDir);

    // The derived digest binds the archive pin to WHICH file was picked out of
    // it (issue #1049). Enforced exactly when the archive digest was: an
    // allowed unpinned experiment reports the digest instead, for recording.
    const serverSha = await sha256File(found.abs);
    const expectedServerSha = pinnedDerivedDigest(PIN, Boolean(expectedSha), path.basename(VENDOR_FILE));
    if (expectedServerSha) {
      if (serverSha !== expectedServerSha) {
        throw new Error(
          `Integrity check FAILED for ${normalizePath(found.rel)}: expected sha256 ${expectedServerSha}, got ${serverSha}. ` +
          'The server file inside the pinned archive does not match the derived digest in vendor-manifest.json. ' +
          'Do NOT bypass this without investigating; if the pin was updated deliberately, record the new derived digest too.'
        );
      }
      logInfo(`Integrity check passed: ${normalizePath(found.rel)} matches the pinned derived digest.`);
    } else {
      logWarn(`UNPINNED server file ${normalizePath(found.rel)} (sha256 ${serverSha}) — record it under derived["${path.basename(VENDOR_FILE)}"] in vendor-manifest.json before shipping.`);
    }

  // Copy artifact normalized to canonical filename
  await ensureDir(VENDOR_DIR);
  await fsp.copyFile(found.abs, VENDOR_FILE);
  // Also emit a .cjs copy to force CommonJS execution regardless of parent package type
  try { await fsp.copyFile(VENDOR_FILE, VENDOR_FILE_CJS); } catch { /* best effort: the .cjs twin is a convenience copy */ }
  // Copy known sidecar assets required by js-debug runtime (wasm, maps, json, native, and JS sidecars)
  try {
    const serverDir = path.dirname(found.abs);
    const baseName = path.basename(found.abs);
    const names = await fsp.readdir(serverDir);
    for (const name of names) {
      if (name === baseName) continue;
      const ext = path.extname(name).toLowerCase();
      // Copy required runtime sidecars:
      // - binary/metadata assets (.wasm/.map/.json/.node)
      // - critical JS sidecars used by js-debug node launcher (bootloader.js, watchdog.js)
      if (
        ext === '.wasm' ||
        ext === '.map' ||
        ext === '.json' ||
        ext === '.node' ||
        name === 'bootloader.js' ||
        name === 'watchdog.js' ||
        name === 'hash.js'
      ) {
        await fsp.copyFile(path.join(serverDir, name), path.join(VENDOR_DIR, name));
      }
    }
  } catch {
    // ignore; missing sidecars will surface at runtime
    void 0;
  }

  // Ensure critical JS sidecars (bootloader/watchdog/hash) are vendored to root
  try {
    const supportTargets = new Set(['bootloader.js', 'watchdog.js', 'hash.js']);
    const hits = await findAllByBasename(extractDir, supportTargets);
    for (const src of hits) {
      const base = path.basename(src);
      try { await fsp.copyFile(src, path.join(VENDOR_DIR, base)); } catch (err) { logWarn(`Support sidecar copy failed: ${(err && err.message) || err}`); }
    }
  } catch (err) { logWarn(`Support sidecar search failed: ${(err && err.message) || err}`); }

  // Build-time hard check for critical sidecars
  const requiredSidecars = ['bootloader.js', 'hash.js'];
  const missingSidecars = [];
  for (const f of requiredSidecars) {
    try { await fsp.stat(path.join(VENDOR_DIR, f)); } catch { missingSidecars.push(f); }
  }
  if (missingSidecars.length) {
    throw new Error(
      'Vendoring error: missing required sidecars: ' + missingSidecars.join(', ') + '. ' +
      'Archive layout may have changed. ' +
      'Action items:\n' +
      ' - Inspect js-debug artifact; ensure src/bootloader.js and hash.js exist.\n' +
      ' - Optionally set JS_DEBUG_BUILD_FROM_SOURCE=true or pin JS_DEBUG_VERSION.'
    );
  }
 
  // Copy 'vendor' subdirectory if present (contains acorn.js, etc.)
  try {
    const vendorSrc = path.join(path.dirname(found.abs), 'vendor');
    const st = await fsp.stat(vendorSrc).catch(() => null);
    if (st && st.isDirectory()) {
      await fsxCopy(vendorSrc, path.join(VENDOR_DIR, 'vendor'), { overwrite: true });
    }
  } catch {
    // ignore missing vendor dir
    void 0;
  }

  // Ensure local package.json forces CommonJS
  try {
    const pkgJsonPath = path.join(VENDOR_DIR, 'package.json');
    const pkgJson = {
      name: 'vendored-js-debug-runtime',
      private: true,
      type: 'commonjs',
      version: '0.0.0',
      description: 'Local boundary to force Node to treat js-debug as CommonJS'
    };
    await fsp.writeFile(pkgJsonPath, JSON.stringify(pkgJson, null, 2) + '\n', 'utf8');
  } catch {
    // ignore write errors
    void 0;
  }

  // Write checksum and manifest. The copy is byte for byte the server file
  // verified above, so its digest is written rather than computed again.
    await fsp.writeFile(CHECKSUM_FILE, `${serverSha}\n`, 'utf8');
    const sha = serverSha;
    await writeManifest({
      source: 'prebuilt',
      repo: `${REPO_OWNER}/${REPO_NAME}`,
      version: resolvedVersion,
      asset: best.name,
      sha256: sha,
      original: normalizePath(found.rel)
    });

    const size = (await fsp.stat(VENDOR_FILE)).size;
    logInfo(`Success: vendored vsDebugServer.js (${size} bytes)`);
    logInfo(` - path: ${normalizePath(VENDOR_FILE)}`);
    logInfo(` - sha256: ${sha}`);
    logInfo(` - version: ${resolvedVersion}`);

    // If explicitly requested, build from source and override the prebuilt artifact.
    if (plan.mode === 'prebuilt-then-source') {
      logInfo('JS_DEBUG_BUILD_FROM_SOURCE=true detected: building from source and overriding prebuilt...');
      try {
        const builtPath = await buildFromSource(resolvedVersion);
        await ensureDir(VENDOR_DIR);
        await fsp.copyFile(builtPath, VENDOR_FILE);
        // Also emit a .cjs copy to force CommonJS execution regardless of parent package type
        try { await fsp.copyFile(VENDOR_FILE, VENDOR_FILE_CJS); } catch { /* best effort: the .cjs twin is a convenience copy */ }
        // Copy sidecar assets from the same directory as the built server file
        try {
          const serverDir = path.dirname(builtPath);
          const baseName = path.basename(builtPath);
          const names = await fsp.readdir(serverDir);
          for (const name of names) {
            if (name === baseName) continue;
            const ext = path.extname(name).toLowerCase();
            if (ext === '.wasm' || ext === '.map' || ext === '.json' || ext === '.node') {
              await fsp.copyFile(path.join(serverDir, name), path.join(VENDOR_DIR, name));
            }
          }
        } catch {
          // ignore; missing sidecars will surface at runtime
          void 0;
        }
        const sha2 = await writeChecksum(VENDOR_FILE, CHECKSUM_FILE);
        await writeManifest({
          source: 'source-override',
          repo: `${REPO_OWNER}/${REPO_NAME}`,
          version: resolvedVersion,
          asset: 'built-from-source',
          sha256: sha2,
          original: normalizePath(path.relative(PKG_ROOT, builtPath))
        });
        const size2 = (await fsp.stat(VENDOR_FILE)).size;
        logInfo(`Success (source override): vendored vsDebugServer.js (${size2} bytes)`);
        logInfo(` - path: ${normalizePath(VENDOR_FILE)}`);
        logInfo(` - sha256: ${sha2}`);
        logInfo(` - version: ${resolvedVersion}`);
      } catch (err3) {
        logWarn(`Source override failed, keeping prebuilt artifact: ${(err3 && err3.message) || err3}`);
      }
    }

    process.exitCode = 0;
  } catch (err) {
    logWarn(`Prebuilt path failed: ${(err && err.message) || err}`);

    if (plan.mode === 'prebuilt-then-source') {
      logInfo('JS_DEBUG_BUILD_FROM_SOURCE=true, attempting source build fallback...');
      try {
        const builtPath = await buildFromSource(resolvedVersion);
        await ensureDir(VENDOR_DIR);
        await fsp.copyFile(builtPath, VENDOR_FILE);
        // Also emit a .cjs copy to force CommonJS execution regardless of parent package type
        try { await fsp.copyFile(VENDOR_FILE, VENDOR_FILE_CJS); } catch { /* best effort: the .cjs twin is a convenience copy */ }
        // Copy sidecar assets from the same directory as the built server file
        try {
          const serverDir = path.dirname(builtPath);
          const baseName = path.basename(builtPath);
          const names = await fsp.readdir(serverDir);
          for (const name of names) {
            if (name === baseName) continue;
            const ext = path.extname(name).toLowerCase();
            if (ext === '.wasm' || ext === '.map' || ext === '.json' || ext === '.node') {
              await fsp.copyFile(path.join(serverDir, name), path.join(VENDOR_DIR, name));
            }
          }
        } catch {
          // ignore; missing sidecars will surface at runtime
          void 0;
        }
        const sha = await writeChecksum(VENDOR_FILE, CHECKSUM_FILE);
        await writeManifest({
          source: 'source',
          repo: `${REPO_OWNER}/${REPO_NAME}`,
          version: resolvedVersion,
          asset: 'built-from-source',
          sha256: sha
        });
        const size = (await fsp.stat(VENDOR_FILE)).size;
        logInfo(`Success (source build): vendored vsDebugServer.js (${size} bytes)`);
        logInfo(` - path: ${normalizePath(VENDOR_FILE)}`);
        logInfo(` - sha256: ${sha}`);
        logInfo(` - version: ${resolvedVersion}`);
        process.exitCode = 0;
        return;
      } catch (err2) {
        logError(`Source build failed: ${(err2 && err2.message) || err2}`);
        logError('Actionable tips:\n' +
          ' - Ensure git/node/npm/pnpm are installed and on PATH\n' +
          ' - Try pinning JS_DEBUG_VERSION to a specific tag (e.g., v1.95.0)\n' +
          ' - Check network/proxy settings (HTTPS_PROXY/HTTP_PROXY)\n');
        process.exitCode = 1;
        return;
      }
    }

    logError('Failed to vendor js-debug prebuilt artifact.');
    logError('Actionable tips:\n' +
      ' - If you hit rate limits (403), set GH_TOKEN to increase API limits\n' +
      '   Windows (cmd):  set GH_TOKEN=xxxxx && pnpm -w -F @debugmcp/adapter-javascript run build:adapter\n' +
      '   Bash:           GH_TOKEN=xxxxx pnpm -w -F @debugmcp/adapter-javascript run build:adapter\n' +
      ' - If tag not found (404), verify JS_DEBUG_VERSION or use "latest"\n' +
      ' - If no asset matched, try pinning a known version or enable JS_DEBUG_BUILD_FROM_SOURCE=true\n' +
      '   Windows (cmd):  cmd /c "set JS_DEBUG_BUILD_FROM_SOURCE=true && pnpm -w -F @debugmcp/adapter-javascript run build:adapter"\n' +
      '   Bash:           JS_DEBUG_BUILD_FROM_SOURCE=true pnpm -w -F @debugmcp/adapter-javascript run build:adapter\n' +
      ' - To bypass network, use a local override path to an existing vsDebugServer.js\n' +
      '   Windows (cmd):  cmd /c "set JS_DEBUG_FORCE_REBUILD=true && set JS_DEBUG_LOCAL_PATH=C:\\\\path\\\\vsDebugServer.js && pnpm -w -F @debugmcp/adapter-javascript run build:adapter"\n' +
      '   Bash:           JS_DEBUG_FORCE_REBUILD=true JS_DEBUG_LOCAL_PATH=/abs/path/vsDebugServer.js pnpm -w -F @debugmcp/adapter-javascript run build:adapter\n' +
      ' - If vsDebugServer.js not found after extraction, packaging may have changed; consider source fallback\n');
    process.exitCode = 1;
  } finally {
    if (tmpDir) await safeRmRf(tmpDir);
  }
}

await main();
