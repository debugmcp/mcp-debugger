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
 * Rules: an IPv4 wildcard address, [::], --listen with a colon-leading value,
 * address=* anywhere and, on a line that names JDWP, address= without a
 * loopback host, .listen without a literal loopback host, and
 * ServerSocket/InetSocketAddress constructors without loopback arguments.
 * Calls are bounded by matching parentheses on this line, respecting quotes.
 * A call that continues on the next line is judged on the arguments it has
 * already finished, so `listen(0, '127.0.0.1', () => {` passes and
 * `listen({` goes to review. Fallbacks, ternaries and spreads cannot establish
 * a literal host. Comments and strings still count as text.
 * This is not a language parser or a network audit: aliases, computed calls,
 * runtime values and native adapters' defaults cannot be resolved. Only these
 * shapes are covered; another listener API or spelling may need a new rule.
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

/** Only this line: balance parentheses, skipping parentheses inside quotes. */
function callArguments(line: string, opening: number): { text: string; complete: boolean } {
  let depth = 1;
  let quote = '';
  for (let index = opening + 1; index < line.length; index++) {
    const char = line[index];
    if (quote) {
      if (char === '\\') index++;
      else if (char === quote) quote = '';
    } else if (char === '"' || char === "'" || char === '`') {
      quote = char;
    } else if (char === '(') {
      depth++;
    } else if (char === ')' && --depth === 0) {
      return { text: line.slice(opening + 1, index), complete: true };
    }
  }
  return { text: line.slice(opening + 1), complete: false };
}

/**
 * The arguments of an unfinished call that are already complete on this line:
 * everything before the last comma that sits outside any bracket or quote.
 * `0, '127.0.0.1', () => {` settles `0, '127.0.0.1'`; `{ port, host: 'x',`
 * settles nothing, because the object is still open.
 */
function settledArguments(text: string): string {
  let depth = 0;
  let quote = '';
  let lastComma = -1;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quote) {
      if (char === '\\') index++;
      else if (char === quote) quote = '';
    } else if (char === '"' || char === "'" || char === '`') {
      quote = char;
    } else if (char === '(' || char === '{' || char === '[') {
      depth++;
    } else if (char === ')' || char === '}' || char === ']') {
      depth--;
    } else if (char === ',' && depth === 0) {
      lastComma = index;
    }
  }
  return lastComma === -1 ? '' : text.slice(0, lastComma);
}

function rulesFor(line: string): string[] {
  const rules: string[] = [];
  if (/(?<![\w.])0\.0\.0\.0(?![\w.])/.test(line)) rules.push('ipv4-wildcard');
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

  const calls: Array<[string, RegExp]> = [
    ['listen-host', /\.listen\s*\(/g],
    ['java-server-socket', /\bnew\s+(?:java\.net\.)?ServerSocket\s*\(/g],
    ['java-inet-socket-address', /\bnew\s+(?:java\.net\.)?InetSocketAddress\s*\(/g]
  ];
  for (const [rule, pattern] of calls) {
    for (const match of line.matchAll(pattern)) {
      const args = callArguments(line, match.index + match[0].length - 1);
      // A call that continues on the next line is judged on the arguments it has
      // already finished: `listen(0, '127.0.0.1', () => {` names its host before
      // the callback opens. With none finished, the line goes to review.
      const text = args.complete ? args.text : settledArguments(args.text);
      // Strip quoted text only for the operator check; a string containing '?' is inert.
      const expressions = text.replace(/(['"`])(?:\\.|(?!\1).)*\1/g, '');
      const dynamic = /\?\?|\|\||(?<!\?)\?(?![?.])|\.\.\./.test(expressions);
      const literal = /(['"])(?:127\.0\.0\.1|localhost|::1)\1/.test(text);
      const loopback = rule === 'listen-host'
        ? literal
        : /\bgetLoopbackAddress\s*\(\s*\)/.test(expressions) || literal;
      if (dynamic || !loopback) {
        rules.push(rule);
        break;
      }
    }
  }
  return rules;
}

function differences(found: Occurrence[], allowed: AllowedOccurrence[]): string[] {
  const remaining = [...allowed];
  const problems: string[] = [];
  const newFiles = new Set<string>();
  for (const occurrence of found) {
    const index = remaining.findIndex(entry => entry.file === occurrence.file && entry.line === occurrence.line);
    if (index === -1) {
      newFiles.add(occurrence.file);
      problems.push(`New occurrence: ${occurrence.file}:${occurrence.number} [${occurrence.rules.join(', ')}]\n${occurrence.line}\nBind loopback (127.0.0.1), or add this exact line to ALLOWED with a one-line reason.`);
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
    ['// 10.0.0.0/8', []],
    ['// 0.0.0.01', []],
    ['[::]:5005', ['ipv6-wildcard']],
    ['[::1]:5005', []],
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
    ['server.listen(0, () => {', ['listen-host']],
    ['server.listen({', ['listen-host']],
    ['server.listen(0, "127.0.0.1",', []],
    ["server.listen(0, '127.0.0.1', () => {", []],
    ["server.listen({ port, host: '127.0.0.1' }, () => {", []],
    ["server.listen({ port, host: '127.0.0.1',", ['listen-host']],
    ["server.listen(port, host ?? '127.0.0.1', () => {", ['listen-host']],
    ["server.listen(0, () => { log('127.0.0.1');", ['listen-host']],
    ["server.listen(0, [1, '127.0.0.1'", ['listen-host']],
    ['server.listen(port, host);', ['listen-host']],
    ['server.listen(port); log("127.0.0.1");', ['listen-host']],
    ['server.listen(0) // not "localhost"', ['listen-host']],
    ['a.listen(0, "127.0.0.1"); b.listen(0);', ['listen-host']],
    ['server.listen(0, "127.0.0.1", callback);', []],
    ["server.listen(0, 'localhost', callback);", []],
    ["server.listen(0, '::1', callback);", []],
    ["server.listen({ port, host: '127.0.0.1' }, callback);", []],
    ["server.listen(Number(port), '127.0.0.1', cb)", []],
    ["server.listen(Number(')'), '127.0.0.1', cb)", []],
    ['server.listen(Number("("), "127.0.0.1", cb)', []],
    ["server.listen(port, host ?? '127.0.0.1');", ['listen-host']],
    ["server.listen(port, host || 'localhost');", ['listen-host']],
    ["server.listen(port, local ? '127.0.0.1' : host);", ['listen-host']],
    ["server.listen({ port, host: '127.0.0.1', ...rest });", ['listen-host']],
    ["server.listen(port, '127.0.0.1', () => log('?'));", []],
    ['server.listen(port, "127.0.0.1", () => log("?"));', []],
    ['server.listen(port, "127.0.0.1", () => log(`?`));', []],
    [String.raw`server.listen(Number('\')'), '127.0.0.1', cb)`, []],
    ['new ServerSocket(0)', ['java-server-socket']],
    ['renew ServerSocket(port)', []],
    ['new java.net.ServerSocket(port)', ['java-server-socket']],
    ['new ServerSocket(port); log("127.0.0.1");', ['java-server-socket']],
    ['new ServerSocket(0) // not "localhost"', ['java-server-socket']],
    ['new ServerSocket(0, 1, InetAddress.getLoopbackAddress())', []],
    ['new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))', []],
    ['new ServerSocket(0, 1, InetAddress.getByName("localhost"))', []],
    ['new ServerSocket(0, 1, InetAddress.getByName("::1"))', []],
    ['new java.net.ServerSocket(0, 1, InetAddress.getLoopbackAddress())', []],
    ['new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"),', []],
    ['new ServerSocket(0, 1,', ['java-server-socket']],
    ['new InetSocketAddress(port)', ['java-inet-socket-address']],
    ['new java.net.InetSocketAddress(port)', ['java-inet-socket-address']],
    ['new InetSocketAddress(port); log("127.0.0.1");', ['java-inet-socket-address']],
    ['new InetSocketAddress(InetAddress.getLoopbackAddress(), port)', []],
    ['new InetSocketAddress("127.0.0.1", port)', []],
    ['new InetSocketAddress("localhost", port)', []],
    ['new InetSocketAddress("::1", port)', []],
    ['new java.net.InetSocketAddress("127.0.0.1", port)', []],
    ['new InetSocketAddress("127.0.0.1",', []],
    ['new InetSocketAddress(', ['java-inet-socket-address']]
  ] satisfies Array<[string, string[]]>)('classifies %s', (line, expected) => {
    expect(rulesFor(line)).toEqual(expected);
  });

  it('requires exact text and counts repeated occurrences separately', () => {
    const allowed = { file: 'src/example.ts', line: 'server.listen(port);', reason: 'Example reviewed for this test.' };
    const occurrence = { ...allowed, number: 3, rules: ['listen-host'] };
    expect(differences([occurrence], [allowed])).toEqual([]);
    expect(differences([], [allowed]).join()).toContain('Stale allowance');
    expect(differences([occurrence, occurrence], [allowed]).join()).toContain('New occurrence');
    const changed = { ...occurrence, line: ` ${allowed.line}` };
    const message = differences([changed], [allowed]).join('\n');
    expect(message).toContain('src/example.ts:3 [listen-host]');
    expect(message).toMatch(/New occurrence[\s\S]*Stale allowance/);
    expect(message).toContain('If you edited a recorded line, update its text in ALLOWED.');
    expect(differences([occurrence], []).join()).not.toContain('If you edited');
    const stale = { ...allowed, line: 'other.listen(port);' };
    expect(differences([occurrence, occurrence], [allowed, stale]).join()).toContain('If you edited');
  });
});
