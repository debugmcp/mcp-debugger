/**
 * Message parsing and validation utilities for DAP Proxy
 */

import {
  ParentCommand,
  ProxyInitPayload,
  DapCommandPayload,
  TerminatePayload
} from './dap-proxy-interfaces.js';

export class MessageParser {
  /**
   * Parse and validate a command from the parent process
   * @throws {Error} if the message is invalid
   */
  static parseCommand(message: unknown): ParentCommand {
    // Handle string messages (from IPC)
    if (typeof message === 'string') {
      try {
        const parsed = JSON.parse(message);
        return this.parseCommand(parsed); // Recursive call with parsed object
      } catch (e) {
        throw new Error(`Failed to parse JSON message: ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    // Validate object structure
    if (!message || typeof message !== 'object') {
      throw new Error(`Invalid message type: expected object, got ${typeof message}`);
    }

    const obj = message as Record<string, unknown>;
    
    // Check for required 'cmd' field
    if (!obj.cmd || typeof obj.cmd !== 'string') {
      throw new Error(`Missing or invalid 'cmd' field: ${obj.cmd}`);
    }

    // Route to specific validators based on command type
    // Note: sessionId validation is done per command type since terminate can work without it
    switch (obj.cmd) {
      case 'init':
        return this.validateInitPayload(obj);
      case 'dap':
        return this.validateDapPayload(obj);
      case 'terminate':
        return this.validateTerminatePayload(obj);
      default:
        throw new Error(`Unknown command type: ${obj.cmd}`);
    }
  }

  /**
   * Validate and type-guard an init payload
   * @throws {Error} if validation fails
   */
  static validateInitPayload(payload: unknown): ProxyInitPayload {
    const obj = payload as Record<string, unknown>;

    // Required string fields
    const requiredStrings = [
      'sessionId', 'executablePath', 'adapterHost', 'logDir', 'scriptPath'
    ];
    
    for (const field of requiredStrings) {
      if (!obj[field] || typeof obj[field] !== 'string') {
        throw new Error(`Init payload missing or invalid '${field}': ${obj[field]}`);
      }
    }

    // Coerce adapterPort string → number (Claude Code double-stringify bug, anthropics/claude-code#11359)
    if (typeof obj.adapterPort === 'string') {
      const parsed = Number(obj.adapterPort);
      if (!Number.isNaN(parsed)) obj.adapterPort = parsed;
    }

    // Required number field
    if (typeof obj.adapterPort !== 'number' || obj.adapterPort <= 0 || obj.adapterPort > 65535) {
      throw new Error(`Init payload invalid 'adapterPort': ${obj.adapterPort}`);
    }

    // Optional fields validation
    if (obj.language !== undefined && typeof obj.language !== 'string') {
      throw new Error(`Init payload 'language' must be a string if provided`);
    }

    // The parent's init deadline (issue #963): a positive finite number of ms,
    // coerced from a numeric string like adapterPort.
    if (obj.initializationTimeoutMs !== undefined) {
      const deadline = typeof obj.initializationTimeoutMs === 'string'
        ? Number(obj.initializationTimeoutMs)
        : obj.initializationTimeoutMs;
      if (typeof deadline !== 'number' || !Number.isFinite(deadline) || deadline <= 0) {
        throw new Error(`Init payload invalid 'initializationTimeoutMs': ${obj.initializationTimeoutMs}`);
      }
      obj.initializationTimeoutMs = deadline;
    }

    if (obj.scriptArgs !== undefined && !Array.isArray(obj.scriptArgs)) {
      throw new Error(`Init payload 'scriptArgs' must be an array if provided`);
    }

    // Coerce boolean strings → booleans (Claude Code double-stringify bug, anthropics/claude-code#11359)
    for (const boolKey of ['stopOnEntry', 'justMyCode', 'debuggerOff'] as const) {
      if (obj[boolKey] === 'true') obj[boolKey] = true;
      else if (obj[boolKey] === 'false') obj[boolKey] = false;
    }

    if (obj.stopOnEntry !== undefined && typeof obj.stopOnEntry !== 'boolean') {
      throw new Error(`Init payload 'stopOnEntry' must be a boolean if provided`);
    }

    if (obj.justMyCode !== undefined && typeof obj.justMyCode !== 'boolean') {
      throw new Error(`Init payload 'justMyCode' must be a boolean if provided`);
    }

    if (obj.debuggerOff !== undefined && typeof obj.debuggerOff !== 'boolean') {
      throw new Error(`Init payload 'debuggerOff' must be a boolean if provided`);
    }

    if (
      obj.breakOnExceptions !== undefined &&
      obj.breakOnExceptions !== 'uncaught' &&
      obj.breakOnExceptions !== 'all' &&
      obj.breakOnExceptions !== 'none'
    ) {
      throw new Error(`Init payload 'breakOnExceptions' must be one of 'uncaught', 'all', 'none' if provided`);
    }

    // Validate initialBreakpoints if provided
    if (obj.initialBreakpoints !== undefined) {
      if (!Array.isArray(obj.initialBreakpoints)) {
        throw new Error(`Init payload 'initialBreakpoints' must be an array if provided`);
      }
      
      for (const bp of obj.initialBreakpoints) {
        if (!bp || typeof bp !== 'object') {
          throw new Error(`Invalid breakpoint in initialBreakpoints`);
        }
        const bpObj = bp as Record<string, unknown>;
        // Coerce line string → number (Claude Code double-stringify bug, anthropics/claude-code#11359)
        if (typeof bpObj.line === 'string') {
          const parsed = Number(bpObj.line);
          if (!Number.isNaN(parsed)) bpObj.line = parsed;
        }
        if (typeof bpObj.file !== 'string' || typeof bpObj.line !== 'number') {
          throw new Error(`Breakpoint must have 'file' (string) and 'line' (number)`);
        }
        if (bpObj.condition !== undefined && typeof bpObj.condition !== 'string') {
          throw new Error(`Breakpoint 'condition' must be a string if provided`);
        }
        if (bpObj.logMessage !== undefined && typeof bpObj.logMessage !== 'string') {
          throw new Error(`Breakpoint 'logMessage' must be a string if provided`);
        }
        if (bpObj.suspendPolicy !== undefined && bpObj.suspendPolicy !== 'all' && bpObj.suspendPolicy !== 'thread') {
          throw new Error(`Breakpoint 'suspendPolicy' must be 'all' or 'thread' if provided`);
        }
        if (bpObj.id !== undefined && typeof bpObj.id !== 'string') {
          throw new Error(`Breakpoint 'id' must be a string if provided`);
        }
      }
    }

    // Validate initialFunctionBreakpoints if provided (issue #271 phase 3)
    if (obj.initialFunctionBreakpoints !== undefined) {
      if (!Array.isArray(obj.initialFunctionBreakpoints)) {
        throw new Error(`Init payload 'initialFunctionBreakpoints' must be an array if provided`);
      }
      for (const bp of obj.initialFunctionBreakpoints) {
        if (!bp || typeof bp !== 'object') {
          throw new Error(`Invalid breakpoint in initialFunctionBreakpoints`);
        }
        const bpObj = bp as Record<string, unknown>;
        if (typeof bpObj.name !== 'string' || bpObj.name.length === 0) {
          throw new Error(`Function breakpoint must have 'name' (non-empty string)`);
        }
        if (bpObj.condition !== undefined && typeof bpObj.condition !== 'string') {
          throw new Error(`Function breakpoint 'condition' must be a string if provided`);
        }
      }
    }

    if (
      obj.backendVersion !== undefined &&
      obj.backendVersion !== null &&
      typeof obj.backendVersion !== 'string'
    ) {
      throw new Error(`Init payload 'backendVersion' must be a string or null if provided`);
    }

    // Type assertion via unknown to satisfy TypeScript
    return obj as unknown as ProxyInitPayload;
  }

  /**
   * Validate and type-guard a DAP command payload
   * @throws {Error} if validation fails
   */
  static validateDapPayload(payload: unknown): DapCommandPayload {
    const obj = payload as Record<string, unknown>;

    // Required string fields
    const requiredStrings = ['sessionId', 'requestId', 'dapCommand'];
    
    for (const field of requiredStrings) {
      if (!obj[field] || typeof obj[field] !== 'string') {
        throw new Error(`DAP payload missing or invalid '${field}': ${obj[field]}`);
      }
    }

    // dapArgs is optional but commonly used
    if (obj.dapArgs !== undefined && obj.dapArgs === null) {
      throw new Error(`DAP payload 'dapArgs' should not be null`);
    }

    // Defensive normalization: a per-request timeout override must be a finite
    // positive number of milliseconds; anything else falls back to defaults.
    if (obj.timeoutMs !== undefined &&
        (typeof obj.timeoutMs !== 'number' || !Number.isFinite(obj.timeoutMs) || obj.timeoutMs <= 0)) {
      delete obj.timeoutMs;
    }

    // Type assertion via unknown to satisfy TypeScript
    return obj as unknown as DapCommandPayload;
  }

  /**
   * Validate and type-guard a terminate payload
   * @throws {Error} if validation fails
   */
  static validateTerminatePayload(payload: unknown): TerminatePayload {
    const obj = payload as Record<string, unknown>;

    // sessionId is preferred but not strictly required for emergency shutdown
    if (obj.sessionId !== undefined && typeof obj.sessionId !== 'string') {
      throw new Error(`Terminate payload has invalid 'sessionId' type: ${typeof obj.sessionId}`);
    }

    // Type assertion via unknown to satisfy TypeScript
    return obj as unknown as TerminatePayload;
  }

}
