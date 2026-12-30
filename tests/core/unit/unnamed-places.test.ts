/**
 * Tripwires for places nobody named.
 *
 * What the server runs comes from a path the user named (the launch configuration, the
 * adapter's variable, a directory on PATH), from the installation, or from a fixed install
 * location that ordinary accounts cannot write by default; the project it runs it in is found
 * by walking up only as far as other accounts cannot add names. Three shapes break that, and
 * each is searched for in the shipped sources:
 *
 * 1. A folder at the root of a Windows drive (`C:\msys64`): any account may create one, and
 *    one an installer made is open to every account unless the installer closed it.
 * 2. The `which` package and `where.exe`: both answer with a file in the working directory
 *    before they read PATH on Windows. `findOnPath`/`whichOnPath` in
 *    packages/shared/src/utils/tool-lookup.ts read PATH and nothing else.
 * 3. A hand-written walk up the directory tree: `discoveryDirectories` in
 *    packages/shared/src/utils/discovery-walk.ts ends below a shared drop such as /tmp.
 *
 * Scope, as in temp-paths.test.ts: src and each package's src. Every occurrence is recorded
 * with why it is allowed; a new one fails until someone has looked at it and written that
 * down, and a recorded one that is gone fails too. The check sees text, not behaviour: a path
 * that arrives from elsewhere (an option, another tool's default) is not seen.
 */
import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));

function sourceFiles(): string[] {
  const roots = [path.join(ROOT, 'src')];
  for (const name of fs.readdirSync(path.join(ROOT, 'packages'))) {
    roots.push(path.join(ROOT, 'packages', name, 'src'));
  }
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && entry.name !== 'dist' && entry.name !== 'vendor') walk(full);
      } else if (/\.(ts|js|mjs|cjs)$/.test(entry.name) && !/\.(test|spec)\.ts$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
        out.push(full);
      }
    }
  };
  for (const root of roots) {
    if (fs.existsSync(root)) walk(root);
  }
  return out;
}

const relative = (file: string): string => path.relative(ROOT, file).replace(/\\/g, '/');

interface Recorded { file: string; line: string; reason: string }

function compare(found: { file: string; line: string }[], allowed: Recorded[]): { unrecorded: string[]; gone: string[] } {
  const key = (entry: { file: string; line: string }): string => `${entry.file}: ${entry.line}`;
  const foundKeys = new Set(found.map(key));
  const allowedKeys = new Set(allowed.map(key));
  return {
    unrecorded: [...foundKeys].filter((entry) => !allowedKeys.has(entry)).sort(),
    gone: [...allowedKeys].filter((entry) => !foundKeys.has(entry)).sort(),
  };
}

const FILES = sourceFiles();
const linesOf = (file: string): string[] => fs.readFileSync(file, 'utf8').split(/\r?\n/);
const isComment = (line: string): boolean => /^\s*(\*|\/\/|\/\*)/.test(line);

describe('places nobody named', () => {
  it('scans the shipped sources', () => {
    expect(FILES.length).toBeGreaterThan(200);
    expect(FILES.map(relative)).toContain('packages/shared/src/utils/tool-lookup.ts');
  });

  // A quoted path that starts at a drive's root and is not under Program Files, Users or Windows.
  it('names no folder at the root of a Windows drive outside the table that only mentions them', () => {
    const DRIVE_ROOT = /['"`][A-Za-z]:(?:\\\\|\/)(?!Program Files|Users(?:\\\\|\/)|Windows(?:\\\\|\/|['"`]))[^'"`]/;
    const MENTION_ONLY = 'packages/shared/src/utils/tool-lookup.ts';
    const allowed: Recorded[] = [];
    const found: { file: string; line: string }[] = [];
    for (const file of FILES) {
      if (relative(file) === MENTION_ONLY) continue;
      for (const line of linesOf(file)) {
        if (!isComment(line) && DRIVE_ROOT.test(line)) found.push({ file: relative(file), line });
      }
    }
    expect(compare(found, allowed)).toEqual({ unrecorded: [], gone: [] });
    // The table itself is read by one function, which builds a message and returns no path to run.
    const table = fs.readFileSync(path.join(ROOT, MENTION_ONLY), 'utf8');
    expect(table.match(/DRIVE_ROOT_INSTALLS/g)).toHaveLength(2);
  });

  it('resolves no tool through the `which` package or `where.exe`', () => {
    const FINDER = /from ['"]which['"]|require\(['"]which['"]\)|['"`]where(?:\.exe)?['"`]|['"`]which['"`]|command -v/;
    const allowed: Recorded[] = [
      {
        file: 'packages/adapter-dotnet/src/utils/dotnet-utils.ts',
        line: "      ['process', 'where', `ProcessId=${pid}`, 'get', 'ExecutablePath', '/VALUE'],",
        reason: "An argument to wmic (its query word), not the where.exe finder.",
      },
    ];
    const found: { file: string; line: string }[] = [];
    for (const file of FILES) {
      for (const line of linesOf(file)) {
        if (!isComment(line) && FINDER.test(line)) found.push({ file: relative(file), line });
      }
    }
    expect(compare(found, allowed)).toEqual({ unrecorded: [], gone: [] });
  });

  // Node on Windows looks for a program given by bare name in the child's working directory
  // before PATH. Every start of a program goes through `resolveCommand`, or is recorded here
  // with where its command comes from. (Line by line: a call whose first argument is on the
  // next line is not seen; the two that exist go through the process manager.)
  it('starts no program by a name it has not resolved', () => {
    const START = /\b(?:spawn|spawnSync|execFile|execFileSync|execFileAsync|nodeSpawn|spawnFn|crossSpawn|spawnCobc)\(\s*([^,)\s][^,)]*)/;
    const allowed: Recorded[] = [
      { file: 'src/proxy/dap-proxy-adapter-manager.ts', line: "    const adapterProcess = this.processSpawner.spawn(command, args, spawnOptions);", reason: 'The proxy\'s spawner, which resolves the command (dap-proxy-dependencies.ts).' },
      { file: 'src/proxy/dap-proxy-adapter-manager.ts', line: "            const killer = this.processSpawner.spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {", reason: 'The same spawner.' },
      { file: 'src/proxy/dap-proxy-worker.ts', line: '      const spawnResult = await this.processManager!.spawn({', reason: 'The adapter manager above, by its options object.' },
      // windows-hide-exempt: recorded source text, not a call
      { file: 'src/session/log-message-checkers.ts', line: '      child = spawn(runtime.command, spec.args, { cwd: runtime.cwd, env: runtime.env });', reason: 'The production CheckerSpawn is defaultSpawn, which resolves against the runtime environment.' },
      { file: 'src/cli/commands/doctor/platform-checks.ts', line: "    ({ stdout } = await processManager.execFile('docker', [", reason: 'The process manager, which resolves the command.' },
      { file: 'packages/adapter-cobol/src/build/cobc-spawn.ts', line: '    return spawn(resolved, args, { windowsHide: true, ...options, shell: false });', reason: 'The command resolved two lines above.' }, // windows-hide-exempt: recorded source text, not a call
      { file: 'packages/adapter-cobol/src/build/cobc-spawn.ts', line: '  return crossSpawn(resolved, args, { ...options, shell: false });', reason: 'The same resolved command, for a launcher script.' },
      { file: 'packages/adapter-cobol/src/build/cobc-locator.ts', line: "      const child = spawnCobc(command, ['--version'], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });", reason: 'spawnCobc resolves the command (cobc-spawn.ts).' },
      { file: 'packages/adapter-cobol/src/build/gnucobol-builder.ts', line: "        child = this.spawnFn(this.deps.cobc.path, args, { cwd, env: this.buildEnvironment(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });", reason: 'The located compiler, a full path, through spawnCobc.' },
      { file: 'packages/adapter-cobol/src/shim/shim-core.ts', line: "    child = spawnFn(command, [...args, '--auth-token', token], { stdio: [stdinFd ?? 'ignore', 'inherit', 'inherit'], windowsHide: true });", reason: 'The CodeLLDB path resolved by resolveCommand in CobolDebugAdapter.buildAdapterCommand and passed to the shim in engineCommand.' },
      { file: 'packages/adapter-dart/src/bridge/dap-stdio-bridge-core.ts', line: "    const killer = nodeSpawn(TASKKILL, ['/PID', String(pid), '/T', '/F'], {", reason: 'taskkill by its full path under the Windows directory.' },
      { file: 'packages/adapter-dart/src/bridge/dap-stdio-bridge-core.ts', line: '      child = spawnFn(options.command, options.args, {', reason: 'The SDK executable by the full path the locator found.' },
      { file: 'packages/adapter-dotnet/src/utils/netcoredbg-bridge-core.ts', line: "    const killer = spawn(TASKKILL, ['/PID', String(pid), '/T', '/F'], {", reason: 'taskkill by its full path under the Windows directory.' }, // windows-hide-exempt: recorded source text, not a call
      { file: 'packages/adapter-dotnet/src/utils/netcoredbg-bridge-core.ts', line: "    netcoredbg = spawnFn(netcoredbgPath, ['--interpreter=vscode'], {", reason: 'netcoredbg by the path the adapter resolved.' },
    ];
    const found: { file: string; line: string }[] = [];
    for (const file of FILES) {
      for (const line of linesOf(file)) {
        if (isComment(line)) continue;
        const start = START.exec(line);
        if (!start || /^(?:resolveCommand\(|command: string|file: string)/.test(start[1]!)) continue;
        if (/^\s*(?:export\s+)?(?:async\s+)?(?:function\s+)?\w+\([^)]*\)\s*[:{]/.test(line) && /:\s*\w/.test(start[1]!)) continue; // a declaration, not a call
        found.push({ file: relative(file), line });
      }
    }
    expect(compare(found, allowed)).toEqual({ unrecorded: [], gone: [] });
  });

  // A command line run through a shell is looked up by the shell, and cmd.exe looks in the
  // working directory before PATH. Programs are started by name with their arguments.
  it('runs no command line through a shell', () => {
    const SHELL = /shell:\s*true|\bexecSync\(|promisify\(exec\)|\bexec\b[^\n]*from ['"](?:node:)?child_process['"]|processManager\??\.exec\(/;
    const allowed: Recorded[] = [
      {
        file: 'src/implementations/process-manager-impl.ts',
        line: "import { spawn, SpawnOptions, exec, execFile } from 'child_process';",
        reason: "The IProcessManager.exec member, kept for the interface; no shipped code calls it (the next test line).",
      },
      {
        file: 'src/implementations/process-manager-impl.ts',
        line: 'const execAsync = promisify(exec);',
        reason: 'The same member.',
      },
      {
        file: 'src/implementations/process-manager-impl.ts',
        line: "    // promisify(exec) resolves to { stdout: string, stderr: string }",
        reason: 'A comment inside that member.',
      },
      {
        file: 'src/implementations/process-manager-impl.ts',
        line: "    // Fallback - this shouldn't be reached with Node.js promisify(exec)",
        reason: 'A comment inside that member.',
      },
    ];
    const found: { file: string; line: string }[] = [];
    for (const file of FILES) {
      for (const line of linesOf(file)) {
        if (SHELL.test(line)) found.push({ file: relative(file), line });
      }
    }
    expect(compare(found, allowed)).toEqual({ unrecorded: [], gone: [] });
  });

  // A file of the installation is looked for inside the package the code runs from. Four
  // directories up from an installed package is the project it was installed into, or the root
  // of a drive; and `/app/...`, the image's layout, is a drive-root folder on Windows.
  it('looks for no file of the installation above its package, and for the image only off Windows', () => {
    const FOUR_UP = /(?:'\.\.',\s*){4}|(?:\.\.[\\/]){4}/;
    const IMAGE_PATH = /['"`]\/app\//;
    const allowed: Recorded[] = [
      {
        file: 'src/index.ts',
        line: "    const logDir = '/app/logs';",
        reason: 'Written only when MCP_CONTAINER says this is the image; a log directory, nothing is run from it.',
      },
      {
        file: 'src/utils/logger.ts',
        line: "  let logFilePath = options.file || (isContainerRuntime() ? '/app/logs/debug-mcp-server.log' : '');",
        reason: 'The image\'s log file, only when MCP_CONTAINER says this is the image.',
      },
    ];
    const found: { file: string; line: string }[] = [];
    for (const file of FILES) {
      for (const line of linesOf(file)) {
        if (isComment(line)) continue;
        if (FOUR_UP.test(line) || (IMAGE_PATH.test(line) && !line.includes('containerPath('))) found.push({ file: relative(file), line });
      }
    }
    expect(compare(found, allowed)).toEqual({ unrecorded: [], gone: [] });
  });

  // `parent = path.dirname(dir)` compared with `dir`, or a stop at `path.parse(...).root`.
  it('walks up the directory tree only through discoveryDirectories, or where recorded', () => {
    const CLIMB = /(\w+)\s*=\s*(?:\w+\.)?dirname\(\s*(\w+)\s*\)[\s\S]{0,300}?\b(?:\1\s*[!=]==\s*\2|\2\s*[!=]==\s*\1)\b/;
    const TO_ROOT = /parse\([^)]*\)\.root/;
    const allowed: { file: string; reason: string }[] = [
      {
        file: 'packages/shared/src/utils/discovery-walk.ts',
        reason: 'The one walk every project search goes through.',
      },
      {
        file: 'packages/shared/src/utils/tool-lookup.ts',
        reason: 'packageRootOf: up to the package.json of the package the running code belongs to, at most six levels. It bounds where installation files are looked for; nothing found by it is run.',
      },
      {
        file: 'packages/shared/src/interfaces/adapter-policy-java.ts',
        reason: "Splits a source file's own path into its directory names, to try the last few under each classpath directory the launch named. It reads nothing above the source.",
      },
    ];
    const found = FILES.filter((file) => {
      const text = fs.readFileSync(file, 'utf8');
      return CLIMB.test(text) || TO_ROOT.test(text);
    }).map(relative);
    const allowedFiles = allowed.map((entry) => entry.file);
    expect({
      unrecorded: found.filter((file) => !allowedFiles.includes(file)).sort(),
      gone: allowedFiles.filter((file) => !found.includes(file)).sort(),
    }).toEqual({ unrecorded: [], gone: [] });
  });
});
