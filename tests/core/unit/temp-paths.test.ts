/**
 * Line-level tripwire for paths under the system temp directory.
 *
 * The temp directory is shared between accounts on most Linux machines: whoever creates a name
 * there first owns it. So the server and the adapters keep what they write there in one
 * directory that only this account can use, chosen by `privateStateDir()` in
 * packages/shared/src/utils/private-dir.ts, and no other shipped code names a temp path.
 *
 * Scope, as in loopback-bindings.test.ts: src and each package's src (.ts/.js/.mjs/.cjs), each
 * package's java tree (.java), packages/mcp-debugger/extensions and tools (.js/.mjs/.cjs).
 * Build scripts (packages/<name>/scripts) run at build time and are not scanned.
 *
 * What counts: a call of `tmpdir(`, any `mkdtemp`, Java's `java.io.tmpdir` and `createTemp…`,
 * a read of the TMPDIR, TEMP or TMP environment variable, and a quoted path that starts with
 * /tmp or /var/tmp. Comments and strings count as text. Every one is recorded with why it is
 * allowed; a new one fails until someone has looked at it and written that down, and a recorded
 * line that is gone fails too. The check does not see a temp path that arrives from elsewhere
 * (a caller's option, another tool's default).
 */
import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));

interface Occurrence { file: string; line: string; number: number }
interface AllowedOccurrence { file: string; line: string; reason: string }

// Exact text, including indentation: changing or removing a line requires review.
const ALLOWED: AllowedOccurrence[] = [
  {
    file: "packages/adapter-dart/src/dart-debug-adapter.ts",
    line: "      env.TMPDIR = '/var/tmp';",
    reason: "An environment value for the Dart SDK adapter inside the container image, whose /tmp may be a host mount without file events; nothing of ours is written there."
  },
  {
    file: "packages/adapter-dotnet/src/utils/dotnet-utils.ts",
    line: "      tempDir ??= fs.mkdtempSync(path.join(privateStatePath('pdbs'), 'mcp-debugger-pdbs-'));",
    reason: "A random-named folder inside this account's private state directory, for one PDB conversion."
  },
  {
    file: "packages/shared/src/utils/private-dir.ts",
    line: "  /** The temp directory to look in; `os.tmpdir()` by default. */",
    reason: "Documentation of the one function that chooses the state directory."
  },
  {
    file: "packages/shared/src/utils/private-dir.ts",
    line: "  const tmp = options.tmp ?? os.tmpdir();",
    reason: "The one place that names the temp directory: resolvePrivateStateDir checks owner, mode and links before it uses a name there."
  },
  {
    file: "packages/shared/src/utils/private-dir.ts",
    line: "  const fresh = fs.mkdtempSync(path.join(tmp, `${STATE_DIR_NAME}-tmp-`));",
    reason: "The last resort when both stable names belong to someone else: a fresh directory that only this account can use."
  }
];

function walk(directory: string): string[] {
  return fs.readdirSync(path.join(ROOT, directory), { withFileTypes: true })
    .flatMap(entry => {
      const file = `${directory}/${entry.name}`;
      if (entry.isDirectory() && entry.name !== 'node_modules') return walk(file);
      return entry.isFile() ? [file] : [];
    }).sort();
}

function sourceFiles(): string[] {
  const script = /\.(?:js|mjs|cjs)$/;
  const source = /\.(?:ts|js|mjs|cjs)$/;
  const packageSources = fs.readdirSync(path.join(ROOT, 'packages'), { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .flatMap(entry => ['src', 'java'].flatMap(directory => {
      const root = `packages/${entry.name}/${directory}`;
      if (!fs.existsSync(path.join(ROOT, root))) return [];
      return walk(root).filter(file => directory === 'java' ? file.endsWith('.java') : source.test(file));
    }));
  return [
    ...walk('src').filter(file => source.test(file)),
    ...packageSources,
    ...walk('packages/mcp-debugger/extensions').filter(file => script.test(file)),
    ...walk('tools').filter(file => script.test(file))
  ].sort();
}

function namesTempPath(line: string): boolean {
  return /\btmpdir\s*\(/.test(line)
    || /mkdtemp/.test(line)
    || /java\.io\.tmpdir|\bcreateTemp(?:File|Directory)\s*\(/.test(line)
    || /\benv(?:\.|\[\s*['"])(?:TMPDIR|TEMP|TMP)\b/.test(line)
    || /['"`]\/(?:var\/)?tmp(?=[/'"`])/.test(line);
}

function differences(found: Occurrence[], allowed: AllowedOccurrence[]): string[] {
  const remaining = [...allowed];
  const problems: string[] = [];
  for (const occurrence of found) {
    const index = remaining.findIndex(entry => entry.file === occurrence.file && entry.line === occurrence.line);
    if (index === -1) {
      problems.push(`New temp path: ${occurrence.file}:${occurrence.number}\n${occurrence.line}\nUse privateStateDir() or privateStatePath() from @debugmcp/shared, or add this exact line to ALLOWED with a one-line reason.`);
    } else {
      remaining.splice(index, 1);
    }
  }
  for (const entry of remaining) {
    problems.push(`Stale allowance: ${entry.file}\n${entry.line}\nRemove this entry from ALLOWED, or update its text if the line was edited.`);
  }
  return problems;
}

describe('paths under the system temp directory', () => {
  it('records every reviewed occurrence and rejects stale allowances', () => {
    const found = sourceFiles().flatMap(file => fs.readFileSync(path.join(ROOT, file), 'utf8')
      .split(/\r?\n/).flatMap((line, index) => namesTempPath(line) ? [{ file, line, number: index + 1 }] : []));
    for (const entry of ALLOWED) {
      expect(entry.reason.trim(), `${entry.file}: give a one-line reason`).not.toBe('');
      expect(entry.reason).not.toMatch(/[\r\n]/);
    }
    expect(differences(found, ALLOWED).join('\n\n')).toBe('');
  });

  it.each([
    ["path.join(os.tmpdir(), 'x')", true],
    ['const dir = tmpdir();', true],
    ['fs.mkdtempSync(prefix)', true],
    ['await fsp.mkdtemp(prefix)', true],
    ['System.getProperty("java.io.tmpdir")', true],
    ['Files.createTempFile("a", "b")', true],
    ['File.createTempFile("a", "b")', true],
    ['process.env.TMPDIR', true],
    ["env['TEMP']", true],
    ['inherited.TMPDIR', false],
    ["const fallback = '/tmp/tool/x.exe';", true],
    ['env.TMPDIR = "/var/tmp";', true],
    ['`/tmp/${name}`', true],
    ["'/tmpfs/x'", false],
    ["'/app/tmp/x'", false],
    ['// the temp directory', false],
    ['const tmpdirName = 1;', false],
  ] satisfies Array<[string, boolean]>)('classifies %s', (line, expected) => {
    expect(namesTempPath(line)).toBe(expected);
  });

  it('requires exact text and counts repeated occurrences separately', () => {
    const allowed = { file: 'src/example.ts', line: 'os.tmpdir();', reason: 'Example reviewed for this test.' };
    const occurrence = { ...allowed, number: 3 };
    expect(differences([occurrence], [allowed])).toEqual([]);
    expect(differences([], [allowed]).join()).toContain('Stale allowance');
    expect(differences([occurrence, occurrence], [allowed]).join()).toContain('New temp path: src/example.ts:3');
    expect(differences([{ ...occurrence, line: ' os.tmpdir();' }], [allowed]).join('\n')).toMatch(/New temp path[\s\S]*Stale allowance/);
  });
});
