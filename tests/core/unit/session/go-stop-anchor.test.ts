import { expect, it, vi } from 'vitest';
import { SessionState } from '@debugmcp/shared';
import { GoAdapterPolicy } from '../../../../packages/shared/src/interfaces/adapter-policy-go.js';
import { DapProxyWorker } from '../../../../src/proxy/dap-proxy-worker.js';
import { FrameAnchorResolver } from '../../../../src/session/inspection/frame-anchor-resolver.js';
import { describeStopLocation } from '../../../../src/session/inspection/stop-location.js';
import { ATTACH_ANCHOR_BOUNDS, selectStopAnchor } from '../../../../src/session/inspection/stop-anchor.js';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const frame = (id: number, name: string, file: string, line: number) => ({ id, name, source: { path: file }, line, column: 1 });
const park = frame(10, 'runtime.gopark', '/go/src/runtime/proc.go', 475);
const sleep = frame(11, 'time.Sleep', '/go/src/runtime/time.go', 368);
const stacks: Record<number, typeof park[]> = {
  1: [park, sleep, frame(12, 'main.main', '/app/main.go', 48), frame(13, 'runtime.main', '/go/src/runtime/proc.go', 302)],
  2: [park, frame(21, 'runtime.forcegchelper', '/go/src/runtime/proc.go', 365)],
  7: [park, sleep, frame(72, 'main.worker', '/app/main.go', 36), frame(73, 'main.main.gowrap1', '/app/main.go', 45)]
};
it.each(['entry', 'pause'])('lands on program code for %s', async reason => {
  const threads = [1, 2, 7].map(id => ({ id, name: '[Go ' + id + '] ' + (id === 2 ? 'runtime.gopark' : 'time.Sleep') }));
  const worker = new DapProxyWorker({} as never);
  let stop: any;
  Object.assign(worker, {
    dapClient: { sendRequest: async () => ({ success: true, body: { threads } }) },
    forwardStop: (body: unknown) => { stop = body; }
  });
  await (worker as any).forwardOrBackfillStop({ reason, allThreadsStopped: true, ...(reason === 'entry' ? { threadId: 1 } : {}) });
  expect(stop.threadId).toBe(1);
  const anchor = await selectStopAnchor({
    threads: [threads[1], threads[0], threads[2]], stoppedThreadId: reason === 'entry' ? 1 : undefined,
    unwind: async id => stacks[id], bounds: ATTACH_ANCHOR_BOUNDS, policy: GoAdapterPolicy
  });
  expect(anchor.programThreadId).toBe(1);
  const proxyManager = { isRunning: () => true, getCurrentThreadId: () => stop.threadId };
  const session = { language: 'go', state: SessionState.PAUSED, proxyManager, lastStop: stop };
  const ctx = { logger, getSession: () => session, selectPolicy: () => GoAdapterPolicy };
  const reader = { stop, skip: vi.fn(), sendDapRequest: async (_: string, args: { threadId: number }) => ({ body: { stackFrames: stacks[args.threadId] } }) };
  const resolver = new FrameAnchorResolver(ctx as never);
  const landing = await describeStopLocation({ ...ctx, getStackTraceDetailed: resolver.resolve.bind(resolver) } as never,
    'root', 'go', reader as never, undefined, false);
  expect(landing.location).toMatchObject({ file: '/app/main.go', line: 48 });
  expect(landing.note).toMatch(/runtime.gopark.*main.main/);
});

