/**
 * Environment variable sanitization for logging and error messages.
 *
 * Prevents sensitive values (API keys, tokens, passwords) from leaking
 * into log files, stderr captures, or MCP tool responses.
 */
import { SECRET_VALUE_ALTERNATION, redactSecretsInString } from './secret-redaction.js';

const SENSITIVE_PATTERNS = [
  /api[_-]?key/i,
  /secret/i,
  /token/i,
  /password/i,
  /credential/i,
  /private[_-]?key/i,
  /auth/i,
  /access[_-]?key/i,
  /signing/i,
];

/**
 * Short sensitive words matched as whole tokens (after splitting keys on
 * non-alphanumerics and camelCase boundaries). Token matching catches
 * GITHUB_PAT, SSH_KEY, MY_PWD, githubPat without the substring false
 * positives a plain pattern would hit (PATH, PATTERN, MONKEY).
 */
const SENSITIVE_TOKENS = new Set([
  'pat', 'key', 'keys', 'pwd', 'passwd', 'cred', 'creds', 'bearer', 'oauth', 'jwt'
]);

function hasSensitiveToken(key: string): boolean {
  return key
    .split(/[^a-zA-Z0-9]+/)
    .flatMap(part => part.split(/(?<=[a-z0-9])(?=[A-Z])/))
    .some(token => SENSITIVE_TOKENS.has(token.toLowerCase()));
}

/**
 * `session`, whatever separates it from `id`, and `id`; the letters that follow
 * directly are looked at, not consumed, so a second `session…id` later in the
 * same name is found too.
 */
const SESSION_THEN_ID = /session[^a-zA-Z0-9]*(id)(?=([a-zA-Z]*))/gi;
/** The words that begin with "id" after `session` and are not an id: the session is idle. */
const IDLE_WORDS = new Set(['idle', 'idles', 'idled', 'idling']);

const isUpper = (char: string | undefined): boolean => char !== undefined && char >= 'A' && char <= 'Z';
const isLower = (char: string | undefined): boolean => char !== undefined && char >= 'a' && char <= 'z';

/**
 * How many of the letters that follow `id` belong to the same word: an
 * upper-case `ID` runs on through capitals, stopping before the one that
 * opens the next camelCase word (`IDLEMs` is IDLE + Ms); then, in any
 * spelling, through lower-case letters (`Idle`, `idle`).
 */
function sameWordLength(id: string, letters: string): number {
  let end = 0;
  if (id === id.toUpperCase()) {
    while (isUpper(letters[end]) && !isLower(letters[end + 1])) {
      end++;
    }
  }
  while (isLower(letters[end])) {
    end++;
  }
  return end;
}

/**
 * Whether the key names a session id (issue #1129). This was the substring
 * pattern `session[_-]?id`, which also matched `SESSION_IDLE` — so this
 * server's own idle-policy settings (`MCP_DEBUG_SESSION_IDLE_MS`) were
 * displayed as redacted secrets.
 *
 * It still masks whatever follows `session…id` — `SESSION_ID`, `sessionIds`,
 * `SESSION_IDHASH`, `JSESSIONID`, and words it has no opinion on such as
 * `SESSION_IDX` — and knows one exception: the word that starts at `id` is
 * "idle". A masking rule fails closed: a name it cannot read stays masked,
 * and a number shown as `[REDACTED]` costs less than a session id shown.
 */
function namesSessionId(key: string): boolean {
  for (const match of key.matchAll(SESSION_THEN_ID)) {
    const id = match[1];
    const letters = match[2] ?? '';
    const word = id + letters.slice(0, sameWordLength(id, letters));
    if (!IDLE_WORDS.has(word.toLowerCase())) {
      return true;
    }
  }
  return false;
}

/**
 * Assign an own enumerable property even for exotic key names: a plain
 * `obj[key] = value` with key '__proto__' hits the Object.prototype setter
 * instead — the entry silently vanishes (and an object value would replace
 * the prototype). Env vars and JSON payloads can legitimately carry such
 * keys, so the sanitizers must not lose or misroute them.
 */
function setOwnProperty<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/**
 * Redact sensitive environment variable values for safe logging.
 */
export function sanitizeEnvForLogging(env: Record<string, string>): Record<string, string> {
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (SENSITIVE_PATTERNS.some(p => p.test(key)) || hasSensitiveToken(key) || namesSessionId(key)) {
      setOwnProperty(sanitized, key, '[REDACTED]');
    } else {
      setOwnProperty(sanitized, key, value);
    }
  }
  return sanitized;
}

/** Base64 hides secrets from value matching. Only the decoded length belongs in logs. */
export function memoryDataForLog(command: unknown, data: unknown): string | undefined {
  if ((command === 'readMemory' || command === 'writeMemory') && typeof data === 'string') {
    return `<${Buffer.from(data, 'base64').length} bytes>`;
  }
  return undefined;
}

/**
 * Sanitize a payload (proxy init message, launch/attach config, DAP request)
 * before logging or tracing it: every object-valued `env` property, at any
 * depth, is replaced with a count summary, and every string-valued `token` /
 * `mirrorToken` property is redacted (the DAP mirror attach capability,
 * issue #217).
 *
 * The env body is replaced with a count rather than a per-key redacted copy:
 * logs never need the values, and keyword redaction cannot anticipate every
 * secret-bearing key name (issue #146). Recursive because env objects ride
 * along in more places than `adapterCommand.env` — e.g. `launchConfig.env`
 * and the DAP `launch` request arguments carry the debuggee's environment.
 *
 * Pass the command when logging just the arguments or response body so memory
 * contents receive the same byte count as in a complete frame.
 */
export function sanitizePayloadForLogging(payload: unknown, command?: string): unknown {
  return redactEnvDeep(payload, new WeakSet(), command);
}

/**
 * The log-safe view of a DAP event body (issue #852). An `output` event's
 * body is the debuggee's own text: logged as it came, at the default level,
 * a program that prints a credential left it in plain text in two files
 * that outlive the session (the per-pid server log and the per-session
 * proxy log) while `get_output` masked the same value, and the logs grew
 * with everything a chatty program printed. The default-level record keeps
 * only the shape of the output — its category and length — and every other
 * event body goes through the same sanitizer as a request payload.
 */
export function describeDapEventBodyForLog(event: string, body: unknown): unknown {
  if (event === 'output') {
    const fields = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
    return {
      category: typeof fields.category === 'string' ? fields.category : 'console',
      outputLength: typeof fields.output === 'string' ? fields.output.length : 0
    };
  }
  return sanitizePayloadForLogging(body);
}

function redactEnvDeep(value: unknown, ancestors: WeakSet<object>, command?: unknown): unknown {
  // Value-shape masking on string leaves (issue #237): DAP response payloads
  // (variables/evaluate bodies) flow through here on their way to proxy debug
  // logs and the DAP trace file, and key-name rules cannot see a secret held
  // in a debuggee variable's *value*.
  if (typeof value === 'string') return redactSecretsInString(value).value;
  if (!value || typeof value !== 'object') return value;
  if (ancestors.has(value)) return '[circular]';
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map(item => redactEnvDeep(item, ancestors));
    }
    const out: Record<string, unknown> = {};
    const message = value as Record<string, unknown>;
    for (const [key, entry] of Object.entries(message)) {
      const summary = key === 'data' ? memoryDataForLog(command, entry) : undefined;
      if (summary !== undefined) {
        setOwnProperty(out, key, summary);
      } else if ((key === 'token' || key === 'mirrorToken') && typeof entry === 'string') {
        setOwnProperty(out, key, '[REDACTED]');
      } else if (key === 'env' && entry && typeof entry === 'object' && !Array.isArray(entry)) {
        setOwnProperty(out, key, `<${Object.keys(entry as Record<string, unknown>).length} env vars redacted>`);
      } else {
        // IPC renames request arguments and duplicates response.body at the top level.
        let childCommand: unknown;
        if (key === 'dapArgs' && message.cmd === 'dap') childCommand = message.dapCommand;
        else if (key === 'body' && message.type === 'dapResponse') {
          childCommand = (message.response as { command?: unknown } | undefined)?.command;
        } else if (key === 'arguments' || key === 'body') childCommand = message.command;
        setOwnProperty(out, key, redactEnvDeep(entry, ancestors, childCommand));
      }
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Pattern matching sensitive key names that may appear in stderr output.
 * Matches lines like `ANTHROPIC_API_KEY=sk-ant-...`, `GITHUB_PAT=...`,
 * or JSON `"OPENAI_API_KEY": "sk-..."`. The short words (pat, key, pwd, ...)
 * require an immediately following `=`, `:` or `"`, so PATH=/usr/bin stays.
 */
const STDERR_SENSITIVE_LINE = /(?:api[_-]?key|secret|token|password|passwd|pwd|credential|private[_-]?key|auth|pat|key|bearer|jwt|oauth)[=:"]\s*/i;

/**
 * Well-known secret value shapes, for secrets whose key name never appears
 * on the line. Derived from the secret-redaction rule table (issue #237) so
 * the line-scoped stderr sanitizer and the per-token tool-result redactor
 * share one corpus and cannot drift apart.
 */
const STDERR_SENSITIVE_VALUE = SECRET_VALUE_ALTERNATION;

/**
 * Sanitize stderr lines to redact any that appear to contain sensitive env var assignments.
 */
export function sanitizeStderr(lines: string[]): string[] {
  return lines.map(line => {
    if (STDERR_SENSITIVE_LINE.test(line) || STDERR_SENSITIVE_VALUE.test(line)) {
      return '[REDACTED — line contained sensitive data]';
    }
    return line;
  });
}

/**
 * Sanitize accumulated child-process output and cap it for embedding in an
 * error message or log entry. Splits on CRLF/LF, drops blank lines, redacts
 * secret-looking lines, then keeps only the last `maxLines` lines and at most
 * `maxChars` characters (ellipsis-prefixed), labelled "(last N of M lines)"
 * when lines were dropped — the same bounds ProxyManager applies to stderr
 * embedded in init-failure errors (issue #146).
 */
export function sanitizeStderrTail(
  text: string,
  opts: { maxLines?: number; maxChars?: number } = {}
): string {
  const { maxLines = 10, maxChars = 2000 } = opts;
  const all = sanitizeStderr(text.split(/\r?\n/).filter(line => line.trim().length > 0));
  const tail = all.slice(-maxLines);
  let out = tail.join('\n');
  if (out.length > maxChars) {
    out = '…' + out.slice(-maxChars);
  }
  return all.length > tail.length
    ? `${out} (last ${tail.length} of ${all.length} lines)`
    : out;
}
