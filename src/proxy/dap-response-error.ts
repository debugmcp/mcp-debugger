/**
 * The human-readable reason a DAP response failed (issue #663).
 *
 * DAP's ErrorResponse carries two texts: `message`, "the raw error in short
 * form", and `body.error`, a structured Message whose `format` (with `{name}`
 * placeholders filled from `variables`) is what the user is meant to see.
 * Adapters are free to set either or both. js-debug sends a ProtocolError with
 * only `body.error` — `{success:false, body:{error:{id, format:"Uncaught
 * ReferenceError: x is not defined"}}}` — so reading `message` alone turned
 * every one of its user-facing evaluate/variables/frame errors into a bare
 * "Request failed". Delve sets both, and its `message` is the short form
 * verbatim: a launch refused for a too-new Go toolchain answers
 * `message:"Failed to launch"` beside `body.error.format:"Failed to launch:
 * Version of Delve is too old for Go version go1.27.1 (…)"`, so the user-facing
 * text wins whenever it is present.
 */
import type { DebugProtocol } from '@vscode/debugprotocol';

export type WorkerFailureKind = 'tracker' | 'socket' | 'write';

/** A local failure, distinct from an adapter's refusal. Preserve the source across IPC. */
export class DapRequestFailure extends Error {
  constructor(
    readonly kind: WorkerFailureKind | 'backstop' | 'shutdown',
    message: string,
    readonly writtenAfter?: number,
    options?: ErrorOptions
  ) {
    super(message, options);
  }

  static workerKind(error: unknown): WorkerFailureKind | undefined {
    if (!(error instanceof DapRequestFailure) || error.kind === 'backstop' || error.kind === 'shutdown') return;
    return error.kind;
  }
}

export function unanswered(error: unknown): error is DapRequestFailure {
  return error instanceof DapRequestFailure && error.kind !== 'write';
}

/**
 * A DAP error response — the adapter's own answer to a request it declined —
 * as MinimalDapClient rejects it. Distinct from a transport failure, a
 * timeout or a shutdown: the worker's
 * tolerance of a refusal under an honoured noDebug (issue #746) keys on
 * this type, so nothing else is ever relabelled an adapter refusal.
 */
export class DapResponseError extends Error {
  /**
   * The adapter's full answer, for callers that ask for it. Non-enumerable:
   * every request the adapter refuses rejects with this type (issue #754), and
   * a structured log or a spread of the error must carry the message alone —
   * the body can echo the request's expression or variables.
   */
  declare readonly response: DebugProtocol.Response;

  constructor(response: DebugProtocol.Response) {
    super(dapResponseErrorMessage(response));
    this.name = 'DapResponseError';
    Object.defineProperty(this, 'response', { value: response, enumerable: false, writable: false, configurable: false });
  }

  /** The request the adapter declined. */
  get command(): string {
    return this.response.command;
  }
}

export const DEFAULT_DAP_FAILURE_MESSAGE = 'Request failed';

/** Fill `{name}` placeholders in a DAP Message format from its variables. */
export function formatDapMessage(message: DebugProtocol.Message): string {
  const variables = message.variables ?? {};
  return message.format.replace(/\{([^{}]+)\}/g, (placeholder, name: string) =>
    Object.prototype.hasOwnProperty.call(variables, name) ? variables[name] : placeholder
  );
}

/**
 * The formatted `body.error` when the adapter set one, else `message`, else
 * undefined. Callers add their own fallback.
 */
export function dapResponseErrorText(response: DebugProtocol.Response): string | undefined {
  const error = (response.body as DebugProtocol.ErrorResponse['body'] | undefined)?.error;
  if (error && typeof error.format === 'string' && error.format !== '') {
    return formatDapMessage(error);
  }
  if (response.message) {
    return response.message;
  }
  return undefined;
}

/** The reason a failed response gives, or the generic fallback. */
export function dapResponseErrorMessage(response: DebugProtocol.Response): string {
  return dapResponseErrorText(response) ?? DEFAULT_DAP_FAILURE_MESSAGE;
}
