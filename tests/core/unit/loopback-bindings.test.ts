/**
 * Line-level tripwire for listener defaults and agent-facing bind guidance (#1389).
 * Like check-structure.mjs, resolve the repository from this module, normalize
 * paths to forward slashes and compare both additions and removals with a record.
 * Walk the requested source roots directly so new, untracked files count too.
 *
 * Scope: src and each package's src (.ts/.js/.mjs/.cjs), each package's java
 * tree (.java), packages/mcp-debugger/extensions and tools (.js/.mjs/.cjs),
 * and the skills tree (.md).
 * docs/, examples/ and READMEs outside those roots are not scanned: #1390 owns
 * their wildcards. dist output, dependencies and other languages are out.
 *
 * Two kinds of rule.
 * An address written as text: an IPv4 wildcard address, [::], a --listen value
 * that starts with a colon, address=* anywhere and, on a line that names JDWP,
 * address= without a loopback host.
 * A listener by its spelling: every `.listen(` call, `inspector.open(` and
 * `dgram.createSocket(`, and in Java every ServerSocket or InetSocketAddress
 * constructor, `ServerSocketChannel.open(`, `createServerSocket(` and
 * `startListening(`. Some of these are not sockets, and an
 * InetSocketAddress may be for an outgoing connection: the recorded reason says
 * so. The check does not judge what such a line binds. A line scan cannot do
 * that soundly (a literal may sit in a callback, a fallback, a nested call), so
 * every one is recorded with what it binds and why, and a new one fails until
 * someone has looked at it and written that down. Two things it does not see:
 * the line elsewhere that sets a recorded listener's host, and a host handed to
 * a spawned debug adapter on its command line.
 * Comments and strings count as text. Another listener API or another spelling
 * of "every interface" needs a new rule: only these shapes are covered, and what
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
  number: number;
  rules: string[];
}

interface AllowedOccurrence {
  file: string;
  line: string;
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
    "reason": "Mock receives the session adapterHost, 127.0.0.1; a standalone start defaults to localhost."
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
    "reason": "Documents the wildcard-address predicate used by bindNotice and describeEndpoint."
  },
  {
    "file": "src/cli/bind-address.ts",
    "line": "  return bare === '0.0.0.0' || bare === '::';",
    "reason": "Identifies wildcard addresses for bindNotice and describeEndpoint."
  },
  {
    "file": "src/cli/bind-address.ts",
    "line": " * softening: the image's own `MCP_HTTP_BIND=0.0.0.0` under `MCP_CONTAINER=true`",
    "reason": "Documents info instead of warn for the startup notice of the image's own wildcard bind."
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
  },
  {
    "file": "packages/adapter-cobol/src/shim/shim-core.ts",
    "line": "        listener.listen(0, '127.0.0.1');",
    "reason": "The COBOL shim binds 127.0.0.1 so the CodeLLDB process it spawns can connect back with a one-time token. The shim closes the listener once it accepts the engine."
  },
  {
    "file": "packages/adapter-cobol/src/shim/shim-core.ts",
    "line": "    server.listen(config.listenPort, '127.0.0.1', () => {",
    "reason": "The COBOL shim's DAP socket for the proxy: binds 127.0.0.1."
  },
  {
    "file": "packages/adapter-dotnet/src/utils/netcoredbg-bridge-core.ts",
    "line": "  server.listen(port, '127.0.0.1');",
    "reason": "The netcoredbg TCP-to-stdio bridge, for the proxy: binds 127.0.0.1."
  },
  {
    "file": "packages/adapter-java/java/JdiDapServer.java",
    "line": "        try (ServerSocket serverSocket = new ServerSocket(port, 1, InetAddress.getLoopbackAddress())) {",
    "reason": "The Java bridge's DAP socket for the proxy: binds the JVM's loopback address, one client (#1394 covers a JVM that prefers IPv6)."
  },
  {
    "file": "packages/adapter-java/java/JdiDapServer.java",
    "line": "        try (ServerSocket ss = new ServerSocket(0, 1, InetAddress.getLoopbackAddress())) {",
    "reason": "The Java bridge's free-port probe for the launched JVM's JDWP port: binds the loopback address and closes at once."
  },
  {
    "file": "src/implementations/network-manager-impl.ts",
    "line": "      server.listen(0, '127.0.0.1', () => {",
    "reason": "The server's free-port probe for a session's adapter port: binds 127.0.0.1 and closes at once."
  },
  {
    "file": "src/proxy/dap-mirror-server.ts",
    "line": "      server.listen({ port, host: '127.0.0.1' }, () => {",
    "reason": "The DAP mirror endpoint of expose_session: binds 127.0.0.1 on a random port, behind a token."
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
    ...walk('skills').filter(file => file.endsWith('.md')),
    ...walk('tools').filter(file => script.test(file))
  ].sort();
}

const LISTENER_RULES = ['listener', 'java-socket'];

function rulesFor(line: string): string[] {
  const rules: string[] = [];
  if (/(?<![\d.])0\.0\.0\.0(?!\d|\.\d)/.test(line)) rules.push('ipv4-wildcard');
  // A quoted `::` is not a rule: pytest node ids and scope paths are written with it.
  if (/\[::\]/.test(line)) rules.push('ipv6-wildcard');
  if (/--listen(?:=|\s+)\s*:/.test(line)) rules.push('wildcard-listen-option');
  // `address=*` is a wildcard wherever it is written. Any other value is judged
  // only on a line that names JDWP, so an unrelated `address=` (a log line, a
  // query string) is not a finding.
  const addresses = [...line.matchAll(/\baddress=([^\s,;'"`)]*)/g)];
  const loopbackAddress = /^(?:127\.0\.0\.1|localhost|\[::1\]|::1):/;
  if (addresses.some(match => match[1].startsWith('*')) ||
      (/jdwp/i.test(line) && addresses.some(match => !loopbackAddress.test(match[1])))) {
    rules.push('jdwp-address');
  }
  // A listening socket, whatever it binds: recorded, not judged.
  if (/\.listen\s*\(|\b(?:inspector\.open|dgram\.createSocket)\s*\(/.test(line)) rules.push('listener');
  if (/\bnew\s+(?:java\.net\.)?(?:ServerSocket|InetSocketAddress)\s*\(|\b(?:ServerSocketChannel\.open|createServerSocket|startListening)\s*\(/.test(line)) {
    rules.push('java-socket');
  }
  return rules;
}

function advice(rules: string[]): string {
  return rules.some(rule => LISTENER_RULES.includes(rule))
    ? 'A .listen( call or a Java socket constructor. Add this exact line to ALLOWED with what it binds and why, or why it opens no socket; bind 127.0.0.1 unless an operator chooses the address.'
    : 'Write a loopback address, or add this exact line to ALLOWED with a one-line reason.';
}

function differences(found: Occurrence[], allowed: AllowedOccurrence[]): string[] {
  const remaining = [...allowed];
  const problems: string[] = [];
  const newFiles = new Set<string>();
  for (const occurrence of found) {
    const index = remaining.findIndex(entry => entry.file === occurrence.file && entry.line === occurrence.line);
    if (index === -1) {
      newFiles.add(occurrence.file);
      problems.push(`New occurrence: ${occurrence.file}:${occurrence.number} [${occurrence.rules.join(', ')}]\n${occurrence.line}\n${advice(occurrence.rules)}`);
    } else {
      remaining.splice(index, 1);
    }
  }
  for (const entry of remaining) {
    problems.push(`Stale allowance: ${entry.file} [${rulesFor(entry.line).join(', ') || 'no rule still matches'}; no matching source line]\n${entry.line}\nRemove this entry from ALLOWED; it no longer matches an occurrence.`);
  }
  for (const file of new Set(remaining.map(entry => entry.file))) {
    if (newFiles.has(file)) {
      problems.push(`${file}: If you edited a recorded line, update its text in ALLOWED.`);
    }
  }
  return problems;
}

describe('loopback bindings and guidance', () => {
  it('records every reviewed occurrence and rejects stale allowances', () => {
    const found = sourceFiles().flatMap(file => fs.readFileSync(path.join(ROOT, file), 'utf8')
      .split(/\r?\n/).flatMap((line, index) => {
        const rules = rulesFor(line);
        return rules.length ? [{ file, line, number: index + 1, rules }] : [];
      }));
    for (const entry of ALLOWED) {
      expect(entry.reason.trim(), `${entry.file}: give a one-line reason`).not.toBe('');
      expect(entry.reason).not.toMatch(/[\r\n]/);
    }
    expect(differences(found, ALLOWED).join('\n\n')).toBe('');
  });

  it.each([
    ['0.0.0.0', ['ipv4-wildcard']],
    ['binds 0.0.0.0.', ['ipv4-wildcard']],
    ['--host 0.0.0.0 --port 1', ['ipv4-wildcard']],
    ['// 10.0.0.0/8', []],
    ['// 0.0.0.01', []],
    ['// 0.0.0.0.1', []],
    ['[::]:5005', ['ipv6-wildcard']],
    ['[::1]:5005', []],
    ["nodeId.split('::')", []],
    ['dlv dap --listen=:port', ['wildcard-listen-option']],
    ['dlv dap --listen :port', ['wildcard-listen-option']],
    ['dlv dap --listen=127.0.0.1:5005', []],
    ['address=*:5005', ['jdwp-address']],
    ['address=*:<port>', ['jdwp-address']],
    ['address=5005', []],
    ['(address=${attachHost})', []],
    ['address=[::]:5005', ['ipv6-wildcard']],
    ['address=0.0.0.0:5005', ['ipv4-wildcard']],
    ['-agentlib:jdwp=transport=dt_socket,server=y,address=5005', ['jdwp-address']],
    ['-agentlib:jdwp=transport=dt_socket,server=y,address=<port>', ['jdwp-address']],
    ['-agentlib:jdwp=transport=dt_socket,server=y,address=*:5005', ['jdwp-address']],
    ['-agentlib:jdwp=transport=dt_socket,server=y,address=[::]:5005', ['ipv6-wildcard', 'jdwp-address']],
    ['-agentlib:jdwp=transport=dt_socket,server=y,address=0.0.0.0:5005', ['ipv4-wildcard', 'jdwp-address']],
    ['-agentlib:jdwp=transport=dt_socket,server=y,address=127.0.0.1:<port>', []],
    ['-agentlib:jdwp=transport=dt_socket,server=y,address=localhost:5005', []],
    ['-agentlib:jdwp=transport=dt_socket,server=y,address=[::1]:5005', []],
    ['-agentlib:jdwp=transport=dt_socket,server=y,address=::1:5005', []],
    ['-agentlib:jdwp=transport=dt_socket,server=y,address=127.0.0.10:5005', ['jdwp-address']],
    ['-agentlib:jdwp=transport=dt_socket,server=y,address=', ['jdwp-address']],
    ['-agentlib:jdwp=transport=dt_socket,server=y,myaddress=5005', []],
    ['JDWP: address=5005', ['jdwp-address']],
    ['server.listen(0, () => {', ['listener']],
    ['server.listen({', ['listener']],
    ['server .listen (port);', ['listener']],
    ['a.listen(0); b.listen(1);', ['listener']],
    ["server.listen(0, '127.0.0.1', callback);", ['listener']],
    ["server.listen({ port, host: '127.0.0.1' }, callback);", ['listener']],
    ['tree.listen(outside);', ['listener']],
    ['emitter.listening(port);', []],
    ['const listen = 1;', []],
    ['inspector.open(0);', ['listener']],
    ["inspector.open(9229, '::');", ['listener']],
    ["dgram.createSocket('udp4');", ['listener']],
    ['handler.bind(this);', []],
    ['new ServerSocket(0)', ['java-socket']],
    ['new ServerSocket(0, 1, InetAddress.getLoopbackAddress())', ['java-socket']],
    ['new java.net.ServerSocket(port)', ['java-socket']],
    ['renew ServerSocket(port)', []],
    ['ServerSocket serverSocket;', []],
    ['new InetSocketAddress(port)', ['java-socket']],
    ['new java.net.InetSocketAddress("127.0.0.1", port)', ['java-socket']],
    ['InetSocketAddress remote;', []],
    ['ServerSocketChannel.open().bind(null);', ['java-socket']],
    ['factory.createServerSocket(port)', ['java-socket']],
    ['connector.startListening(args)', ['java-socket']]
  ] satisfies Array<[string, string[]]>)('classifies %s', (line, expected) => {
    expect(rulesFor(line)).toEqual(expected);
  });

  it('requires exact text and counts repeated occurrences separately', () => {
    const allowed = { file: 'src/example.ts', line: 'server.listen(port);', reason: 'Example reviewed for this test.' };
    const occurrence = { ...allowed, number: 3, rules: ['listener'] };
    expect(differences([occurrence], [allowed])).toEqual([]);
    expect(differences([], [allowed]).join()).toContain('Stale allowance');
    expect(differences([occurrence, occurrence], [allowed]).join()).toContain('New occurrence');
    const changed = { ...occurrence, line: ` ${allowed.line}` };
    const message = differences([changed], [allowed]).join('\n');
    expect(message).toContain('src/example.ts:3 [listener]');
    expect(message).toContain('A .listen( call or a Java socket constructor.');
    expect(message).toMatch(/New occurrence[\s\S]*Stale allowance/);
    expect(message).toContain('If you edited a recorded line, update its text in ALLOWED.');
    expect(differences([occurrence], []).join()).not.toContain('If you edited');
    const stale = { ...allowed, line: 'other.listen(port);' };
    expect(differences([occurrence, occurrence], [allowed, stale]).join()).toContain('If you edited');
  });
});
