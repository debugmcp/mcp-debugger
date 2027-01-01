/** The session-error catch helpers classify only typed lifecycle failures. */
import { describe, it, expect } from 'vitest';
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import {
  failureResult,
  isTypedSessionError,
  jsonResult,
  prettyJsonResult,
  rethrowAsMcpError,
  sessionErrorResultOrThrow,
  sessionErrorToResult,
  withToolWarning,
  type ToolResult
} from '../../../../src/server/tool-result.js';
import {
  SessionNotFoundError,
  SessionTerminatedError,
  ProxyNotRunningError
} from '../../../../src/errors/debug-errors.js';

function payload(result: ToolResult): Record<string, unknown> {
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

describe('withToolWarning', () => {
  it('leaves empty content alone', () => {
    const result = { content: [] };
    expect(withToolWarning(result, 'New.')).toBe(result);
  });

  it('leaves a non-text first item alone', () => {
    const result = { content: [{ type: 'image' as const, data: 'AA==', mimeType: 'image/png' }] };
    expect(withToolWarning(result, 'New.')).toBe(result);
  });

  it.each(['plain text', '[]', 'null', '42', '"string"'])('passes through %s', text => {
    const result = { content: [{ type: 'text' as const, text }] };
    expect(withToolWarning(result, 'New.')).toBe(result);
  });

  it.each([false, null, { detail: 'keep' }, ['keep']].map(warning => ({ warning })))('keeps a non-string warning %j', ({ warning }) => {
    const result = jsonResult({ warning });
    expect(withToolWarning(result, 'New.')).toBe(result);
  });

  it('preserves metadata, isError and further items', () => {
    const first = { ...failureResult('oops').content[0], _meta: { id: 1 } };
    const tail = { type: 'text' as const, text: 'detail' };
    const result = { content: [first, tail], isError: true, _meta: { id: 2 } };
    expect(withToolWarning(result, 'New.')).toEqual({
      ...result, content: [{ ...first, text: '{"success":false,"error":"oops","warning":"New."}' }, tail]
    });
  });

  it('passes mirrored structured content and text through together', () => {
    const structuredContent = { success: true };
    const result = { ...jsonResult(structuredContent), structuredContent };
    expect(withToolWarning(result, 'New.')).toBe(result);
  });

  it.each(['Prior', 'Prior.', 'Prior!', 'Prior?'])('joins sentences after %s', warning => {
    const result = withToolWarning(jsonResult({ warning }), 'New.');
    const first = warning === 'Prior' ? 'Prior.' : warning;
    expect(result).toEqual(jsonResult({ warning: first + ' New.' }));
  });

  it.each([jsonResult, prettyJsonResult])('keeps %s newline style', format => {
    const result = withToolWarning(format({ ok: true }), 'New.');
    expect(result).toEqual(format({ ok: true, warning: 'New.' }));
  });
});

describe('tool-result envelopes', () => {
  it('jsonResult wraps a payload as one text content entry', () => {
    expect(jsonResult({ a: 1 })).toEqual({ content: [{ type: 'text', text: '{"a":1}' }] });
  });

  it('prettyJsonResult indents with two spaces', () => {
    expect(prettyJsonResult({ a: 1 }).content[0].text).toBe('{\n  "a": 1\n}');
  });

  it('failureResult puts extra fields AFTER success and error', () => {
    const result = failureResult('boom', { state: 'stopped' });
    expect(Object.keys(payload(result))).toEqual(['success', 'error', 'state']);
  });
});

describe('typed session errors', () => {
  it('recognizes the three typed session errors', () => {
    expect(isTypedSessionError(new SessionTerminatedError('s1'))).toBe(true);
    expect(isTypedSessionError(new SessionNotFoundError('s1'))).toBe(true);
    expect(isTypedSessionError(new ProxyNotRunningError('s1', 'pause'))).toBe(true);
  });

  it('converts ProxyNotRunningError to its plain detail (#647)', () => {
    const error = new ProxyNotRunningError('s1', 'pause');
    // The v1 SDK prefixed .message with the JSON-RPC code and the v2 SDK does
    // not; the envelope reports the recorded detail either way.
    expect(error.message).toBe('Cannot pause: no active proxy for session s1');
    expect(payload(sessionErrorToResult(error)!)).toEqual({
      success: false,
      error: 'Cannot pause: no active proxy for session s1'
    });
  });

  it('converts all typed lifecycle errors to their detail', () => {
    for (const error of [new SessionTerminatedError('s1'), new SessionNotFoundError('s1')]) {
      expect(error.message).toBe(error.detail);
      expect(payload(sessionErrorToResult(error)!)).toEqual({
        success: false,
        error: error.detail
      });
      expect(payload(sessionErrorResultOrThrow(error))).toEqual({
        success: false,
        error: error.detail
      });
      expect(error.detail).not.toContain('MCP error');
    }
    expect(new SessionTerminatedError('s1').detail).toBe('Session is terminated: s1');
    expect(new SessionNotFoundError('s1').detail).toBe('Session not found: s1');
  });
  it('does NOT convert a look-alike McpError that is not one of the typed classes', () => {
    const error = new ProtocolError(ProtocolErrorCode.InvalidRequest, 'Session is terminated: s1');
    expect(isTypedSessionError(error)).toBe(false);
    expect(sessionErrorToResult(error)).toBeUndefined();
  });

  it('does not convert a plain Error', () => {
    expect(sessionErrorToResult(new Error('unexpected'))).toBeUndefined();
  });

  it('carries tool-specific fields after the typed error', () => {
    const error = new SessionTerminatedError('s1');
    const result = sessionErrorToResult(error, {
      message: 'The program has terminated, so no frames or variables exist. Use restart_debugging to run it again.'
    })!;
    expect(Object.keys(payload(result))).toEqual(['success', 'error', 'message']);
  });

  it.each([
    'Session is terminated: s1',
    'Session closed',
    'Session not found: s1',
    'Breakpoint not found',
    'Session is not paused',
    'user expression: conn.closed'
  ])('does not classify user-controlled look-alike text: %s', (message) => {
    const error = new ProtocolError(ProtocolErrorCode.InvalidParams, message);
    expect(sessionErrorToResult(error)).toBeUndefined();
  });
});

describe('sessionErrorResultOrThrow', () => {
  it('returns the failure result for a typed session error', () => {
    const error = new SessionTerminatedError('s1');
    expect(payload(sessionErrorResultOrThrow(error)).success).toBe(false);
  });

  it('re-throws the original error untouched otherwise', () => {
    const error = new ProtocolError(ProtocolErrorCode.InvalidParams, 'Breakpoint file not found');
    expect(() => sessionErrorResultOrThrow(error)).toThrow(error);
  });
});

describe('rethrowAsMcpError', () => {
  it('passes an McpError through unchanged', () => {
    const error = new ProtocolError(ProtocolErrorCode.InvalidParams, 'bad params');
    expect(() => rethrowAsMcpError(error, 'Failed to pause execution')).toThrow(error);
  });

  it('wraps a plain Error as InternalError with the prefix', () => {
    let thrown: unknown;
    try {
      rethrowAsMcpError(new Error('unexpected'), 'Failed to list threads');
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ProtocolError);
    expect((thrown as ProtocolError).code).toBe(ProtocolErrorCode.InternalError);
    expect((thrown as ProtocolError).message).toContain('Failed to list threads: unexpected');
  });

  it('stringifies a non-Error throw instead of reporting undefined', () => {
    let thrown: unknown;
    try {
      rethrowAsMcpError('boom', 'Failed to expose session');
    } catch (error) {
      thrown = error;
    }
    expect((thrown as ProtocolError).message).toContain('Failed to expose session: boom');
    expect((thrown as ProtocolError).message).not.toContain('undefined');
  });
});
