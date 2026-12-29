import { afterEach, describe, expect, it, vi } from 'vitest';
import { BreakpointTable } from '../../../src/shim/breakpoint-table.js';
import { Router } from '../../../src/shim/router.js';
import { bringUp, startShim, waitFor, type Harness } from './harness.js';

describe('COBOL shim output lifetime', () => {
  let h: Harness;

  afterEach(async () => {
    vi.restoreAllMocks();
    await h?.cleanup();
  });

  it('delivers later events when presenting a stop throws', async () => {
    h = await startShim();
    await bringUp(h);
    vi.spyOn(BreakpointTable.prototype, 'translateHitIds').mockImplementationOnce(() => {
      throw new Error('translation failed');
    });
    h.engine.emit('stopped', { reason: 'breakpoint', hitBreakpointIds: [42], threadId: 1 });
    h.engine.emit('thread', { reason: 'started', threadId: 2 });
    await h.client.nextEvent('thread', 1000);
    expect(h.client.events('stopped')).toHaveLength(1);
    expect(h.logs.join(' ')).toContain('translation failed');
  });

  it('resumes a logpoint even when interpolation throws', async () => {
    h = await startShim();
    await bringUp(h);
    h.engine.on('setBreakpoints', () => ({ breakpoints: [{ id: 7, verified: true, line: 32 }] }));
    await h.client.request('setBreakpoints', {
      source: { path: '/work/hello.cob' }, breakpoints: [{ line: 32, logMessage: 'hello' }]
    });
    const proto = Router.prototype as unknown as { interpolateLogMessage(): Promise<string> };
    vi.spyOn(proto, 'interpolateLogMessage').mockRejectedValueOnce(new Error('interpolation failed'));
    h.engine.emit('stopped', { reason: 'breakpoint', hitBreakpointIds: [7], threadId: 1 });
    h.engine.emit('thread', { reason: 'started', threadId: 2 });
    await h.client.nextEvent('thread', 1000);
    expect(h.logs.join(' ')).toContain('interpolation failed');
    expect(h.engine.received('continue')).toHaveLength(1);
    expect(h.client.events('stopped')).toHaveLength(0);
  });

  it.each(['waiting', 'planning'])('delivers later events on cancellation while %s', async phase => {
    h = await startShim();
    await bringUp(h);
    if (phase === 'planning') {
      h.engine.hold();
      const stack = h.engine.waitForRequest('stackTrace');
      h.client.fire('next', { threadId: 1 });
      await stack;
    } else {
      await h.client.request('next', { threadId: 1 });
    }

    // Cancel synchronously after delivery, before the waiting loop's microtask can run.
    const proto = Router.prototype as unknown as { deliverStepSignal(signal: unknown): void };
    const deliver = proto.deliverStepSignal;
    let cancelled = false;
    vi.spyOn(proto, 'deliverStepSignal').mockImplementationOnce(function (this: Router, signal) {
      deliver.call(this, signal);
      this.cancelPendingWork();
      cancelled = true;
    });
    h.engine.emit('stopped', { reason: 'step', threadId: 1 });
    await waitFor(() => cancelled);
    h.engine.release();
    h.engine.emit('thread', { reason: 'started', threadId: 2 });
    await h.client.nextEvent('thread', 1000);
    expect(h.client.events('stopped')).toHaveLength(0);
  });

  it.each(['threads', 'stackTrace'])('allows events before an unanswered %s reply', async command => {
    h = await startShim();
    await bringUp(h);
    h.engine.hold();
    const forwarded = h.engine.waitForRequest(command);
    const reply = h.client.request(command, { threadId: 1 });
    await forwarded;
    h.engine.emit('thread', { reason: 'started', threadId: 2 });
    try {
      await h.client.nextEvent('thread', 1000);
    } finally {
      h.engine.release();
      expect((await reply).success).toBe(true);
    }
  });
});
