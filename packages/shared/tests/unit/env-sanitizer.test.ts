/**
 * Unit tests for env-sanitizer.ts
 */
import { describe, it, expect } from 'vitest';
import {
  sanitizeEnvForLogging,
  sanitizePayloadForLogging,
  sanitizeStderr,
  sanitizeStderrTail,
  describeDapEventBodyForLog
} from '../../src/utils/env-sanitizer.js';

describe('sanitizeEnvForLogging', () => {
  it('redacts keys matching sensitive patterns', () => {
    const env = {
      API_KEY: 'secret-value',
      SECRET_TOKEN: 'my-token',
      PASSWORD: 'hunter2',
      CREDENTIAL_FILE: '/path/to/creds',
      PRIVATE_KEY: 'base64data',
      AUTH_HEADER: 'Bearer xyz',
      SESSION_ID: 'abc123',
      ACCESS_KEY: 'AKIA...',
      SIGNING_KEY: 'hmac-key'
    };
    const result = sanitizeEnvForLogging(env);
    for (const key of Object.keys(env)) {
      expect(result[key]).toBe('[REDACTED]');
    }
  });

  it('passes through non-sensitive keys', () => {
    const env = {
      HOME: '/home/user',
      PATH: '/usr/bin',
      NODE_ENV: 'production',
      DEBUG: 'true'
    };
    const result = sanitizeEnvForLogging(env);
    expect(result).toEqual(env);
  });

  it('handles mixed sensitive and non-sensitive keys', () => {
    const env = {
      HOME: '/home/user',
      API_KEY: 'secret',
      NODE_ENV: 'test'
    };
    const result = sanitizeEnvForLogging(env);
    expect(result.HOME).toBe('/home/user');
    expect(result.API_KEY).toBe('[REDACTED]');
    expect(result.NODE_ENV).toBe('test');
  });

  it('handles empty env object', () => {
    expect(sanitizeEnvForLogging({})).toEqual({});
  });

  it('is case-insensitive for pattern matching', () => {
    const env = { api_key: 'val', Api_Key: 'val', apiKey: 'val' };
    const result = sanitizeEnvForLogging(env);
    expect(result.api_key).toBe('[REDACTED]');
    expect(result.Api_Key).toBe('[REDACTED]');
    expect(result.apiKey).toBe('[REDACTED]');
  });

  it('redacts token-delimited sensitive keys like GITHUB_PAT (issue #146)', () => {
    const env = {
      GITHUB_PAT: 'github_pat_abc123',
      MY_PWD: 'x',
      SSH_KEY: 'y',
      AWS_ACCESS_KEY_ID: 'z',
      githubPat: 'camel'
    };
    const result = sanitizeEnvForLogging(env);
    expect(result.GITHUB_PAT).toBe('[REDACTED]');
    expect(result.MY_PWD).toBe('[REDACTED]');
    expect(result.SSH_KEY).toBe('[REDACTED]');
    expect(result.AWS_ACCESS_KEY_ID).toBe('[REDACTED]');
    expect(result.githubPat).toBe('[REDACTED]');
  });

  it('does not over-redact keys where a token is a mere substring', () => {
    const env = { PATH: '/usr/bin', PATTERN: '*.ts', KEYBOARD: 'us', MONKEY: 'banana' };
    const result = sanitizeEnvForLogging(env);
    expect(result).toEqual(env);
  });

  // Issue #1129: the session-id rule was the substring /session[_-]?id/i, and
  // SESSION_IDLE contains SESSION_ID — so the server's own idle-policy settings
  // were shown as redacted secrets and the operator could not read back which
  // window was in force. The rule still masks whatever follows `session…id`,
  // with one exception it now knows: the word is "idle". It fails closed — a
  // name it cannot read stays masked.
  describe('the session-id rule knows the word "idle" (issue #1129)', () => {
    it.each([
      'MCP_DEBUG_SESSION_IDLE_MS',
      'MCP_DEBUG_SESSION_IDLE_SWEEP_MS',
      'SESSION_IDLE',
      'SESSION_IDLE_TIMEOUT',
      'session-idle-ms',
      'sessionIdle',
      'sessionIdleMs',
      'SessionIdleTimeout',
      'SESSION_IDLING',
      'sessionidle'
    ])('shows %s: "idle" is not an id', (key) => {
      expect(sanitizeEnvForLogging({ [key]: '300000' })).toEqual({ [key]: '300000' });
    });

    it.each([
      // The id itself, in every spelling.
      'SESSION_ID',
      'sessionId',
      'SessionID',
      'session-id',
      'session_id',
      'session.id',
      'X_SESSION_ID_Y',
      'SESSION_IDS',
      'sessionIds',
      'sessionIDs',
      'SESSION_IDs',
      'SESSION_IDENTIFIER',
      'sessionIdentifiers',
      'SESSION_IDENTIFIERs',
      'sessionId2',
      'SESSION_ID1',
      'JSESSIONID',
      'SESSIONID',
      'my.sessionid.cookie',
      // The id with something after it, split or glued on.
      'sessionIdValue',
      'sessionIdHeader',
      'sessionIDValue',
      'SessionIDHeader',
      'SESSION_IDValue',
      'SESSION_IDVALUE',
      'SESSIONIDVALUE',
      'SESSION_IDSTR',
      'SESSION_IDHASH',
      'SESSION_IDCOOKIE',
      'SESSION_IDv2',
      'session_idstr',
      'sessionIdcookie',
      'sessionIdsList',
      // Words that are not an id and not "idle": masked as before, on purpose.
      'SESSION_IDX',
      'sessionIdp',
      'SESSION_IDENTITY',
      'SESSION_IDEMPOTENT',
      'SESSION_IDLETIMEOUT',
      // "idle" earlier in the name does not excuse a session id later in it.
      'SESSION_IDLE_SESSION_ID',
      'sessionIdleSessionId'
    ])('still masks %s', (key) => {
      expect(sanitizeEnvForLogging({ [key]: 'abc123' })).toEqual({ [key]: '[REDACTED]' });
    });
  });
});

describe('sanitizePayloadForLogging', () => {
  it('summarizes memory data only in the immediate arguments or body of a memory command', () => {
    const data = Buffer.from('PASSWORD=hunter2').toString('base64');
    const body = { address: '0x10', data, nested: { data } };
    const other = { type: 'response', command: 'custom', body };
    expect(sanitizePayloadForLogging([other, { ...other, command: 'writeMemory' },
      { type: 'request', command: 'readMemory', arguments: { data: '' } }])).toEqual([
      other, { ...other, command: 'writeMemory', body: { ...body, data: '<16 bytes>' } },
      { type: 'request', command: 'readMemory', arguments: { data: '<0 bytes>' } }
    ]);
    expect(body.data).toBe(data);
  });

  it('returns null/undefined/primitives as-is', () => {
    expect(sanitizePayloadForLogging(null)).toBe(null);
    expect(sanitizePayloadForLogging(undefined)).toBe(undefined);
    expect(sanitizePayloadForLogging(42)).toBe(42);
    expect(sanitizePayloadForLogging('hello')).toBe('hello');
  });

  it('returns object without adapterCommand unchanged', () => {
    const payload = { sessionId: 'abc', language: 'python' };
    const result = sanitizePayloadForLogging(payload) as Record<string, unknown>;
    expect(result.sessionId).toBe('abc');
    expect(result.language).toBe('python');
  });

  it('replaces adapterCommand.env with a count summary — no values logged (issue #146)', () => {
    const payload = {
      sessionId: 'abc',
      adapterCommand: {
        command: 'python',
        args: ['-m', 'debugpy'],
        env: { HOME: '/home/user', API_KEY: 'secret-value', GITHUB_PAT: 'github_pat_XYZ' }
      }
    };
    const result = sanitizePayloadForLogging(payload) as any;
    expect(result.adapterCommand.env).toBe('<3 env vars redacted>');
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('/home/user');
    expect(serialized).not.toContain('secret-value');
    expect(serialized).not.toContain('github_pat_XYZ');
  });

  it('handles adapterCommand without env', () => {
    const payload = {
      adapterCommand: { command: 'python', args: [] }
    };
    const result = sanitizePayloadForLogging(payload) as any;
    expect(result.adapterCommand.command).toBe('python');
  });

  it('handles adapterCommand that is not an object', () => {
    const payload = { adapterCommand: 'not-an-object' };
    const result = sanitizePayloadForLogging(payload) as any;
    expect(result.adapterCommand).toBe('not-an-object');
  });

  it('does not mutate the original payload', () => {
    const payload = {
      adapterCommand: {
        command: 'python',
        env: { API_KEY: 'secret' }
      }
    };
    sanitizePayloadForLogging(payload);
    expect((payload.adapterCommand.env as any).API_KEY).toBe('secret');
  });

  it('redacts env objects anywhere in the payload, including launchConfig.env', () => {
    const payload = {
      cmd: 'init',
      launchConfig: {
        type: 'pwa-node',
        env: { HOME: '/home/user', GITHUB_PAT: 'github_pat_XYZ' },
        nested: { deeper: { env: { TOKEN: 'tok' } } }
      }
    };
    const result = sanitizePayloadForLogging(payload) as any;
    expect(result.launchConfig.env).toBe('<2 env vars redacted>');
    expect(result.launchConfig.nested.deeper.env).toBe('<1 env vars redacted>');
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('github_pat_XYZ');
    expect(serialized).not.toContain('/home/user');
    expect(serialized).not.toContain('tok');
  });

  it('redacts env objects inside arrays', () => {
    const payload = { configurations: [{ env: { A: '1' } }, { name: 'ok' }] };
    const result = sanitizePayloadForLogging(payload) as any;
    expect(result.configurations[0].env).toBe('<1 env vars redacted>');
    expect(result.configurations[1].name).toBe('ok');
  });

  it('leaves non-object env values alone', () => {
    const payload = { env: 'production', config: { env: 42 } };
    const result = sanitizePayloadForLogging(payload) as any;
    expect(result.env).toBe('production');
    expect(result.config.env).toBe(42);
  });

  it('survives circular payloads without throwing', () => {
    const payload: any = { launchConfig: { env: { X: '1' } } };
    payload.self = payload;
    const result = sanitizePayloadForLogging(payload) as any;
    expect(result.launchConfig.env).toBe('<1 env vars redacted>');
  });

  it('redacts string token/mirrorToken values at any depth (issue #217)', () => {
    const payload = {
      type: 'dapResponse',
      body: { host: '127.0.0.1', port: 43117, token: 'super-secret-mirror-token' },
      request: { arguments: { mirrorToken: 'client-presented-token' } }
    };
    const result = sanitizePayloadForLogging(payload) as any;
    expect(result.body.token).toBe('[REDACTED]');
    expect(result.request.arguments.mirrorToken).toBe('[REDACTED]');
    // Non-secret siblings survive.
    expect(result.body.host).toBe('127.0.0.1');
    expect(result.body.port).toBe(43117);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('super-secret-mirror-token');
    expect(serialized).not.toContain('client-presented-token');
  });

  it('leaves non-string token values alone', () => {
    const payload = { token: 42, nested: { token: { kind: 'parser-token' } } };
    const result = sanitizePayloadForLogging(payload) as any;
    expect(result.token).toBe(42);
    expect(result.nested.token).toEqual({ kind: 'parser-token' });
  });

  it('masks secret-shaped string values at any depth (issue #237 — DAP variable bodies in proxy logs)', () => {
    const payload = {
      type: 'dapResponse',
      body: {
        variables: [
          { name: 'gh_token', value: "'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123'" },
          { name: 'count', value: '42' }
        ]
      }
    };
    const result = sanitizePayloadForLogging(payload) as any;
    expect(result.body.variables[0].value).toBe("'<redacted:github-pat>'");
    expect(result.body.variables[1].value).toBe('42');
    expect(JSON.stringify(result)).not.toContain('ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123');
  });
});

describe('sanitizeStderr', () => {
  it('redacts lines containing sensitive assignments', () => {
    const lines = [
      'ANTHROPIC_API_KEY=sk-ant-abc123',
      'Starting debugger...',
      '"OPENAI_API_KEY": "sk-..."',
      'password="hunter2"',
      'auth_token: xyz'
    ];
    const result = sanitizeStderr(lines);
    expect(result[0]).toBe('[REDACTED — line contained sensitive data]');
    expect(result[1]).toBe('Starting debugger...');
    expect(result[2]).toBe('[REDACTED — line contained sensitive data]');
    expect(result[3]).toBe('[REDACTED — line contained sensitive data]');
    expect(result[4]).toBe('[REDACTED — line contained sensitive data]');
  });

  it('passes through clean lines', () => {
    const lines = ['Loading module...', 'Server started on port 3000', ''];
    expect(sanitizeStderr(lines)).toEqual(lines);
  });

  it('redacts lines with extended key patterns like GITHUB_PAT= without touching PATH=', () => {
    const result = sanitizeStderr(['GITHUB_PAT=github_pat_abc', 'PATH=/usr/bin']);
    expect(result[0]).toBe('[REDACTED — line contained sensitive data]');
    expect(result[1]).toBe('PATH=/usr/bin');
  });

  it('redacts lines containing bare secret-shaped values (issue #146)', () => {
    const lines = [
      "env dump: { FOO: 'ghp_0123456789abcdefghij0123456789' }",
      'github_pat_11ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
      'aws AKIAIOSFODNN7EXAMPLE',
      'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.sig',
      '-----BEGIN RSA PRIVATE KEY-----',
      'plain informational line'
    ];
    const result = sanitizeStderr(lines);
    expect(result[0]).toBe('[REDACTED — line contained sensitive data]');
    expect(result[1]).toBe('[REDACTED — line contained sensitive data]');
    expect(result[2]).toBe('[REDACTED — line contained sensitive data]');
    expect(result[3]).toBe('[REDACTED — line contained sensitive data]');
    expect(result[4]).toBe('[REDACTED — line contained sensitive data]');
    expect(result[5]).toBe('plain informational line');
  });

  it('handles empty array', () => {
    expect(sanitizeStderr([])).toEqual([]);
  });

  it('redacts lines containing #237 corpus shapes (value regex derived from secret-redaction)', () => {
    // Tokens are concatenated so GitHub push protection doesn't flag the
    // fixtures as live keys.
    const lines = [
      'google key AIza' + 'SyA1234567890abcdefghijklmnopqrstuv',
      'gitlab token glpat-' + 'ABCDEFGHIJKLMNOPQRST',
      'hf_' + 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefgh loaded',
      'published with npm_' + 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
      'stripe sk_live_' + '4eC39HqLyjWDarjtT1zdp7dc',
      'db at postgres://admin:s3cretpw@db.example.com:5432/app'
    ];
    const result = sanitizeStderr(lines);
    for (const line of result) {
      expect(line).toBe('[REDACTED — line contained sensitive data]');
    }
  });
});

describe('sanitizeStderrTail', () => {
  it('returns short clean text unchanged, without a truncation label', () => {
    const text = 'line one\nline two\nline three';
    expect(sanitizeStderrTail(text)).toBe(text);
  });

  it('keeps only the last 10 lines and appends the "(last N of M lines)" label', () => {
    const text = Array.from({ length: 25 }, (_, i) => `line ${i + 1}`).join('\n');
    const result = sanitizeStderrTail(text);
    expect(result).toContain('line 25');
    expect(result).toContain('line 16');
    expect(result).not.toContain('line 15\n');
    expect(result).toContain('(last 10 of 25 lines)');
  });

  it('truncates oversized output to maxChars with a leading ellipsis', () => {
    const text = Array.from({ length: 5 }, () => 'x'.repeat(600)).join('\n');
    const result = sanitizeStderrTail(text);
    expect(result.startsWith('…')).toBe(true);
    // ellipsis + exactly maxChars; no line-count label since no lines dropped
    expect(result.length).toBe(2001);
  });

  it('redacts secret-bearing lines inside the retained tail', () => {
    const text = 'building...\nGITHUB_PAT=github_pat_ABCDEFGHIJKLMNOPQRSTUV123456\ndone';
    const result = sanitizeStderrTail(text);
    expect(result).toContain('[REDACTED — line contained sensitive data]');
    expect(result).not.toContain('github_pat_ABCDEFGHIJKLMNOPQRSTUV123456');
    expect(result).toContain('building...');
    expect(result).toContain('done');
  });

  it('splits CRLF line endings and drops blank lines', () => {
    const result = sanitizeStderrTail('one\r\n\r\ntwo\r\n');
    expect(result).toBe('one\ntwo');
  });

  it('honours custom maxLines and maxChars', () => {
    const text = ['a', 'b', 'c', 'd'].join('\n');
    expect(sanitizeStderrTail(text, { maxLines: 2 })).toBe('c\nd (last 2 of 4 lines)');
    const long = 'y'.repeat(50);
    const capped = sanitizeStderrTail(long, { maxChars: 10 });
    expect(capped).toBe('…' + 'y'.repeat(10));
  });

  it('returns an empty string for empty or whitespace-only input', () => {
    expect(sanitizeStderrTail('')).toBe('');
    expect(sanitizeStderrTail('  \n \r\n')).toBe('');
  });
});

describe('describeDapEventBodyForLog (issue #852)', () => {
  const token = 'ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0';

  it('keeps only the shape of an output event: category and length, never the text', () => {
    const output = `token=${token}\n`;
    const described = describeDapEventBodyForLog('output', { category: 'stdout', output });
    expect(described).toEqual({ category: 'stdout', outputLength: output.length });
    expect(JSON.stringify(described)).not.toContain('ghp_');
  });

  it('defaults a missing category to console and a missing text to length 0', () => {
    expect(describeDapEventBodyForLog('output', {})).toEqual({ category: 'console', outputLength: 0 });
    expect(describeDapEventBodyForLog('output', undefined)).toEqual({ category: 'console', outputLength: 0 });
  });

  it('sanitizes every other event body like a request payload', () => {
    const described = describeDapEventBodyForLog('process', {
      name: 'app',
      env: { SECRET: 'x' },
      note: `bearer ${token}`
    }) as Record<string, unknown>;
    expect(described.env).toBe('<1 env vars redacted>');
    expect(String(described.note)).not.toContain(token);
    expect(described.name).toBe('app');
  });

  it('passes a stopped body through unchanged in shape', () => {
    expect(describeDapEventBodyForLog('stopped', { reason: 'breakpoint', threadId: 1 }))
      .toEqual({ reason: 'breakpoint', threadId: 1 });
  });
});
