/**
 * Intake validation shared by the tool handlers.
 */
import { describe, it, expect } from 'vitest';
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { IEnvironment } from '@debugmcp/shared';
import type { ToolArguments } from '../../../../src/server/tool-arguments.js';
import {
  assertPlainObjectArg,
  assertRequiredToolArguments,
  enforceExplicitNames,
  NEVER_VALID_DAP_LAUNCH_KEYS,
  normalizeStartDebuggingArgs,
  requireSessionId,
  validateBreakOnExceptions
} from '../../../../src/server/tool-validation.js';
import type { ToolDefinition } from '../../../../src/server/tool-schemas.js';

function environmentWith(values: Record<string, string>): IEnvironment {
  return {
    get: (key: string) => values[key],
    getAll: () => ({ ...values }),
    getCurrentWorkingDirectory: () => '/workspace'
  };
}

describe('requireSessionId', () => {
  it('accepts a session id', () => {
    const args: ToolArguments = { sessionId: 's1' };
    expect(() => requireSessionId(args)).not.toThrow();
  });

  it.each([{}, { sessionId: '' }])('rejects %j with the unified message', (raw) => {
    const args = raw as ToolArguments;
    expect(() => requireSessionId(args)).toThrow(ProtocolError);
    expect(() => requireSessionId(args)).toThrow('Missing required parameter: sessionId');
  });
});

describe('assertRequiredToolArguments', () => {
  const definition = {
    name: 'start_debugging',
    inputSchema: {
      type: 'object',
      properties: {},
      required: ['sessionId', 'scriptPath']
    }
  } as ToolDefinition;

  it('reports the first missing field in schema order', () => {
    expect(() => assertRequiredToolArguments(definition, {}))
      .toThrow('Missing required parameter: sessionId');
  });

  it.each([undefined, null, ''])('treats %j as missing', (value) => {
    expect(() => assertRequiredToolArguments(definition, { sessionId: value, scriptPath: '/app.py' }))
      .toThrow('Missing required parameter: sessionId');
  });

  it('accepts zero and false as present values', () => {
    const numericDefinition = {
      ...definition,
      inputSchema: { ...definition.inputSchema, required: ['line', 'stopOnEntry'] }
    } as ToolDefinition;
    expect(() => assertRequiredToolArguments(numericDefinition, { line: 0, stopOnEntry: false }))
      .not.toThrow();
  });
});

describe('assertPlainObjectArg', () => {
  it('accepts an omitted argument and a plain object', () => {
    expect(() => assertPlainObjectArg(undefined, 'adapterConfig')).not.toThrow();
    expect(() => assertPlainObjectArg({ pathMappings: [] }, 'adapterConfig')).not.toThrow();
  });

  it.each([null, [], 'nope', 7])('rejects %j', (value) => {
    expect(() => assertPlainObjectArg(value, 'adapterLaunchConfig'))
      .toThrow('adapterLaunchConfig must be an object when provided');
  });
});

describe('validateBreakOnExceptions', () => {
  it('passes the three valid modes through and leaves undefined alone', () => {
    expect(validateBreakOnExceptions(undefined)).toBeUndefined();
    expect(validateBreakOnExceptions('uncaught')).toBe('uncaught');
    expect(validateBreakOnExceptions('all')).toBe('all');
    expect(validateBreakOnExceptions('none')).toBe('none');
  });

  it('rejects anything else and echoes the value', () => {
    expect(() => validateBreakOnExceptions('sometimes'))
      .toThrow("breakOnExceptions must be one of 'uncaught', 'all', 'none' (got 'sometimes')");
  });
});

describe('normalizeStartDebuggingArgs', () => {
  it('leaves an omitted or null dapLaunchArgs untouched when no top-level aliases are given', () => {
    expect(normalizeStartDebuggingArgs(undefined, 'all')).toEqual({
      dapLaunchArgs: undefined,
      breakOnExceptions: 'all',
      warnings: []
    });
    expect(normalizeStartDebuggingArgs(null as never, 'all')).toEqual({
      dapLaunchArgs: undefined,
      breakOnExceptions: 'all',
      warnings: []
    });
  });

  it('treats dapLaunchArgs: null as absent so top-level aliases are still copied (#1524)', () => {
    const result = normalizeStartDebuggingArgs(null as never, undefined, { noDebug: true });
    expect(result.dapLaunchArgs).toEqual({ noDebug: true });
    expect(result.warnings).toEqual([
      'Read top-level noDebug as dapLaunchArgs.noDebug=true. Pass it inside dapLaunchArgs.'
    ]);
  });

  it.each([
    ['array', []],
    ['string', 'nope'],
    ['number', 7]
  ] as const)('rejects a malformed dapLaunchArgs (%s) with InvalidParams even when a valid top-level alias is given (#1524)', (_label, badBag) => {
    const call = () => normalizeStartDebuggingArgs(badBag as never, undefined, { noDebug: true });
    expect(call).toThrow(ProtocolError);
    let thrown: unknown;
    try {
      call();
    } catch (error) {
      thrown = error;
    }
    expect((thrown as ProtocolError).code).toBe(ProtocolErrorCode.InvalidParams);
    expect((thrown as ProtocolError).message).toBe('dapLaunchArgs must be an object when provided');
  });

  it('strips every never-valid nested key with one warning each', () => {
    const nested = Object.fromEntries(NEVER_VALID_DAP_LAUNCH_KEYS.map((key) => [key, 'x']));
    const result = normalizeStartDebuggingArgs(
      { stopOnEntry: true, ...nested } as Record<string, unknown>,
      undefined
    );

    expect(result.dapLaunchArgs).toEqual({ stopOnEntry: true });
    expect(result.warnings).toHaveLength(NEVER_VALID_DAP_LAUNCH_KEYS.length);
    for (const key of NEVER_VALID_DAP_LAUNCH_KEYS) {
      expect(result.warnings.some((w) => w.includes(`'${key}' is a top-level`))).toBe(true);
    }
  });

  it('honors a nested breakOnExceptions as an alias when no top-level value is given', () => {
    const result = normalizeStartDebuggingArgs(
      { breakOnExceptions: 'all' } as Record<string, unknown>,
      undefined
    );

    expect(result.breakOnExceptions).toBe('all');
    expect(result.dapLaunchArgs).toEqual({});
    expect(result.warnings[0]).toContain('honored as');
  });

  it('lets the top-level value win when both are given', () => {
    const result = normalizeStartDebuggingArgs(
      { breakOnExceptions: 'all' } as Record<string, unknown>,
      'uncaught'
    );

    expect(result.breakOnExceptions).toBe('uncaught');
    expect(result.warnings[0]).toContain('the top-level value wins');
  });

  it.each([
    ['stopOnEntry', true, false],
    ['justMyCode', false, true],
    ['noDebug', true, false]
  ] as const)('reads top-level %s into dapLaunchArgs with factual placement wording when omitted (#1524)', (key, first, second) => {
    const fromUndefined = normalizeStartDebuggingArgs(undefined, undefined, { [key]: first });
    expect(fromUndefined.dapLaunchArgs).toEqual({ [key]: first });
    expect(fromUndefined.warnings).toEqual([
      `Read top-level ${key} as dapLaunchArgs.${key}=${String(first)}. Pass it inside dapLaunchArgs.`
    ]);

    const fromObject = normalizeStartDebuggingArgs({ cwd: '/work' } as Record<string, unknown>, undefined, { [key]: second });
    expect(fromObject.dapLaunchArgs).toEqual({ cwd: '/work', [key]: second });
    expect(fromObject.warnings).toEqual([
      `Read top-level ${key} as dapLaunchArgs.${key}=${String(second)}. Pass it inside dapLaunchArgs.`
    ]);
  });

  it.each([
    ['stopOnEntry', false, true],
    ['justMyCode', true, false],
    ['noDebug', false, true]
  ] as const)('keeps dapLaunchArgs.%s and ignores top-level when both placements are given (#1524)', (key, nested, topLevel) => {
    const result = normalizeStartDebuggingArgs(
      { [key]: nested } as Record<string, unknown>,
      undefined,
      { [key]: topLevel }
    );

    expect(result.dapLaunchArgs).toEqual({ [key]: nested });
    expect(result.warnings).toEqual([
      `${key} was passed in both dapLaunchArgs (${String(nested)}) and at the top level (${String(topLevel)}); kept dapLaunchArgs.${key} and ignored the top-level value. Pass it inside dapLaunchArgs.`
    ]);
  });

  it.each([
    ['null', null],
    ['string "false"', 'false']
  ] as const)('keeps an explicit nested non-boolean (%s) over a valid top-level alias and warns (#1524)', (_label, nested) => {
    const result = normalizeStartDebuggingArgs(
      { noDebug: nested } as Record<string, unknown>,
      undefined,
      { noDebug: true }
    );

    expect(result.dapLaunchArgs).toEqual({ noDebug: nested });
    expect(result.warnings).toEqual([
      `noDebug was passed in both dapLaunchArgs (${String(nested)}) and at the top level (true); kept dapLaunchArgs.noDebug and ignored the top-level value. Pass it inside dapLaunchArgs.`
    ]);
  });

  it.each([
    ['stopOnEntry', 'sometimes'],
    ['justMyCode', 'sometimes'],
    ['noDebug', 'sometimes'],
    ['stopOnEntry', null],
    ['justMyCode', null],
    ['noDebug', null],
    ['noDebug', 0]
  ] as const)(
    'rejects a non-boolean top-level %s (%j) with InvalidParams (#1524)',
    (key, badValue) => {
      const call = () => normalizeStartDebuggingArgs(undefined, undefined, { [key]: badValue });
      expect(call).toThrow(ProtocolError);
      let thrown: unknown;
      try {
        call();
      } catch (error) {
        thrown = error;
      }
      expect((thrown as ProtocolError).code).toBe(ProtocolErrorCode.InvalidParams);
      expect((thrown as ProtocolError).message).toBe(`${key} must be a boolean when provided (got '${String(badValue)}')`);
    }
  );
});

describe('enforceExplicitNames', () => {
  it('is a no-op in the default (open) access mode', () => {
    const environment = environmentWith({});
    expect(() => enforceExplicitNames(environment, 'get_variables', undefined)).not.toThrow();
  });

  it('requires a non-empty names filter in explicit mode', () => {
    const environment = environmentWith({ DEBUG_MCP_VARIABLE_ACCESS: 'explicit' });

    expect(() => enforceExplicitNames(environment, 'get_variables', ['user'])).not.toThrow();
    for (const names of [undefined, []]) {
      const call = () => enforceExplicitNames(environment, 'get_variables', names);
      expect(call).toThrow(ProtocolError);
      expect(call).toThrow('get_variables requires "names"');
      // The code rides on the error, not in its message.
      let thrown: unknown;
      try {
        call();
      } catch (error) {
        thrown = error;
      }
      expect((thrown as ProtocolError).code).toBe(ProtocolErrorCode.InvalidParams);
    }
  });
});
