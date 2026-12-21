#!/usr/bin/env node
/**
 * Bundle the MCP debugger CLI and proxy assets for distribution.
 *
 * This script produces three artifacts:
 *  - packages/mcp-debugger/dist/**               (runtime bundle used by the CLI)
 *  - packages/mcp-debugger/package/dist/**       (mirrors the bundle for npm pack)
 *  - packages/mcp-debugger/package/debugmcp-*.tgz (fresh npm pack tarball)
 * It also regenerates dist/proxy/proxy-bundle.cjs, the DAP proxy worker every transport spawns.
 */

import { build } from 'tsup';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const packageRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(packageRoot, '..', '..');

async function bundleProxy() {
  console.log('Bundling proxy with tsup...');

  await build({
    entry: {
      'proxy-bundle': path.join(repoRoot, 'dist/proxy/dap-proxy-entry.js')
    },
    format: ['cjs'],
    platform: 'node',
    target: 'node22',
    splitting: false,
    sourcemap: false,
    clean: false,
    outDir: 'dist/proxy',
    shims: true,
    noExternal: [/./],
    esbuildOptions(options) {
      options.legalComments = 'inline';
    },
    cwd: packageRoot,
    skipNodeModulesBundle: false,
    silent: true
  });

  console.log('Proxy bundle refreshed at packages/mcp-debugger/dist/proxy/proxy-bundle.cjs');
}

async function bundleMockAdapterProcess() {
  const mockProcessSrc = path.join(repoRoot, 'packages/adapter-mock/dist/mock-adapter-process.js');
  if (!fs.existsSync(mockProcessSrc)) {
    console.warn('Warning: mock-adapter-process.js not found; mock debugging in npx bundle may fail.');
    console.warn('Ensure @debugmcp/adapter-mock is built first.');
    return;
  }

  console.log('Bundling mock-adapter-process with tsup...');

  await build({
    entry: {
      'mock-adapter-process': mockProcessSrc
    },
    format: ['cjs'],
    platform: 'node',
    target: 'node22',
    splitting: false,
    sourcemap: false,
    clean: false,
    outDir: 'dist',
    shims: true,
    noExternal: [/./],
    esbuildOptions(options) {
      options.legalComments = 'inline';
    },
    cwd: packageRoot,
    skipNodeModulesBundle: false,
    silent: true
  });

  console.log('Mock adapter process bundled at packages/mcp-debugger/dist/mock-adapter-process.cjs');
}

async function bundleCLI() {
  console.log('Bundling MCP debugger CLI with tsup...');
  console.log(`Working directory: ${process.cwd()}`);

  const distDir = path.join(packageRoot, 'dist');
  fs.rmSync(distDir, { recursive: true, force: true });

  await build({
    entry: {
      cli: 'src/cli-entry.ts'
    },
    format: ['esm'],
    platform: 'node',
    target: 'node22',
    splitting: false,
    sourcemap: false,
    clean: true,
    outDir: 'dist',
    shims: false,
    noExternal: [/./],
    esbuildOptions(options) {
      options.legalComments = 'inline';
    },
    cwd: packageRoot,
    banner: {
      js: [
        'import { createRequire as __createRequire } from "module";',
        'const require = __createRequire(import.meta.url);'
      ].join('\n')
    },
    outExtension() {
      return { js: '.mjs' };
    }
  });

  const bundlePath = path.join(distDir, 'cli.mjs');
  const wrapperPath = path.join(distDir, 'cli');
  // process.stderr, not console.error: the bundle's prologue silences the
  // console as soon as it starts evaluating, so a module that throws at load
  // after that would otherwise exit 1 without a word.
  const wrapperContent = [
    '#!/usr/bin/env node',
    "import('./cli.mjs').catch((error) => {",
    "  process.stderr.write(`mcp-debugger: fatal error: ${error && error.stack ? error.stack : String(error)}\\n`);",
    '  process.exit(1);',
    '});',
    ''
  ].join('\n');

  fs.writeFileSync(wrapperPath, wrapperContent);
  if (process.platform !== 'win32') {
    fs.chmodSync(wrapperPath, 0o755);
  }

  const sizeInKB = (fs.statSync(bundlePath).size / 1024).toFixed(2);
  console.log(`CLI bundle created successfully (${sizeInKB} KB).`);

  console.log('\nCopying runtime assets...');
  const rootDistDir = path.join(repoRoot, 'dist');
  const dirsToCopy = ['proxy', 'errors', 'adapters', 'session', 'utils'];

  for (const dir of dirsToCopy) {
    const srcDir = path.join(rootDistDir, dir);
    if (!fs.existsSync(srcDir)) {
      continue;
    }

    const destDir = path.join(distDir, dir);
    fs.cpSync(srcDir, destDir, {
      recursive: true,
      filter: (src) => {
        const stat = fs.statSync(src);
        if (stat.isDirectory()) return true;
        return src.endsWith('.js');
      }
    });
    console.log(`Copied ${dir}/ from repo dist.`);
  }

  console.log('\nBundling proxy from fresh dist...');
  await bundleProxy();

  console.log('\nBundling mock adapter process...');
  await bundleMockAdapterProcess();

  const jsDebugSrc = path.join(repoRoot, 'packages/adapter-javascript/vendor/js-debug');
  if (fs.existsSync(jsDebugSrc)) {
    const jsDebugDest = path.join(distDir, 'vendor/js-debug');
    fs.rmSync(jsDebugDest, { recursive: true, force: true });
    try {
      fs.cpSync(jsDebugSrc, jsDebugDest, { recursive: true, force: true });
      console.log('Copied js-debug adapter payload.');
    } catch (err) {
      console.warn('Warning: Failed to copy js-debug vendor directory:', err.message);
      console.warn('JavaScript debugging may be impacted.');
    }
  } else {
    console.warn('Warning: js-debug adapter vendor directory not found; JavaScript debugging may fail.');
    console.warn('Run: pnpm -w -F @debugmcp/adapter-javascript run build:adapter');
  }

  const rustVendorSrc = path.join(repoRoot, 'packages/codelldb-common/vendor/codelldb');
  if (fs.existsSync(rustVendorSrc)) {
    // Default empty since issue #383: CodeLLDB ships via the per-platform
    // @debugmcp/codelldb-* optionalDependencies instead of inside this
    // tarball. Set CODELLDB_PACKAGE_PLATFORMS to build a fat bundle
    // ('none' is the explicit skip for override contexts).
    const rawPlatforms = process.env.CODELLDB_PACKAGE_PLATFORMS ?? '';
    const requestedPlatforms = rawPlatforms
      .split(',')
      .map((platform) => platform.trim())
      .filter((platform) => platform && platform.toLowerCase() !== 'none');

    if (requestedPlatforms.length === 0) {
      console.log('Skipping CodeLLDB inclusion (resolved via @debugmcp/codelldb-* platform packages).');
    } else {
      const rustVendorDest = path.join(distDir, 'vendor/codelldb');
      fs.mkdirSync(rustVendorDest, { recursive: true });

      for (const platform of requestedPlatforms) {
        const srcDir = path.join(rustVendorSrc, platform);
        if (!fs.existsSync(srcDir)) {
          console.warn(`[CodeLLDB bundler] Requested platform "${platform}" not found in vendor directory.`);
          console.warn('Run: pnpm -w -F @debugmcp/codelldb-common run build:adapter');
          continue;
        }

        const destDir = path.join(rustVendorDest, platform);
        const noticesSrc = path.join(repoRoot, 'packages', `codelldb-${platform}`, 'THIRD-PARTY-NOTICES');
        fs.rmSync(destDir, { recursive: true, force: true });
        fs.mkdirSync(destDir, { recursive: true });
        fs.copyFileSync(noticesSrc, path.join(destDir, 'THIRD-PARTY-NOTICES'));
        fs.cpSync(srcDir, destDir, { recursive: true, force: true });
        console.log('Copied CodeLLDB payload and THIRD-PARTY-NOTICES for ' + platform);
      }
    }
  } else {
    console.warn('Warning: CodeLLDB vendor directory not found; Rust debugging may fail.');
    console.warn('Run: pnpm -w -F @debugmcp/codelldb-common run build:adapter');
  }

  // Copy .NET adapter runtime utils. The bridge entry imports ./netcoredbg-bridge-core.js
  // at runtime in the spawned child Node process, so the core file must be present on
  // disk next to the entry — tsup only inlines into cli.mjs, not the spawned worker.
  const dotnetUtilsSrc = path.join(repoRoot, 'packages/adapter-dotnet/dist/utils');
  if (fs.existsSync(dotnetUtilsSrc)) {
    const dotnetUtilsDest = path.join(distDir, 'packages', 'adapter-dotnet', 'dist', 'utils');
    fs.mkdirSync(dotnetUtilsDest, { recursive: true });
    fs.cpSync(dotnetUtilsSrc, dotnetUtilsDest, {
      recursive: true,
      filter: (src) => {
        const stat = fs.statSync(src);
        if (stat.isDirectory()) return true;
        return src.endsWith('.js');
      }
    });
    console.log('Copied .NET adapter runtime utils (netcoredbg bridge + core).');
  } else {
    console.warn('Warning: packages/adapter-dotnet/dist/utils/ not found; .NET debugging will fail in NPX distribution.');
  }

  // Copy the COBOL DAP shim (issue #759). Like the .NET bridge it runs as a
  // separate Node process spawned by the adapter, so the self-contained
  // esbuild output must exist on disk next to the bundle.
  const cobolShimSrc = path.join(repoRoot, 'packages/adapter-cobol/dist/shim/cobol-shim.js');
  if (fs.existsSync(cobolShimSrc)) {
    const cobolShimDest = path.join(distDir, 'packages', 'adapter-cobol', 'dist', 'shim');
    fs.mkdirSync(cobolShimDest, { recursive: true });
    fs.copyFileSync(cobolShimSrc, path.join(cobolShimDest, 'cobol-shim.js'));
    console.log('Copied COBOL DAP shim.');
  } else {
    console.warn('Warning: packages/adapter-cobol/dist/shim/cobol-shim.js not found; COBOL debugging will fail in NPX distribution.');
  }

  // Copy the Dart DAP stdio bridge (issue #790). Like the COBOL shim it runs as
  // a separate Node process spawned by the adapter, so the self-contained
  // esbuild output must exist on disk next to the bundle.
  const dartBridgeSrc = path.join(repoRoot, 'packages/adapter-dart/dist/bridge/dap-stdio-bridge.js');
  if (fs.existsSync(dartBridgeSrc)) {
    const dartBridgeDest = path.join(distDir, 'packages', 'adapter-dart', 'dist', 'bridge');
    fs.mkdirSync(dartBridgeDest, { recursive: true });
    fs.copyFileSync(dartBridgeSrc, path.join(dartBridgeDest, 'dap-stdio-bridge.js'));
    console.log('Copied Dart DAP stdio bridge.');
  } else {
    console.warn('Warning: packages/adapter-dart/dist/bridge/dap-stdio-bridge.js not found; Dart debugging will fail in NPX distribution.');
  }

  // Copy the Java JDI bridge (source + compiled class + build record). The bundled
  // CLI has no node_modules, so without this the jdi-resolver only finds the bridge
  // via a process.cwd() fallback that happens to work inside a repo checkout (#354).
  // The record (jdi-bridge-build.json, the source's sha256) is what lets a fresh
  // install tell its shipped class is current: npm extracts the .java after the
  // .class, so by mtime every fresh install looked stale (issue #1054).
  const javaBridgeSrc = path.join(repoRoot, 'packages/adapter-java/java');
  if (fs.existsSync(path.join(javaBridgeSrc, 'JdiDapServer.java'))) {
    const javaBridgeDest = path.join(distDir, 'packages', 'adapter-java', 'java');
    fs.rmSync(javaBridgeDest, { recursive: true, force: true });
    fs.cpSync(javaBridgeSrc, javaBridgeDest, {
      recursive: true,
      filter: (src) => {
        const stat = fs.statSync(src);
        if (stat.isDirectory()) return true;
        return src.endsWith('.java') || src.endsWith('.class') || path.basename(src) === 'jdi-bridge-build.json';
      }
    });
    if (!fs.existsSync(path.join(javaBridgeDest, 'out', 'jdi-bridge-build.json'))) {
      console.warn('Warning: packages/adapter-java/java/out/jdi-bridge-build.json not found; a fresh install of this bundle will call the JDI bridge stale by mtime (issue #1054).');
    }
    console.log('Copied Java JDI bridge (JdiDapServer.java + compiled classes + build record).');
  } else {
    console.warn('Warning: packages/adapter-java/java/JdiDapServer.java not found; Java debugging will fail in NPX distribution.');
  }

  // Copy the js-debug exit-code shim; it is preloaded into the debuggee via
  // NODE_OPTIONS at runtime, so it must exist on disk (dist/assets is one of
  // the adapter's probe locations).
  const exitShimSrc = path.join(repoRoot, 'packages/adapter-javascript/assets/exitcode-shim.cjs');
  if (fs.existsSync(exitShimSrc)) {
    const assetsDest = path.join(distDir, 'assets');
    fs.mkdirSync(assetsDest, { recursive: true });
    fs.copyFileSync(exitShimSrc, path.join(assetsDest, 'exitcode-shim.cjs'));
    console.log('Copied exitcode-shim.cjs.');
  } else {
    // Fail the bundle rather than ship a package whose JavaScript sessions end
    // with no exitCode (issue #796, the same class the Docker image had).
    throw new Error(`exitcode-shim.cjs not found at ${exitShimSrc}; the npm bundle must ship the JavaScript exit-code preload (issue #796)`);
  }

  // Copy the agent skill so the package is a pi coding-agent package (issue
  // #714): package.json's "pi.skills" points at ./skills, and any harness can
  // read node_modules/@debugmcp/mcp-debugger/skills/debugging. Regenerated from
  // the repo's skills/debugging on every build (gitignored) so it cannot drift.
  const skillSrc = path.join(repoRoot, 'skills', 'debugging');
  const skillsDest = path.join(packageRoot, 'skills');
  fs.rmSync(skillsDest, { recursive: true, force: true });
  if (fs.existsSync(path.join(skillSrc, 'SKILL.md'))) {
    fs.cpSync(skillSrc, path.join(skillsDest, 'debugging'), { recursive: true, force: true });
    console.log('Copied agent skill (skills/debugging) into the package.');
  } else {
    console.warn('Warning: skills/debugging/SKILL.md not found; the package will ship without the agent skill.');
  }

  // Mirror dist into the package/ directory used by npm pack artifacts.
  const packageDir = path.join(packageRoot, 'package');
  const packageDistDir = path.join(packageDir, 'dist');
  fs.mkdirSync(packageDir, { recursive: true });
  fs.rmSync(packageDistDir, { recursive: true, force: true });
  fs.cpSync(distDir, packageDistDir, { recursive: true, force: true });
  console.log('Copied bundle into packages/mcp-debugger/package/dist/.');

  console.log('\nGenerating npm pack tarball...');
  const preparePackScript = path.join(repoRoot, 'scripts', 'prepare-pack.js');
  try {
    execSync(`node "${preparePackScript}" prepare`, {
      windowsHide: true,
      cwd: repoRoot,
      stdio: 'inherit'
    });
    execSync('pnpm pack --pack-destination package', {
      windowsHide: true,
      cwd: packageRoot,
      stdio: 'inherit'
    });
    console.log('npm pack artifact refreshed in packages/mcp-debugger/package/.');

    // Copy tarball to stable alias for local npx testing. Derive the exact
    // filename from package.json — avoids two hazards in readdir-based discovery:
    // the alias itself can win the lexicographic sort over the real tarball
    // ('m' > 'd'), and version-named files can sort out of order (0.9.0 > 0.10.0).
    const pkg = JSON.parse(
      fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8')
    );
    const tarballName = `${pkg.name.replace('@', '').replace('/', '-')}-${pkg.version}.tgz`;
    const tarballPath = path.join(packageRoot, 'package', tarballName);

    if (fs.existsSync(tarballPath)) {
      fs.copyFileSync(
        tarballPath,
        path.join(packageRoot, 'package', 'mcp-debugger-latest.tgz')
      );
      console.log(`Copied ${tarballName} → mcp-debugger-latest.tgz`);
    } else {
      console.warn(`Warning: expected tarball ${tarballName} not found; mcp-debugger-latest.tgz not refreshed.`);
    }
  } finally {
    execSync(`node "${preparePackScript}" restore`, {
      windowsHide: true,
      cwd: repoRoot,
      stdio: 'inherit'
    });
  }

  console.log('\nBundle pipeline complete.');
}

try {
  await bundleCLI();
} catch (error) {
  console.error('Bundle failed:', error);
  process.exit(1);
}
