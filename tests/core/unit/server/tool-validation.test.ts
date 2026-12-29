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
  it('leaves a non-object dapLaunchArgs untouched', () => {
    const result = normalizeStartDebuggingArgs(undefined, 'all');
    expect(result).toEqual({ dapLaunchArgs: undefined, breakOnExceptions: 'all', warnings: [] });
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
  ] as const)('honors top-level %s as an alias when dapLaunchArgs omits it (#1524)', (key, first, second) => {
    const fromUndefined = normalizeStartDebuggingArgs(undefined, undefined, { [key]: first });
    expect(fromUndefined.dapLaunchArgs).toEqual({ [key]: first });
    expect(fromUndefined.warnings).toHaveLength(1);
    expect(fromUndefined.warnings[0]).toContain(`${key} is a dapLaunchArgs key on start_debugging`);
    expect(fromUndefined.warnings[0]).toContain(`honored as ${String(first)}`);

    const fromObject = normalizeStartDebuggingArgs({ cwd: '/work' } as Record<string, unknown>, undefined, { [key]: second });
    expect(fromObject.dapLaunchArgs).toEqual({ cwd: '/work', [key]: second });
    expect(fromObject.warnings).toHaveLength(1);
    expect(fromObject.warnings[0]).toContain(`honored as ${String(second)}`);
  });

  it.each([
    ['stopOnEntry', false, true],
    ['justMyCode', true, false],
    ['noDebug', false, true]
  ] as const)('lets dapLaunchArgs.%s win when both placements are given (#1524)', (key, nested, topLevel) => {
    const result = normalizeStartDebuggingArgs(
      { [key]: nested } as Record<string, unknown>,
      undefined,
      { [key]: topLevel }
    );

    expect(result.dapLaunchArgs).toEqual({ [key]: nested });
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('dapLaunchArgs value wins');
    expect(result.warnings[0]).toContain(String(nested));
    expect(result.warnings[0]).toContain(String(topLevel));
  });

  it.each(['stopOnEntry', 'justMyCode', 'noDebug'] as const)(
    'rejects a non-boolean top-level %s (#1524)',
    (key) => {
      expect(() => normalizeStartDebuggingArgs(undefined, undefined, { [key]: 'sometimes' }))
        .toThrow(`${key} must be a boolean when provided (got 'sometimes')`);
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
