import { expect, it } from 'vitest';
import { StopOrder } from '../../../src/proxy/stop-order.js';

it('a narrower later reply preserves all-thread coverage without extending it to siblings', () => {
  const order = new StopOrder();
  order.resume(4, 1, true);
  order.resume(7, 1, false);
  expect(order.resumed(4, 2)).toBe(true);
  expect(order.resumed(5, 2)).toBe(false);
  expect(order.resumed(7, 1)).toBe(true);
});

it('an older all-thread reply cannot lower the all-thread boundary', () => {
  const order = new StopOrder();
  order.resume(7, 1, true);
  order.resume(4, 2, true);
  expect(order.resumed(7, 3)).toBe(true);
  expect(order.resumed(8, 3)).toBe(false);
});

it('a single-thread reply covers an unidentified stop but excludes a known sibling', () => {
  const order = new StopOrder();
  order.resume(7, 1, false);
  expect(order.resumed(7)).toBe(true);
  expect(order.resumed(7, 2)).toBe(false);
  expect(order.resumed(8)).toBe(false);
});

it('an older single-thread reply cannot lower either the thread or unidentified boundary', () => {
  const order = new StopOrder();
  order.resume(7, 1, false);
  order.resume(4, 1, false);
  expect(order.resumed(7, 1)).toBe(true);
  expect(order.resumed(7)).toBe(true);
});

it('a request without a thread or all-thread evidence cannot hide a pause', () => {
  const order = new StopOrder();
  order.resume(7, undefined, false);
  expect(order.resumed(7, 1)).toBe(false);
});
