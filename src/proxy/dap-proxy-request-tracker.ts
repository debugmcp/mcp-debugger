/**
 * Request tracking utility for managing DAP request timeouts
 */

import type { IRequestTracker, RequestExpiry, TrackedRequest } from './dap-proxy-interfaces.js';

export const DEFAULT_DAP_REQUEST_TIMEOUT_MS = 30000;

// Both processes run on the same host. Wall clock corrections must not extend a request.
export function requestClockMs(): number {
  return Number(process.hrtime.bigint() / 1000000n);
}

type OnTimeout = (requestId: string, command: string, timeoutMs: number) => void;

export class RequestTracker implements IRequestTracker {
  protected pendingRequests = new Map<string, TrackedRequest & { controller: AbortController }>();
  protected defaultTimeoutMs: number;

  constructor(defaultTimeoutMs: number = DEFAULT_DAP_REQUEST_TIMEOUT_MS) {
    this.defaultTimeoutMs = defaultTimeoutMs;
  }

  /**
   * Track a new request with timeout
   */
  track(requestId: string, command: string, timeoutMs?: number, sentAtMs?: number, onTimeout = this.onTimeout): RequestExpiry {
    this.complete(requestId);
    const timeout = timeoutMs ?? this.defaultTimeoutMs;
    const now = requestClockMs();
    const end = Math.min(now, sentAtMs ?? now) + timeout;
    const expiry = new AbortController();
    const expire = () => {
      this.complete(requestId);
      expiry.abort();
      onTimeout?.(requestId, command, timeout);
    };
    if (now >= end) {
      expire();
    } else {
      const timer = setTimeout(expire, end - now);
      this.pendingRequests.set(requestId, { requestId, command, timer, timestamp: Date.now(), controller: expiry });
    }
    return {
      signal: expiry.signal,
      expired: () => {
        if (!expiry.signal.aborted && requestClockMs() >= end && this.isPending(requestId)) expire();
        return expiry.signal.aborted;
      }
    };
  }

  protected onTimeout?: OnTimeout;

  /**
   * Mark a request as completed and clear its timeout
   */
  complete(requestId: string): void {
    const request = this.pendingRequests.get(requestId);
    if (request) {
      clearTimeout(request.timer);
      this.pendingRequests.delete(requestId);
      // A completed root can leave a child mirror waiting on this signal.
      request.controller.abort();
    }
  }

  /**
   * Clear all pending requests
   */
  clear(): void {
    for (const id of this.pendingRequests.keys()) this.complete(id);
  }

  /**
   * Get all pending requests
   */
  getPending(): Map<string, TrackedRequest> {
    return new Map(this.pendingRequests);
  }

  /**
   * Get count of pending requests
   */
  getPendingCount(): number {
    return this.pendingRequests.size;
  }

  /**
   * Check if a specific request is pending
   */
  isPending(requestId: string): boolean {
    return this.pendingRequests.has(requestId);
  }

  /**
   * Get elapsed time for a request
   */
  getElapsedTime(requestId: string): number | null {
    const request = this.pendingRequests.get(requestId);
    if (!request) {
      return null;
    }
    return Date.now() - request.timestamp;
  }
}

/**
 * Enhanced request tracker with timeout callbacks
 */
export class CallbackRequestTracker extends RequestTracker {
  constructor(
    onTimeout: OnTimeout,
    defaultTimeoutMs: number = DEFAULT_DAP_REQUEST_TIMEOUT_MS
  ) {
    super(defaultTimeoutMs);
    this.onTimeout = onTimeout;
  }
}
