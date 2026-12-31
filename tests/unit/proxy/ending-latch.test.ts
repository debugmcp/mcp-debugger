import { expect, it } from 'vitest';
import { EndingLatch } from '../../../src/proxy/ending-latch.js';

it('keeps only the first matching reply for the current disconnect', () => {
  const latch = new EndingLatch();
  latch.submitted({ type: 'request', command: 'disconnect', seq: 2 });
  latch.response({ type: 'response', command: 'threads', seq: 10, request_seq: 1, success: true });
  expect(latch.disconnectResponse).toBeUndefined();

  const reply = { type: 'response', command: 'disconnect', seq: 11, request_seq: 2, success: false } as const;
  latch.response(reply);
  latch.response({ ...reply, seq: 12, success: true });
  expect(latch.disconnectResponse).toEqual(reply);

  latch.submitted({ type: 'request', command: 'disconnect', seq: 3 });
  expect(latch.disconnectResponse).toBeUndefined();
});

it('does not attribute a later termination or close to an answered disconnect', () => {
  const latch = new EndingLatch();
  latch.submitted({ type: 'request', command: 'disconnect', seq: 1 });
  latch.response({ type: 'response', command: 'disconnect', seq: 2, request_seq: 1, success: true });
  latch.event('terminated', {});
  latch.closing('adapter');
  expect(latch.disconnect?.terminated).toBeUndefined();
  expect(latch.disconnect?.closedBy).toBeUndefined();
});

it('only the matching response answers launch', () => {
  const latch = new EndingLatch();
  latch.submitted({ type: 'request', command: 'launch', seq: 1 });
  for (const command of ['setBreakpoints', 'configurationDone']) {
    latch.response({ type: 'response', command, seq: 10, request_seq: 2, success: true });
  }
  latch.event('terminated', {});
  latch.response({ type: 'response', command: 'launch', seq: 11, request_seq: 1, success: true });
  expect(latch.wire().ending).toEqual({ first: { kind: 'terminated' }, start: 'pending' });
});

it.each([NaN, Infinity, -Infinity])('drops nonfinite code %s', exitCode => {
  const latch = new EndingLatch();
  latch.event('exited', { exitCode });
  expect(latch.wire('exited', { exitCode }).ending?.exit?.code).toBeUndefined();
});

it('breakpoint writes after configuration are not handshake requests', () => {
  const latch = new EndingLatch();
  const commands: string[] = [];
  latch.onHandshake = (_, command) => commands.push(command);
  latch.submitted({ type: 'request', command: 'configurationDone', seq: 1 });
  latch.response({ type: 'response', command: 'configurationDone', request_seq: 1, success: true, seq: 2 });
  latch.submitted({ type: 'request', command: 'setBreakpoints', seq: 3 });
  expect(commands).toEqual(['configurationDone', 'configurationDone']);
});
