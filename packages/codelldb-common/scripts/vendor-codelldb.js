#!/usr/bin/env node

/**
 * Downloads and extracts CodeLLDB binaries for platforms
 * Based on research: official VSIX structure from vadimcn.vscode-lldb
 * 
 * Environment variables:
 *   - CODELLDB_VERSION: Version to download (default: '1.12.3')
 *   - CI: Set to 'true' in CI environments (vendors current platform only by default)
 *   - SKIP_ADAPTER_VENDOR: Set to 'true' to skip vendoring
 *   - CODELLDB_PLATFORMS: Comma-separated list of platforms to vendor
 *   - CODELLDB_VENDOR_ALL: Set to 'true' to vendor all platforms in CI, or 'false' for current-only locally
 *   - CODELLDB_FORCE_REBUILD: Set to 'true' to force re-vendor
 *   - CODELLDB_VENDOR_LOCAL_ONLY: Set to 'true' to forbid downloads (use existing artifacts only)
 *   - CODELLDB_EXTRACT_TIMEOUT_MS: Watchdog for VSIX extraction (default: 120000)
 */

import fs from 'fs/promises';
import path from 'path';
import { Readable, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { createWriteStream, createReadStream, readFileSync, realpathSync } from 'fs';
import yauzl from 'yauzl';
import { createZipExtractor } from '../../../scripts/lib/extract-zip.mjs';
import ProgressBar from 'progress';
import { fileURLToPath } from 'url';
import os from 'os';
import { createHash } from 'crypto';

const extractZip = createZipExtractor(yauzl);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Pinned upstream release + expected digests (supply-chain integrity).
// Downloaded VSIXs are verified against this committed manifest; a version
// override away from the pin requires CODELLDB_ALLOW_UNPINNED=true.
const PIN_MANIFEST_FILE = path.resolve(__dirname, '..', 'vendor-manifest.json');
const PIN = JSON.parse(readFileSync(PIN_MANIFEST_FILE, 'utf-8')).codelldb;
const ALLOW_UNPINNED = process.env.CODELLDB_ALLOW_UNPINNED === 'true';

const CODELLDB_VERSION = process.env.CODELLDB_VERSION || PIN.version;
if (CODELLDB_VERSION !== PIN.version && !ALLOW_UNPINNED) {
  console.error(
    `[CodeLLDB vendor] CODELLDB_VERSION=${CODELLDB_VERSION} differs from the pinned ${PIN.version} in vendor-manifest.json. ` +
    'Set CODELLDB_ALLOW_UNPINNED=true only for local experiments; releases must update the manifest digests.'
  );
  process.exit(1);
}
const VENDOR_DIR = path.resolve(__dirname, '..', 'vendor', 'codelldb');
const FORCE_REBUILD = process.env.CODELLDB_FORCE_REBUILD === 'true';
const IS_CI = process.env.CI === 'true';
const SKIP_VENDOR = process.env.SKIP_ADAPTER_VENDOR === 'true';
const KEEP_TEMP = process.env.CODELLDB_KEEP_TEMP === 'true';
const LOCAL_ONLY = process.env.CODELLDB_VENDOR_LOCAL_ONLY === 'true';
const parsedExtractTimeout = Number(process.env.CODELLDB_EXTRACT_TIMEOUT_MS);
const EXTRACT_TIMEOUT_MS =
  Number.isFinite(parsedExtractTimeout) && parsedExtractTimeout > 0 ? parsedExtractTimeout : 120000;
// Test-only hook (issue #389 regression coverage): simulate a fully drained
// event loop without touching the network. This must live in the script (not
// a test seam) because the premature-exit guard it exercises is registered
// only when the script is invoked directly as a whole process.
const TEST_SIMULATE_DRAIN = process.env.CODELLDB_TEST_SIMULATE_DRAIN === 'true';
const RELEASE_BASE_URLS = [
  process.env.CODELLDB_RELEASE_BASE?.replace(/\/$/, '') ||
    'https://github.com/vadimcn/vscode-lldb/releases/download',
  'https://github.com/vadimcn/codelldb/releases/download'
];

let cacheWritable = true;
const CACHE_DIR = determineCacheDir();

const PLATFORMS = {
  'win32-x64': {
    vsixNames: ['codelldb-win32-x64.vsix', 'codelldb-x86_64-windows.vsix'],
    binaryPath: 'extension/adapter/codelldb.exe',
    libPath: 'extension/lldb/bin/liblldb.dll',
    targetDir: 'win32-x64'
  },
  'darwin-x64': {
    vsixNames: ['codelldb-darwin-x64.vsix', 'codelldb-x86_64-darwin.vsix'],
    binaryPath: 'extension/adapter/codelldb',
    libPath: 'extension/lldb/lib/liblldb.dylib',
    targetDir: 'darwin-x64'
  },
  'darwin-arm64': {
    vsixNames: ['codelldb-darwin-arm64.vsix', 'codelldb-aarch64-darwin.vsix'],
    binaryPath: 'extension/adapter/codelldb',
    libPath: 'extension/lldb/lib/liblldb.dylib',
    targetDir: 'darwin-arm64'
  },
  'linux-x64': {
    vsixNames: ['codelldb-linux-x64.vsix', 'codelldb-x86_64-linux.vsix'],
    binaryPath: 'extension/adapter/codelldb',
    libPath: 'extension/lldb/lib/liblldb.so',
    targetDir: 'linux-x64'
  },
  'linux-arm64': {
    vsixNames: ['codelldb-linux-arm64.vsix', 'codelldb-aarch64-linux.vsix'],
    binaryPath: 'extension/adapter/codelldb',
    libPath: 'extension/lldb/lib/liblldb.so',
    targetDir: 'linux-arm64'
  }
};

/**
 * Get current platform identifier
 */
function getCurrentPlatform() {
  const platform = process.platform;
  const arch = process.arch;
  
  if (platform === 'win32' && arch === 'x64') return 'win32-x64';
  if (platform === 'darwin' && arch === 'x64') return 'darwin-x64';
  if (platform === 'darwin' && arch === 'arm64') return 'darwin-arm64';
  if (platform === 'linux' && arch === 'x64') return 'linux-x64';
  if (platform === 'linux' && arch === 'arm64') return 'linux-arm64';
  
  return null;
}

/**
 * Log with prefix
 */
function log(msg) {
  console.log(`[CodeLLDB vendor] ${msg}`);
}

function logWarn(msg) {
  console.warn(`[CodeLLDB vendor][warn] ${msg}`);
}

function logError(msg) {
  console.error(`[CodeLLDB vendor][error] ${msg}`);
}

function getHomeDirectory() {
  try {
    return typeof os.homedir === 'function' ? os.homedir() : null;
  } catch {
    return null;
  }
}

function determineCacheDir() {
  if (process.env.CODELLDB_CACHE_DIR) {
    return path.resolve(process.env.CODELLDB_CACHE_DIR);
  }

  const parts = ['debug-mcp', 'codelldb', CODELLDB_VERSION];
  const home = getHomeDirectory();

  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || (home ? path.join(home, 'AppData', 'Local') : null);
    if (base) {
      return path.join(base, ...parts);
    }
  }

  if (process.env.XDG_CACHE_HOME) {
    return path.join(process.env.XDG_CACHE_HOME, ...parts);
  }

  if (process.platform === 'darwin' && home) {
    return path.join(home, 'Library', 'Caches', ...parts);
  }

  if (home) {
    return path.join(home, '.cache', ...parts);
  }

  const tmpDir = typeof os.tmpdir === 'function' ? os.tmpdir() : null;
  return tmpDir ? path.join(tmpDir, ...parts) : null;
}

function sanitizeCacheFileName(name) {
  return name.replace(/[^a-zA-Z0-9._-]/g, '_');
}

function getCacheEntryPaths(vsixName) {
  if (!CACHE_DIR || !cacheWritable) {
    return null;
  }
  const safeName = sanitizeCacheFileName(vsixName);
  const filePath = path.join(CACHE_DIR, safeName);
  const metaPath = `${filePath}.json`;
  return { filePath, metaPath };
}

async function loadCacheEntry(vsixName) {
  const paths = getCacheEntryPaths(vsixName);
  if (!paths) {
    return null;
  }
  try {
    const [metaRaw, stats] = await Promise.all([
      fs.readFile(paths.metaPath, 'utf-8'),
      fs.stat(paths.filePath)
    ]);
    const meta = JSON.parse(metaRaw);
    if (meta.version !== CODELLDB_VERSION) {
      return null;
    }
    if (!meta.sha256) {
      logWarn(`Cached ${vsixName} missing SHA256 metadata; invalidating.`);
      await invalidateCacheEntry(vsixName);
      return null;
    }
    try {
      const currentSha = await computeSha256(paths.filePath);
      if (currentSha !== meta.sha256) {
        logWarn(
          `Cached ${vsixName} failed SHA256 validation (expected ${meta.sha256}, got ${currentSha}). Invalidating cache entry.`
        );
        await invalidateCacheEntry(vsixName);
        return null;
      }
    } catch (error) {
      logWarn(
        `Unable to validate cached ${vsixName}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      await invalidateCacheEntry(vsixName);
      return null;
    }
    return { ...paths, meta, stats };
  } catch {
    return null;
  }
}

async function invalidateCacheEntry(vsixName) {
  const paths = getCacheEntryPaths(vsixName);
  if (!paths) {
    return;
  }
  await fs.rm(paths.filePath, { force: true }).catch(() => {});
  await fs.rm(paths.metaPath, { force: true }).catch(() => {});
}

async function tryUseCachedArtifact(platform, platformInfo, vsixName) {
  const cacheEntry = await loadCacheEntry(vsixName);
  if (!cacheEntry) {
    return false;
  }
  log(`Using cached ${vsixName} for ${platform} (${formatBytes(cacheEntry.stats.size)})`);
  try {
    await verifyPinnedDigest(vsixName, cacheEntry.filePath);
    await extractAndCopyFiles(cacheEntry.filePath, platform, platformInfo, vsixName);
    return true;
  } catch (error) {
    logWarn(`Cached artifact ${vsixName} failed validation: ${error.message}. Removing cache entry.`);
    await invalidateCacheEntry(vsixName);
    return false;
  }
}

async function saveArtifactToCache(vsixName, sourcePath) {
  const paths = getCacheEntryPaths(vsixName);
  if (!paths) {
    return;
  }
  try {
    await fs.mkdir(path.dirname(paths.filePath), { recursive: true });
    const tempPath = `${paths.filePath}.tmp-${process.pid}-${Date.now()}`;
    await fs.copyFile(sourcePath, tempPath);
    const sha256 = await computeSha256(tempPath);
    const stats = await fs.stat(tempPath);
    try {
      await fs.rename(tempPath, paths.filePath);
    } catch (error) {
      if (error.code === 'EXDEV') {
        await fs.copyFile(tempPath, paths.filePath);
        await fs.rm(tempPath, { force: true }).catch(() => {});
      } else {
        await fs.rm(tempPath, { force: true }).catch(() => {});
        throw error;
      }
    }
    const meta = {
      version: CODELLDB_VERSION,
      size: stats.size,
      sha256,
      cachedAt: new Date().toISOString()
    };
    await fs.writeFile(paths.metaPath, JSON.stringify(meta, null, 2));
    log(`Cached ${vsixName} (${formatBytes(stats.size)}) at ${paths.filePath}`);
  } catch (error) {
    logWarn(`Failed to cache ${vsixName}: ${error.message}`);
  }
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) {
    return `${bytes} bytes`;
  }
  const units = ['bytes', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex++;
  }
  return `${value.toFixed(unitIndex === 0 ? 0 : 1)} ${units[unitIndex]}`;
}

/**
 * Supply-chain integrity gate: verify an artifact against the committed digest
 * pin in vendor-manifest.json. GitHub release assets are mutable, so "same
 * version" does not imply "same bytes". Throws on mismatch; throws on unpinned
 * assets unless CODELLDB_ALLOW_UNPINNED=true.
 */
async function verifyPinnedDigest(vsixName, filePath) {
  const actual = await computeSha256(filePath);
  const expected = CODELLDB_VERSION === PIN.version ? PIN.assets?.[vsixName] : undefined;
  if (expected) {
    if (actual !== expected) {
      throw new Error(
        `Integrity check FAILED for ${vsixName}: expected sha256 ${expected}, got ${actual}. ` +
        'The artifact does not match the pinned digest in vendor-manifest.json. ' +
        'Do NOT bypass this without investigating; if a deliberate upstream re-release is confirmed, update vendor-manifest.json.'
      );
    }
    log(`Integrity check passed: ${vsixName} matches pinned sha256.`);
    return;
  }
  if (ALLOW_UNPINNED) {
    logWarn(`UNPINNED artifact ${vsixName} (sha256 ${actual}) — allowed by CODELLDB_ALLOW_UNPINNED. Pin it in vendor-manifest.json before shipping.`);
    return;
  }
  throw new Error(
    `Artifact ${vsixName} has no pinned digest in vendor-manifest.json. ` +
    'Set CODELLDB_ALLOW_UNPINNED=true only for local experiments; releases must pin the digest.'
  );
}

function computeSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('error', reject);
    hash.on('error', reject);
    hash.on('finish', () => {
      try {
        resolve(hash.digest('hex'));
      } catch (error) {
        reject(error);
      }
    });
    stream.pipe(hash);
  });
}

/**
 * Download a file with progress indicator and retries
 */
async function downloadFile(url, destPath, maxRetries = 3) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 30000);
      const response = await fetch(url, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'debugmcp/codelldb-common'
        }
      });
      clearTimeout(timeout);
      log(`HTTP response: ${response.status} ${response.statusText}, content-type=${response.headers.get('content-type')}, content-length=${response.headers.get('content-length')}, encoding=${response.headers.get('content-encoding') ?? '<none>'}`);
      
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }
      
      const totalSize = parseInt(response.headers.get('content-length'), 10);
      
      // Only show progress bar if not in CI
      let progressBar = null;
      let progressTap = null;
      if (!IS_CI && totalSize) {
        progressBar = new ProgressBar('  downloading [:bar] :percent :etas', {
          complete: '=',
          incomplete: ' ',
          width: 20,
          total: totalSize
        });
        progressTap = new Transform({
          transform(chunk, _encoding, callback) {
            progressBar.tick(chunk.length);
            callback(null, chunk);
          }
        });
      } else if (IS_CI && totalSize) {
        log(`Downloading (${Math.round(totalSize / 1024 / 1024)}MB)...`);
      }

      await fs.mkdir(path.dirname(destPath), { recursive: true });
      const bodyStream = Readable.fromWeb(response.body);
      if (progressTap) {
        await pipeline(bodyStream, progressTap, createWriteStream(destPath));
      } else {
        await pipeline(bodyStream, createWriteStream(destPath));
      }

      // Validate downloaded file size when Content-Length is provided
      if (totalSize && Number.isFinite(totalSize)) {
        const { size: actualSize } = await fs.stat(destPath);
        if (actualSize !== totalSize) {
          logWarn(
            `Downloaded size mismatch: expected ${totalSize} bytes, got ${actualSize} bytes. Will verify during extraction.`
          );
        }
      }
      
      return; // Success
    } catch (error) {
      if (attempt === maxRetries) {
        throw error;
      }
      
      const backoff = Math.floor(500 * Math.pow(2, attempt - 1));
      logWarn(`Download failed (attempt ${attempt}/${maxRetries}): ${error.message}. Retrying in ${backoff}ms...`);
      await new Promise(resolve => setTimeout(resolve, backoff));
    }
  }
}

/**
 * Extract a VSIX with a watchdog timer (issue #389).
 *
 * The extractor's promise settles only when yauzl finishes or fails; a stalled entry
 * pump leaves it forever pending with nothing else on the event loop, so Node
 * drains and exits 0 before any failure path runs. The pending watchdog timer
 * keeps the event loop alive for the whole extraction window, and converts a
 * stall into a rejection that flows through the normal retry/failure paths.
 *
 * `opts.extractFn` / `opts.timeoutMs` are test seams (unit tests inject a
 * stalling extractor and a short timeout); production callers pass neither.
 */
async function extractVsixWithWatchdog(vsixPath, destDir, vsixName, opts = {}) {
  const extractFn = opts.extractFn ?? extractZip;
  const timeoutMs = opts.timeoutMs ?? EXTRACT_TIMEOUT_MS;
  const work = extractFn(vsixPath, { dir: destDir });
  // The abandoned extraction may still reject after the watchdog fires;
  // swallow it so it cannot surface as a fatal unhandledRejection later.
  work.catch(() => {});
  let timer;
  const watchdog = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(
        `Extraction of ${vsixName} did not complete within ${timeoutMs}ms ` +
        `(likely a stalled unzip stream - issue #389). ` +
        `Re-run with CODELLDB_KEEP_TEMP=true to inspect ${destDir}, ` +
        `or raise CODELLDB_EXTRACT_TIMEOUT_MS if this machine is just slow.`
      ));
    }, timeoutMs);
  });
  try {
    await Promise.race([work, watchdog]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Extract VSIX and copy required files
 */
async function extractAndCopyFiles(vsixPath, platform, platformInfo, vsixName) {
  const tempExtractDir = path.join(path.dirname(vsixPath), `temp-${platform}`);
  
  try {
    const stats = await fs.stat(vsixPath);
    log(`Artifact size: ${stats.size} bytes`);
    let magic = '';
    try {
      const fileHandle = await fs.open(vsixPath, 'r');
      const buffer = Buffer.alloc(4);
      await fileHandle.read(buffer, 0, 4, 0);
      await fileHandle.close();
      magic = `${buffer.toString('hex')} (${buffer.toString('ascii')})`;
    } catch (magicError) {
      logWarn(`Unable to inspect VSIX header: ${magicError.message}`);
    }
    log(`Artifact magic header: ${magic || 'unknown'}`);

    const expectedMagic = '504b0304';
    if (magic && !magic.startsWith(expectedMagic)) {
      throw new Error(`Unexpected VSIX header: expected ${expectedMagic}, got ${magic}`);
    }

    // Extract VSIX (which is a zip file)
    log(`Extracting ${vsixName}...`);
    const extractStartedAt = Date.now();
    await extractVsixWithWatchdog(vsixPath, tempExtractDir, vsixName);
    log(`Extracted ${vsixName} in ${Date.now() - extractStartedAt}ms`);

    // Target directories for adapter and lldb
    const targetAdapterDir = path.join(VENDOR_DIR, platformInfo.targetDir, 'adapter');
    const targetLldbDir = path.join(VENDOR_DIR, platformInfo.targetDir, 'lldb');
    
    // Recreate target directories to avoid stale files
    await fs.rm(targetAdapterDir, { recursive: true, force: true }).catch(() => {});
    await fs.rm(targetLldbDir, { recursive: true, force: true }).catch(() => {});
    await fs.mkdir(targetAdapterDir, { recursive: true });
    await fs.mkdir(targetLldbDir, { recursive: true });
    
    // Copy full adapter payload (binary + scripts + helper DLLs)
    const sourceAdapterDir = path.join(tempExtractDir, 'extension', 'adapter');
    log(`Copying adapter runtime (${sourceAdapterDir})...`);
    await copyDirectory(sourceAdapterDir, targetAdapterDir);
    
    // Ensure the main executable remains executable on Unix targets
    const targetBinaryPath = path.join(targetAdapterDir, path.basename(platformInfo.binaryPath));
    if (platform !== 'win32-x64' && await pathExists(targetBinaryPath)) {
      await fs.chmod(targetBinaryPath, 0o755);
    }
    
    // Copy LLDB directory structure (contains liblldb + embedded Python runtime)
    const sourceLldbDir = path.join(tempExtractDir, 'extension', 'lldb');
    log(`Copying LLDB libraries...`);
    await copyDirectory(sourceLldbDir, targetLldbDir);

    // Copy additional resources needed by the adapter runtime (language helpers, etc.)
    const extraDirs = ['lang_support'];
    for (const dirName of extraDirs) {
      const sourceExtraDir = path.join(tempExtractDir, 'extension', dirName);
      if (await pathExists(sourceExtraDir)) {
        const targetExtraDir = path.join(VENDOR_DIR, platformInfo.targetDir, dirName);
        log(`Copying ${dirName}...`);
        await copyDirectory(sourceExtraDir, targetExtraDir);
      }
    }
    
    // Create version manifest
    const versionFile = path.join(VENDOR_DIR, platformInfo.targetDir, 'version.json');
    await fs.writeFile(versionFile, JSON.stringify({
      version: CODELLDB_VERSION,
      platform: platform
    }, null, 2));
    
    log(`Success: ${platform} vendored successfully`);
  } finally {
    // Clean up temp directory
    if (KEEP_TEMP) {
      log(`Keeping temp extraction directory at ${tempExtractDir}`);
    } else {
      try {
        await fs.rm(tempExtractDir, { recursive: true, force: true });
      } catch (cleanupError) {
        logWarn(`Unable to remove temp directory ${tempExtractDir}: ${cleanupError instanceof Error ? cleanupError.message : cleanupError}`);
      }
    }
  }
}

/**
 * Recursively copy directory
 */
async function copyDirectory(src, dest) {
  await fs.mkdir(dest, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    
    if (entry.isDirectory()) {
      await copyDirectory(srcPath, destPath);
    } else {
      await fs.copyFile(srcPath, destPath);
      // Preserve executable permissions
      const stats = await fs.stat(srcPath);
      await fs.chmod(destPath, stats.mode);
    }
  }
}

async function pathExists(fsPath) {
  try {
    await fs.access(fsPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Check if platform is already vendored with correct version
 */
async function isAlreadyVendored(platform, platformInfo) {
  if (FORCE_REBUILD) {
    return false;
  }
  
  const versionFile = path.join(VENDOR_DIR, platformInfo.targetDir, 'version.json');
  
  try {
    const versionData = JSON.parse(await fs.readFile(versionFile, 'utf-8'));
    return versionData.version === CODELLDB_VERSION;
  } catch {
    return false;
  }
}

/**
 * Download and extract CodeLLDB for a specific platform
 */
async function downloadAndExtract(platform) {
  if (TEST_SIMULATE_DRAIN) {
    log(`TEST HOOK: simulating stalled vendoring for ${platform} (event-loop drain, issue #389)`);
    await new Promise(() => {});
  }

  const platformInfo = PLATFORMS[platform];

  if (!platformInfo) {
    logWarn(`Unsupported platform: ${platform}`);
    return false;
  }
  
  // Check if already vendored
  if (await isAlreadyVendored(platform, platformInfo)) {
    log(`Up-to-date: ${platform} already vendored (v${CODELLDB_VERSION})`);
    return true;
  }

  if (LOCAL_ONLY) {
    logError(
      `CODELLDB_VENDOR_LOCAL_ONLY is enabled but ${platform} artifacts were not found under ${path.join(
        VENDOR_DIR,
        platformInfo.targetDir
      )}`
    );
    logWarn('Run "pnpm --filter @debugmcp/codelldb-common run build:adapter" locally to download them before building Docker images.');
    return false;
  }
  
  const vsixCandidates = platformInfo.vsixNames;
  
  if (vsixCandidates.length === 0) {
    logWarn(`No VSIX candidates configured for ${platform}`);
    return false;
  }
  
  const tempDir = path.join(VENDOR_DIR, 'temp');
  await fs.mkdir(tempDir, { recursive: true });
  
  let lastError = null;
  const maxAttempts = Number(process.env.CODELLDB_DOWNLOAD_RETRIES ?? '3');
  const baseUrls = Array.from(
    new Set(RELEASE_BASE_URLS.filter(Boolean).map(url => url.replace(/\/$/, '')))
  );

  for (const vsixName of vsixCandidates) {
    if (await tryUseCachedArtifact(platform, platformInfo, vsixName)) {
      return true;
    }

    let successForArtifact = false;
    for (let attempt = 1; attempt <= maxAttempts && !successForArtifact; attempt++) {
      for (const baseUrl of baseUrls) {
        const downloadUrl = `${baseUrl}/v${CODELLDB_VERSION}/${vsixName}`;
        const vsixPath = path.join(tempDir, vsixName);
        
        log(`Vendoring CodeLLDB for ${platform} (artifact: ${vsixName}):`);
        log(`Downloading from ${downloadUrl}`);
        
        try {
          await downloadFile(downloadUrl, vsixPath);
          await verifyPinnedDigest(vsixName, vsixPath);
          await extractAndCopyFiles(vsixPath, platform, platformInfo, vsixName);
          await saveArtifactToCache(vsixName, vsixPath);
          successForArtifact = true;
          break;
        } catch (error) {
          lastError = error;
          logWarn(`Attempt with ${vsixName} via ${baseUrl} failed: ${error.message}`);
          if (error?.stack) {
            logWarn(error.stack);
          }
          await invalidateCacheEntry(vsixName).catch(() => {});
        } finally {
          if (KEEP_TEMP) {
            log(`Keeping downloaded artifact at ${vsixPath} for inspection.`);
          } else {
            await fs.rm(vsixPath, { force: true }).catch(() => {});
          }
        }
      }

      if (!successForArtifact && attempt < maxAttempts) {
        logWarn(
          `Retrying ${vsixName} (attempt ${attempt + 1}/${maxAttempts}) after previous failures.`
        );
      }
    }

    if (successForArtifact) {
      return true;
    }
  }

  if (lastError) {
    logWarn(`Failed to vendor ${platform} after trying ${vsixCandidates.join(', ')}. Last error: ${lastError.message}`);
  }
  return false;
}

/**
 * Determine platforms to vendor based on environment
 */
function determinePlatforms() {
  // Check if platforms are explicitly specified
  if (process.env.CODELLDB_PLATFORMS) {
    const fromEnv = process.env.CODELLDB_PLATFORMS.split(',').map(p => p.trim());
    log(`Using platforms from CODELLDB_PLATFORMS: ${fromEnv.join(', ')}`);
    return fromEnv;
  }

  // Command line arguments take precedence
  const cliPlatforms = process.argv.slice(2);
  if (cliPlatforms.length > 0) {
    log(`Using platforms from CLI args: ${cliPlatforms.join(', ')}`);
    return cliPlatforms;
  }

  // In CI, default to current platform only — CI runners only need their own
  // platform's binary, and downloading all 5 platforms is fragile (GitHub
  // releases can return transient 503 errors for cross-platform assets).
  // Use CODELLDB_VENDOR_ALL=true or CODELLDB_PLATFORMS to override.
  if (IS_CI) {
    if (process.env.CODELLDB_VENDOR_ALL?.toLowerCase() === 'true') {
      log('CI environment with CODELLDB_VENDOR_ALL=true - vendoring all platforms');
      return Object.keys(PLATFORMS);
    }
    const currentPlatform = getCurrentPlatform();
    if (currentPlatform) {
      log(`CI environment detected - vendoring current platform only: ${currentPlatform}`);
      return [currentPlatform];
    }
    logWarn(`CI environment but unknown platform: ${process.platform}-${process.arch}`);
    logWarn('Vendoring all platforms as fallback');
    return Object.keys(PLATFORMS);
  }

  // Local development: vendor all platforms by default (for cross-platform builds)
  // unless CODELLDB_VENDOR_ALL=false
  if (process.env.CODELLDB_VENDOR_ALL?.toLowerCase() === 'false') {
    const currentPlatform = getCurrentPlatform();
    if (currentPlatform) {
      log('CODELLDB_VENDOR_ALL=false - vendoring current platform only');
      return [currentPlatform];
    }
    logWarn(`Unknown platform: ${process.platform}-${process.arch}`);
    logWarn('Vendoring all platforms as fallback');
    return Object.keys(PLATFORMS);
  }

  log('Vendoring all supported platforms (set CODELLDB_VENDOR_ALL=false for current platform only)');
  return Object.keys(PLATFORMS);
}

/**
 * Main function to vendor CodeLLDB for selected platforms
 */
async function main() {
  // Check if vendoring should be skipped
  if (SKIP_VENDOR) {
    log('Skipping vendoring (SKIP_ADAPTER_VENDOR=true)');
    // Must be marked complete BEFORE process.exit: the premature-exit guard
    // honors process.exitCode mutations made inside 'exit' listeners.
    runState.completedNormally = true;
    process.exit(0);
  }
  
  log('Script starting...');
  log(`Working directory: ${process.cwd()}`);
  log(`Vendor directory: ${VENDOR_DIR}`);
  log(`Environment: CI=${process.env.CI ?? '<unset>'}, SKIP_ADAPTER_VENDOR=${process.env.SKIP_ADAPTER_VENDOR ?? '<unset>'}`);
  log(`Force rebuild: ${FORCE_REBUILD}`);
  log(`Requested platforms (env): ${process.env.CODELLDB_PLATFORMS ?? '<none>'}`);
  log(`Keep temp artifacts: ${KEEP_TEMP}`);
  log(`CLI arguments: ${process.argv.slice(2).join(', ') || '<none>'}`);
  if (LOCAL_ONLY) {
    log('Local-only mode enabled: downloads will be skipped; existing artifacts must be present.');
  }

  log(`CodeLLDB Vendoring Script v${CODELLDB_VERSION}`);
  log('='.repeat(50));

  if (CACHE_DIR) {
    try {
      await fs.mkdir(CACHE_DIR, { recursive: true });
      log(`Artifact cache directory: ${CACHE_DIR}`);
    } catch (error) {
      cacheWritable = false;
      logWarn(`Artifact cache disabled - unable to create ${CACHE_DIR}: ${error.message}`);
    }
  } else {
    log('Artifact cache disabled (no suitable directory detected)');
  }
  
  // Create vendor directory
  await fs.mkdir(VENDOR_DIR, { recursive: true });
  
  // Create .gitkeep file
  const vendorRootGitkeep = path.resolve(__dirname, '..', 'vendor', '.gitkeep');
  await fs.writeFile(vendorRootGitkeep, '', { flag: 'a' });
  const gitkeepPath = path.join(VENDOR_DIR, '.gitkeep');
  await fs.writeFile(gitkeepPath, '', { flag: 'a' }); // Create if not exists
  
  // Determine which platforms to vendor
  const selectedPlatforms = determinePlatforms();
  runState.requested = selectedPlatforms;

  log(`Platforms to vendor: ${selectedPlatforms.join(', ')}\n`);

  const results = runState.results;
  for (const platform of selectedPlatforms) {
    const success = await downloadAndExtract(platform);
    results.push({ platform, success });
  }
  
  // Clean up temp directory
  if (!KEEP_TEMP) {
    try {
      await fs.rm(path.join(VENDOR_DIR, 'temp'), { recursive: true, force: true });
    } catch {
      // Ignore if doesn't exist
    }
  } else {
    log('Retaining temp workspace per CODELLDB_KEEP_TEMP=true');
  }
  
  // Summary
  console.log('\n' + '='.repeat(50));
  log('Summary:');
  const successful = results.filter(r => r.success);
  const failed = results.filter(r => !r.success);
  
  if (successful.length > 0) {
    log(`Successfully vendored: ${successful.map(r => r.platform).join(', ')}`);
  }
  
  if (failed.length > 0) {
    logError(`Failed to vendor: ${failed.map(r => r.platform).join(', ')}`);
    logWarn('Rust debugging will not be available for the failed platforms.');
    logWarn('You can try again with: pnpm vendor:force');
    if (IS_CI) {
      logWarn('CI environment detected - exiting with failure to surface the issue.');
      process.exit(1);
    } else {
      process.exitCode = 1;
    }
    return;
  }
  
  if (successful.length > 0) {
    log('Vendoring complete!');
    log(`\nNote: The vendored binaries maintain the required directory structure:`);
    log(`  adapter/codelldb[.exe]`);
    log(`  lldb/lib/liblldb.[dll|dylib|so]`);
  }
}

// Tracks run progress so the premature-exit guard can tell a finished run from
// one whose event loop drained mid-vendoring (issue #389).
const runState = { requested: [], results: [], completedNormally: false };

function resolveReal(p) {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

const invokedDirectly = Boolean(
  process.argv[1] && resolveReal(process.argv[1]) === resolveReal(__filename)
);

// Run if called directly
if (invokedDirectly) {
  // Safety net: if an async operation stalls and the event loop drains, Node
  // exits 0 without main() ever settling. Force a diagnostic + exit code 1.
  process.on('exit', (code) => {
    if (code === 0 && !runState.completedNormally) {
      const done = runState.results.filter(r => r.success).map(r => r.platform);
      const unresolved = runState.requested.filter(p => !done.includes(p));
      logError('Premature exit: process is exiting with code 0 before vendoring finished (issue #389).');
      logError(
        `Requested: ${runState.requested.join(', ') || '<not yet determined>'}; ` +
        `completed: ${done.join(', ') || '<none>'}; unresolved: ${unresolved.join(', ') || '<unknown>'}`
      );
      logError('An async operation likely stalled and the event loop drained. Forcing exit code 1.');
      process.exitCode = 1;
    }
  });

  main()
    .then(() => {
      runState.completedNormally = true;
    })
    .catch(error => {
      logError(`Fatal error: ${error.message}`);
      if (error?.stack) {
        logError(error.stack);
      }
      logWarn('Rust debugging will not be available');
      runState.completedNormally = true;
      process.exitCode = 1;
    });
}

export { downloadAndExtract, extractVsixWithWatchdog, PLATFORMS, CODELLDB_VERSION };
