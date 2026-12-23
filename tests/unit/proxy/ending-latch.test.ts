import { expect, it } from 'vitest';
import { EndingLatch } from '../../../src/proxy/ending-latch.js';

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
