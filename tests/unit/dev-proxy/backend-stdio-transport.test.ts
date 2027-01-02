/**
 * The dev proxy's stdio transport to its backend (issue #1025, step 2).
 *
 * It is a subclass of the SDK's transport so that `auto` negotiation probes on
 * the backend's own pipe instead of on a second backend process. That has a
 * cost the SDK does not cover: under `auto` negotiation the SDK does not watch
 * the signal given to connect() while its probe is unanswered (measured, client
 * 2.4.0: `legacy` rejects the connect and closes the transport on an abort,
 * `auto` leaves the connect pending and the child running, sibling path and
 * in place alike). So a start that is still negotiating when the proxy shuts
 * down hangs, and the backend it spawned outlives the proxy — CI caught it on
 * Linux in the rebuild suite's shutdown cases. The transport therefore closes
 * itself on the proxy's shutdown signal, as the SDK does by itself in
 * `legacy` mode.
 */
import type { ChildProcess } from 'node:child_process';
import { getEventListeners } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { captureProcesses } from '../../test-utils/helpers/process-table.js';
import { withDeadline } from '../../test-utils/helpers/with-deadline.js';
import { BackendStdioTransport } from '../../../tools/dev-proxy/backend-stdio-transport.mjs';

// A backend that never answers: what a shutdown finds while a start is still negotiating.
const SILENT = { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] };

const TEST_TIMEOUT_MS = 20_000;
const CLOSE_MS = 5_000; // SDK close can spend 2 s each on EOF and SIGTERM.

describe('dev-proxy backend stdio transport', () => {
  interface Start {
    transport: BackendStdioTransport;
    child: ChildProcess;
    connecting: Promise<'connected' | 'rejected'>;
    deadline: number;
    backend?: Awaited<ReturnType<typeof captureProcesses>>;
  }
  let active: Start | undefined;

  afterEach(async () => {
    if (!active) return;
    const { transport, child, backend, deadline } = active;
    active = undefined;
    const remaining = (cap: number) => Math.max(1, Math.min(cap, deadline - Date.now()));
    try {
      await withDeadline('afterEach transport.close', remaining(CLOSE_MS), () => transport.close());
    } finally {
      try {
        if (backend) {
          await withDeadline('afterEach backend.endSurvivors', remaining(4_000), () => backend.endSurvivors('node'));
        }
      } finally {
        // Capture may never have completed. Signal only the original child, never a recycled PID.
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
    }
  });

  function negotiating(signal: AbortSignal): Start {
    const deadline = Date.now() + TEST_TIMEOUT_MS - 1_000;
    const transport = new BackendStdioTransport(SILENT, { signal });
    const client = new Client({ name: 'backend-transport-test', version: '0.0.0' }, { versionNegotiation: { mode: 'auto' } });
    const connecting = client.connect(transport, { signal }).then(() => 'connected' as const, () => 'rejected' as const);
    // SDK close clears transport.pid before waiting. Retain the handle before the first await.
    const child = transport['_process'] as ChildProcess;
    active = { transport, child, connecting, deadline };
    return active;
  }

  it('is a subclass of the SDK transport: that is what makes the negotiation probe in place', () => {
    const transport = new BackendStdioTransport(SILENT);

    expect(transport).toBeInstanceOf(StdioClientTransport);
    expect(Object.getPrototypeOf(transport)).not.toBe(StdioClientTransport.prototype);
  });

  it('ends a start that is still negotiating when the proxy shuts down: the connect settles and the backend is gone', async () => {
    const shutdown = new AbortController();
    const start = negotiating(shutdown.signal);
    const backend = await withDeadline('captureProcesses', 4_000, queryTimeoutMs =>
      captureProcesses([start.child.pid!], { queryTimeoutMs }));
    start.backend = backend;

    shutdown.abort();

    // Without the transport's own close the SDK leaves this pending past the abort.
    expect(await withDeadline('client.connect after abort', 4_000, () => start.connecting)).toBe('rejected');
    // Windows adds a process query budget to the exit window. Cap the whole operation.
    expect(await withDeadline('backend.waitForExit', 9_000, () => backend.waitForExit(undefined, 8_000))).toEqual([]);
  }, TEST_TIMEOUT_MS);

  it('lets go of the shutdown signal once it is closed, so restarts do not pile listeners onto it', async () => {
    const shutdown = new AbortController();
    const { transport } = negotiating(shutdown.signal);
    expect(getEventListeners(shutdown.signal, 'abort').length).toBeGreaterThan(0);
    const before = getEventListeners(shutdown.signal, 'abort').length;

    await withDeadline('transport.close', CLOSE_MS, () => transport.close());

    expect(getEventListeners(shutdown.signal, 'abort').length).toBe(before - 1);
  }, TEST_TIMEOUT_MS);

  it('lets go of the signal when its owner says the backend has gone by itself', () => {
    const shutdown = new AbortController();
    const transport = new BackendStdioTransport(SILENT, { signal: shutdown.signal });
    expect(getEventListeners(shutdown.signal, 'abort')).toHaveLength(1);

    transport.detachFromSignal();
    transport.detachFromSignal();

    expect(getEventListeners(shutdown.signal, 'abort')).toHaveLength(0);
  });
});
