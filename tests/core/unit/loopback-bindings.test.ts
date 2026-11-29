/**
 * Line-level tripwire for listener defaults and agent-facing bind guidance (#1389).
 * Like check-structure.mjs, resolve the repository from this module, normalize
 * paths to forward slashes and compare both additions and removals with a record.
 * Walk the requested source roots directly so new, untracked files count too.
 *
 * This is not an AST or a network audit: comments and strings count; variable
 * values, aliases, computed calls and multiline arguments cannot be resolved. A
 * listen line without a literal loopback host is reviewed, including calls with
 * a host variable or arguments continued on the next line. Of the listeners that
 * are not Node's, only the Java bridge's `new ServerSocket(` is recognised; what
 * a spawned debug adapter binds by its own default is outside this scan.
 */
import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));

interface Occurrence {
  file: string;
  line: string;
}

interface AllowedOccurrence extends Occurrence {
  reason: string;
}

// Exact text, including indentation: changing or removing a line requires review.
const ALLOWED: AllowedOccurrence[] = [
  {
    "file": "packages/adapter-dart/src/bridge/dap-stdio-bridge-core.ts",
    "line": "    server.listen(options.port, host, () => {",
    "reason": "Dart bridge receives the session adapterHost, 127.0.0.1; standalone use defaults to loopback."
  },
  {
    "file": "packages/adapter-mock/src/mock-adapter-process.ts",
    "line": "    this.server.listen(port, host, () => {",
    "reason": "Mock adapter receives the session adapterHost, 127.0.0.1, as its host argument."
  },
  {
    "file": "packages/shared/src/utils/deadline.ts",
    "line": "    tree.listen(outside);",
    "reason": "DeadlineTree.listen subscribes to an AbortSignal; it opens no network socket."
  },
  {
    "file": "packages/shared/src/utils/loopback-host.ts",
    "line": " * Anything else — a LAN address, a container or pod name, `0.0.0.0` — is not",
    "reason": "Documentation excludes the bind-all address from loopback destinations."
  },
  {
    "file": "packages/shared/src/utils/loopback-host.ts",
    "line": " * loopback: `0.0.0.0` is a bind-all address, never a destination.",
    "reason": "Documentation explains why a bind-all address is never a destination."
  },
  {
    "file": "src/cli/bind-address.ts",
    "line": " * `http` used to call `app.listen(port)`, which binds",
    "reason": "Historical example explains the unsafe hostless HTTP default that was replaced."
  },
  {
    "file": "src/cli/bind-address.ts",
    "line": " * `MCP_HTTP_BIND=0.0.0.0` so a published port keeps working; the `-p",
    "reason": "Documents the explicit Docker bind-all override and loopback port publishing."
  },
  {
    "file": "src/cli/bind-address.ts",
    "line": "      '0.0.0.0 listens on every interface and is reachable from other machines — pair it with ' +",
    "reason": "CLI help warns that an explicit bind-all address is reachable from other machines."
  },
  {
    "file": "src/cli/bind-address.ts",
    "line": "    throw new BindAddressError(`${chosen.origin} is empty; give an IP address such as 127.0.0.1 or 0.0.0.0`);",
    "reason": "Validation error lists valid IP literals for an explicitly configured HTTP bind."
  },
  {
    "file": "src/cli/bind-address.ts",
    "line": "      `${chosen.origin} value '${trimmed}' is not an IP address; give one such as 127.0.0.1, 0.0.0.0 or :: ` +",
    "reason": "Validation error lists valid IP literals rather than accepting DNS hostnames."
  },
  {
    "file": "src/cli/bind-address.ts",
    "line": "/** 0.0.0.0 or :: — every interface (`::` is dual-stack unless ipv6Only). */",
    "reason": "Documents the wildcard-address predicate used by HTTP bind validation."
  },
  {
    "file": "src/cli/bind-address.ts",
    "line": "  return bare === '0.0.0.0' || bare === '::';",
    "reason": "Detects explicit wildcard HTTP binds so their handling can be validated."
  },
  {
    "file": "src/cli/bind-address.ts",
    "line": " * softening: the image's own `MCP_HTTP_BIND=0.0.0.0` under `MCP_CONTAINER=true`",
    "reason": "Explains that Docker wildcard binding does not soften remote-attach policy."
  },
  {
    "file": "src/cli/bind-address.ts",
    "line": "        'Give one it has, 0.0.0.0 for every interface, or 127.0.0.1.'",
    "reason": "Unavailable-address diagnostic offers explicit wildcard or loopback alternatives."
  },
  {
    "file": "src/cli/http-command.ts",
    "line": "    const server = app.listen(port, bind.address);",
    "reason": "HTTP uses the validated bind.address, defaulting to loopback with explicit operator overrides."
  },
  {
    "file": "tools/dev-proxy/backend-subscriptions.mjs",
    "line": "      open = await client.listen({",
    "reason": "MCP client.listen opens a subscription stream to the backend, not a listening socket."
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
  const packageSources = fs.readdirSync(path.join(ROOT, 'packages'), { withFileTypes: true })
    .filter(entry => entry.isDirectory() && fs.existsSync(path.join(ROOT, 'packages', entry.name, 'src')))
    .flatMap(entry => walk(`packages/${entry.name}/src`).filter(file => file.endsWith('.ts')));
  return [
    ...walk('src').filter(file => file.endsWith('.ts')),
    ...packageSources,
    ...walk('packages/adapter-java/java').filter(file => /^packages\/adapter-java\/java\/[^/]+\.java$/.test(file)),
    ...walk('skills').filter(file => file.endsWith('.md')),
    ...walk('tools/dev-proxy').filter(file => /^tools\/dev-proxy\/[^/]+\.mjs$/.test(file))
  ].sort();
}

function suspicious(line: string): boolean {
  // Stop at the first closing parenthesis: unrelated text later on the line
  // must not supply a host, and a second listen call needs its own host.
  const listens = [...line.matchAll(/\.listen\s*\(([^)]*)/g)];
  // The Java bridge: a ServerSocket constructed without a bind address listens
  // on every interface (the free-port probe did, until #1387).
  const javaListener = /new\s+ServerSocket\s*\(/.test(line) &&
    !/getLoopbackAddress\s*\(\s*\)|"(?:127\.0\.0\.1|localhost|::1)"/.test(line);
  return line.includes('address=*') || line.includes('0.0.0.0') || javaListener ||
    listens.some(listen => !/['"](?:127\.0\.0\.1|localhost|::1)['"]/.test(listen[1]));
}

function differences(found: Occurrence[], allowed: AllowedOccurrence[]): string[] {
  const remaining = [...allowed];
  const problems: string[] = [];
  for (const occurrence of found) {
    const index = remaining.findIndex(entry => entry.file === occurrence.file && entry.line === occurrence.line);
    if (index === -1) {
      problems.push(`New occurrence: ${occurrence.file}\n${occurrence.line}\nBind loopback (127.0.0.1), or add this exact line to ALLOWED with a one-line reason.`);
    } else {
      remaining.splice(index, 1);
    }
  }
  for (const entry of remaining) {
    problems.push(`Stale allowance: ${entry.file}\n${entry.line}\nRemove this entry from ALLOWED; it no longer matches an occurrence.`);
  }
  return problems;
}

describe('loopback bindings and guidance', () => {
  it('records every reviewed occurrence and rejects stale allowances', () => {
    const found = sourceFiles().flatMap(file => fs.readFileSync(path.join(ROOT, file), 'utf8')
      .split(/\r?\n/).filter(suspicious).map(line => ({ file, line })));
    for (const entry of ALLOWED) {
      expect(entry.reason.trim(), `${entry.file}: give a one-line reason`).not.toBe('');
      expect(entry.reason).not.toMatch(/[\r\n]/);
    }
    expect(differences(found, ALLOWED).join('\n\n')).toBe('');
  });

  it.each([
    ['address=*:<port>', true],
    ['address=0.0.0.0:5005', true],
    ['server.listen(0, () => {', true],
    ['server.listen({', true],
    ['server.listen(port, host);', true],
    ['server.listen(port); log("127.0.0.1");', true],
    ['a.listen(0, "127.0.0.1"); b.listen(0);', true],
    ['server.listen(0, "127.0.0.1", callback);', false],
    ["server.listen({ port, host: '127.0.0.1' }, callback);", false],
    ['address=127.0.0.1:<port>', false],
    ['try (ServerSocket ss = new ServerSocket(0)) {', true],
    ['try (ServerSocket ss = new ServerSocket(port)) {', true],
    ['try (ServerSocket ss = new ServerSocket(0, 1, InetAddress.getLoopbackAddress())) {', false]
  ])('classifies %s', (line, expected) => {
    expect(suspicious(line)).toBe(expected);
  });

  it('requires exact text and counts repeated occurrences separately', () => {
    const allowed = { file: 'src/example.ts', line: 'server.listen(port);', reason: 'Example reviewed for this test.' };
    expect(differences([allowed], [allowed])).toEqual([]);
    expect(differences([], [allowed]).join()).toContain('Stale allowance');
    expect(differences([allowed, allowed], [allowed]).join()).toContain('New occurrence');
    const changed = { ...allowed, line: ` ${allowed.line}` };
    expect(differences([changed], [allowed]).join()).toMatch(/New occurrence[\s\S]*Stale allowance/);
  });
});
