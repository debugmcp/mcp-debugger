import { afterEach, describe, expect, it, vi } from 'vitest';
import { BreakpointTable } from '../../../src/shim/breakpoint-table.js';
import { EngineClient } from '../../../src/shim/engine-client.js';
import { engineError } from './fake-engine.js';
import { Router } from '../../../src/shim/router.js';
import { bringUp, startShim, waitFor, type Harness } from './harness.js';

describe('COBOL shim output lifetime', () => {
  let h: Harness;

  afterEach(async () => {
    vi.restoreAllMocks();
    await h?.cleanup();
  });

  // Dropping the original reply when the reference check throws loses the variables response.
  it('keeps a malformed variables reply in order when its transform fails', async () => {
    h = await startShim();
    await bringUp(h);
    h.engine.on('variables', () => {
      setImmediate(() => h.engine.emit('thread', { reason: 'started', threadId: 2 }));
      return { variables: [null] };
    });
    const seq = h.client.fire('variables', { variablesReference: 1 });
    const next = await h.client.nextEvent('thread');
    expect(h.client.responses('variables')).toMatchObject([{
      request_seq: seq, success: true, body: { variables: [null] }
    }]);
    expect(h.client.responses('variables')[0].seq).toBeLessThan(next.seq);
  });

  // Silently dropping a failed forward leaves the client without a response for this request.
  it('answers the original request when the engine refuses the forward', async () => {
    h = await startShim();
    await bringUp(h);
    vi.spyOn(EngineClient.prototype, 'forward').mockReturnValueOnce(false);
    const seq = h.client.fire('threads');
    const later = await h.client.request('modules');
    expect(h.client.responses('threads')).toMatchObject([{
      request_seq: seq, success: false, message: 'engine connection closed'
    }]);
    expect(h.client.responses('threads')[0].seq).toBeLessThan(later.seq);
  });

  async function installLogpoint() {
    h.engine.on('setBreakpoints', () => ({ breakpoints: [{ id: 7, verified: true, line: 32 }] }));
    await h.client.request('setBreakpoints', {
      source: { path: '/work/hello.cob' }, breakpoints: [{ line: 32, logMessage: 'trace' }]
    });
  }

  const hitLogpoint = () => h.engine.emit('stopped', { reason: 'breakpoint', threadId: 1, hitBreakpointIds: [7] });

  // Treating a paused logpoint as a normal hit logs it again and loses the pause.
  it('reports a pause on a logpoint during a step without logging again', async () => {
    h = await startShim();
    await bringUp(h);
    await installLogpoint();
    await h.client.request('next', { threadId: 1 });
    await h.client.request('pause', { threadId: 1 });
    hitLogpoint();
    h.engine.emit('thread', { reason: 'started', threadId: 2 });
    await h.client.nextEvent('thread');
    expect(h.client.events('stopped').map(event => event.body)).toEqual([
      { reason: 'pause', threadId: 1, description: 'Paused (on a logpoint line)' }
    ]);
    expect(h.client.events('output')).toHaveLength(0);
  });

  // Leaving the engine reason intact on step failure exposes a logpoint as a breakpoint.
  it('shows a step when judging a logpoint-only stop fails', async () => {
    h = await startShim();
    await bringUp(h);
    await installLogpoint();
    await h.client.request('next', { threadId: 1 });
    vi.spyOn(BreakpointTable.prototype, 'rolesOf').mockImplementationOnce(() => {
      throw new Error('hit inspection failed');
    });
    hitLogpoint();
    expect((await h.client.nextEvent('stopped')).body).toEqual({ reason: 'step', threadId: 1 });
  });

  // Processing a cancelled stop after runtime-error inspection prints a stale log message.
  it('drops both the stop under inspection and new stops during disconnect', async () => {
    h = await startShim({ timing: { disconnectGraceMs: 3000 } });
    await bringUp(h);
    await installLogpoint();
    await h.client.request('setExceptionBreakpoints', { filters: ['cobol_runtime_error'] });
    h.engine.hold();
    const stack = h.engine.waitForRequest('stackTrace');
    hitLogpoint();
    await stack;
    const closing = h.engine.waitForRequest('disconnect');
    const reply = h.client.request('disconnect');
    await closing;
    hitLogpoint();
    h.engine.emit('thread', { reason: 'exited', threadId: 1 });
    h.engine.release();
    const later = await h.client.nextEvent('thread');
    expect((await reply).seq).toBeGreaterThan(later.seq);
    expect(h.client.events('stopped')).toHaveLength(0);
    expect(h.client.events('output')).toHaveLength(0);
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
    expect(h.client.events('stopped')[0].body).not.toHaveProperty('hitBreakpointIds');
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

  it('logs and resumes a queued logpoint after a refused step', async () => {
    h = await startShim();
    await bringUp(h);
    h.engine.on('setBreakpoints', () => ({ breakpoints: [{ id: 7, verified: true, line: 32 }] }));
    await h.client.request('setBreakpoints', {
      source: { path: '/work/hello.cob' }, breakpoints: [{ line: 32, logMessage: 'queued' }]
    });
    h.engine.on('next', () => {
      h.engine.emit('stopped', { reason: 'breakpoint', threadId: 1, hitBreakpointIds: [7] });
      return engineError('refused');
    });
    const reply = await h.client.request('next', { threadId: 1 });
    expect(reply.success).toBe(false);
    // The step reply now precedes the queued hit. Wait for its slot to drain.
    await h.client.request('threads');
    expect(reply.seq).toBeLessThan(h.client.events('output')[0].seq);
    expect(h.client.events('output')[0]?.body).toMatchObject({ output: 'queued\n' });
    expect(h.engine.received('continue')).toHaveLength(1);
    expect(h.client.events('stopped')).toHaveLength(0);
  });

  it('releases queued stops on exit during planning without forwarding a stale step', async () => {
    h = await startShim();
    await bringUp(h);
    h.engine.on('next', () => new Promise(() => {}));
    h.engine.hold();
    const stack = h.engine.waitForRequest('stackTrace');
    const step = h.client.request('next', { threadId: 1 });
    await stack;
    h.engine.emit('stopped', { reason: 'pause', threadId: 1 });
    h.engine.emit('exited', { exitCode: 0 });
    h.engine.release();
    await h.client.nextEvent('exited', 1000);
    expect((await step).success).toBe(false);
    expect(h.engine.received('next')).toHaveLength(0);
    expect(h.client.events('stopped')).toHaveLength(1);
  });

  it('suppresses a pending shim reply after disconnect', async () => {
    h = await startShim({ timing: { disconnectGraceMs: 3000 } });
    await bringUp(h);
    h.engine.hold();
    const pending = h.engine.waitForRequest('setFunctionBreakpoints');
    h.client.fire('setFunctionBreakpoints', { breakpoints: [{ name: 'native_symbol' }] });
    await pending;
    const closing = h.engine.waitForRequest('disconnect');
    const reply = h.client.request('disconnect');
    await closing;
    h.engine.release();
    expect((await reply).success).toBe(true);
    expect(h.client.received).not.toContainEqual(expect.objectContaining({ command: 'setFunctionBreakpoints' }));
  });

  it.each(['waiting', 'planning'])('delivers later events on cancellation while %s', async phase => {
    h = await startShim();
    await bringUp(h);
    h.engine.on('setBreakpoints', () => ({ breakpoints: [{ id: 7, verified: true, line: 32 }] }));
    await h.client.request('setBreakpoints', {
      source: { path: '/work/hello.cob' }, breakpoints: [{ line: 32, logMessage: 'cancelled' }]
    });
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
    h.engine.emit('stopped', { reason: 'breakpoint', threadId: 1, hitBreakpointIds: [7] });
    await waitFor(() => cancelled);
    h.engine.release();
    h.engine.emit('thread', { reason: 'started', threadId: 2 });
    await h.client.nextEvent('thread', 1000);
    expect(h.client.events('stopped')).toHaveLength(0);
    expect(h.client.events('output')).toHaveLength(0);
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
