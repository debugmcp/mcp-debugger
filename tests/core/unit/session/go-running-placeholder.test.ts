// #1537 follow-up: distinguish a running Delve placeholder from an empty discovery poll.
import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { SessionState } from '@debugmcp/shared';
import { GoAdapterPolicy } from '../../../../packages/shared/src/interfaces/adapter-policy-go.js';
import { createInitialState } from '../../../../src/dap-core/state.js';
import { ProxyManager } from '../../../../src/proxy/proxy-manager.js';
import { ExecutionController } from '../../../../src/session/execution/execution-controller.js';
import { verifyAttachThreads } from '../../../../src/session/attach/attach-verification.js';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const placeholder = [{ id: -1, name: 'Current' }];

function scriptedProxy(threads: typeof placeholder) {
  const manager = new ProxyManager(null, {} as never, {} as never, logger as never);
  const proxyProcess = {
    sendCommand({ requestId, sessionId, dapCommand }: Record<string, string>) {
      queueMicrotask(() => (manager as any).handleProxyMessage({
        type: 'dapResponse', sessionId, requestId, success: true,
        response: { type: 'response', seq: 1, request_seq: 1, command: dapCommand, success: true, body: { threads } }
      }));
    }
  };
  Object.assign(manager, { sessionId: 'root', isInitialized: true, proxyProcess, dapState: createInitialState('root') });
  return manager;
}

it.fails('running Go launch leaves the proxy unanchored and lists no goroutines', async () => {
  const proxyManager = scriptedProxy(placeholder);
  const session = { language: 'go', state: SessionState.RUNNING, run: { attachMode: false }, proxyManager };
  const controller = new ExecutionController({ getSession: () => session, selectPolicy: () => GoAdapterPolicy } as never, {} as never);
  const threads = await controller.listThreads('root');
  expect({ current: proxyManager.getCurrentThreadId(), threads }).toEqual({ current: null, threads: [] });
});

it.fails.each([placeholder, []].map(threads => ({ threads })))('running attach can verify without exposing a thread, after placeholder normalization, input $threads', async ({ threads }) => {
  const proxyManager = threads.length ? scriptedProxy(threads) : Object.assign(new EventEmitter(), {
    getCurrentThreadId: () => null,
    sendDapRequest: async () => ({ success: true, body: { threads } })
  });
  const result = await verifyAttachThreads({ logger } as never, { proxyManager: proxyManager as never, verifyTimeoutMs: 25, pollIntervalMs: 5 });
  expect({ result, current: proxyManager.getCurrentThreadId() }).toEqual({ result: { ok: true, threads: [] }, current: null });
});

