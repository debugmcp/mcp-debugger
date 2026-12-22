/**
 * The engine-wire funnel's evaluate guard (issue #1487) on #1498's one-stop
 * evaluate path, through the production server, ProxyManager, worker and
 * DAP client against a scripted adapter (the stop-schedule harness).
 *
 * A refused evaluate is never written: the answer is the refusal, it claims
 * no frame, it is not motion (a step afterwards keeps its provenance), and the
 * next evaluate works. An unchecked evaluate (the guard threw and the request
 * was sent as written) says so on every answer shape #1498 and #1493 give.
 */
import { once } from 'node:events';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { MockAdapterPolicy, PythonAdapterPolicy, type AdapterPolicy } from '@debugmcp/shared';
import { stopOrder } from '../../../../src/proxy/stop-order.js';
import { requireScheduleBuild, StopSchedule } from '../../../test-utils/helpers/stop-schedule.js';
import { response, stopped } from '../../../test-utils/helpers/scripted-dap-adapter.js';
import { overridePolicy } from '../session/session-manager-test-utils.js';

vi.mock('../../../../src/utils/logger.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../src/utils/logger.js')>(),
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
}));
beforeAll(() => requireScheduleBuild('scripted'));

let s: StopSchedule;
beforeEach(() => {
  s = new StopSchedule();
});
afterEach(async () => {
  vi.useRealTimers();
  await s.close();
});

const REFUSAL =
  'Refused (not sent to CodeLLDB 1.12.3): evaluate expression "x.4294967296": tuple index \'4294967296\' exceeds ' +
  'u32::MAX (4294967295) and aborts CodeLLDB 1.12.3 when evaluated; use a tuple field index <= 4294967295 ' +
  '(for example x.0). Nothing was sent to the debugger; the session is unchanged.';
const UNCHECKED = /^Not checked \(the check failed: guard bug\); sent as written\.$/;

function guard(decide: (expression: string) => string | undefined, extra: Partial<AdapterPolicy> = {}) {
  const overrides: Partial<AdapterPolicy> = {
    ...extra,
    logpoints: {
      ...MockAdapterPolicy.logpoints,
      withholdExpressionFromWire: (request) =>
        request.command === 'evaluate' ? decide(request.args.expression) : undefined
    } as AdapterPolicy['logpoints']
  };
  s.policy = { ...MockAdapterPolicy, ...overrides };
  overridePolicy(s.manager, overrides);
  vi.spyOn(s.manager as unknown as { selectPolicy(): AdapterPolicy }, 'selectPolicy').mockReturnValue(s.policy);
}

const refuses = (expression: string) => (expression === 'x.4294967296' ? REFUSAL : undefined);
const throws = (expression: string): string | undefined => {
  if (expression === 'unchecked') throw new RangeError('guard bug');
  return undefined;
};
const evaluates = () => s.dap.requests.filter((r) => r.command === 'evaluate');

it.each([undefined, 110])('a refused evaluate (frameId=%s) is the refusal: no frame, no write, still paused, and the next evaluate answers', async (frameId) => {
  await s.open();
  guard(refuses);
  await s.launch();
  const motion = stopOrder(s.proxy).motionFor(1);
  const refused = JSON.parse(await s.call('evaluate_expression', { expression: 'x.4294967296', ...(frameId ? { frameId } : {}) }));
  expect(refused).toEqual({ success: false, error: REFUSAL });
  expect(evaluates()).toHaveLength(0);
  expect(s.manager.getSession(s.id)?.state).toBe('paused');
  // Not motion: the stop order saw no dispatch.
  expect(stopOrder(s.proxy).motionFor(1)).toBe(motion);
  const next = JSON.parse(await s.call('evaluate_expression', { expression: 'who' }));
  expect(next).toMatchObject({ success: true, frame: expect.objectContaining({ name: 'A' }) });
  expect(evaluates()).toHaveLength(1);
});

it('a refused evaluate is not motion: a step afterwards keeps its provenance', async () => {
  await s.open();
  guard(refuses);
  await s.launch();
  await s.call('evaluate_expression', { expression: 'x.4294967296' });
  const sent = s.dap.hold('next');
  const answer = s.call('step_over');
  s.dap.send(response(await sent), stopped('step'));
  expect(JSON.parse(await answer).success).toBe(true);
  expect(s.manager.getSession(s.id)?.lastStepProvenance?.origin).toBeDefined();
});

it('a refused evaluate on an adopted child session is refused by the child\'s connection and never reaches it', async () => {
  await s.open();
  guard(refuses, { childAdoption: PythonAdapterPolicy.childAdoption, getDapClientBehavior: PythonAdapterPolicy.getDapClientBehavior });
  await s.launch();
  const adopted = once(s.manager, 'child-session-adopted');
  s.dap.reportChild();
  const [id] = await adopted;
  await vi.waitFor(() => expect(s.manager.getSession(id)?.state).toBe('paused'));
  const refused = JSON.parse(await s.call('evaluate_expression', { sessionId: id, expression: 'x.4294967296' }));
  expect(refused).toEqual({ success: false, error: REFUSAL });
  expect(s.dap.child!.requests.filter((r) => r.command === 'evaluate')).toHaveLength(0);
  expect(s.manager.getSession(id)?.state).toBe('paused');
});

it('unchecked: the normal answer says so', async () => {
  await s.open();
  guard(throws);
  await s.launch();
  const answer = JSON.parse(await s.call('evaluate_expression', { expression: 'unchecked' }));
  expect(answer).toMatchObject({ success: true, frame: expect.anything() });
  expect(answer.unchecked).toMatch(UNCHECKED);
  expect(evaluates()).toHaveLength(1);
});

it('unchecked: when the stop changed after the send, the answer keeps the value, omits the frame, and still says so', async () => {
  await s.open();
  guard(throws);
  await s.launch();
  const sent = s.dap.hold('evaluate');
  const answer = s.call('evaluate_expression', { expression: 'unchecked' });
  const request = await sent;
  await s.stop('breakpoint', 2);
  s.dap.send(response(request, { result: '1', variablesReference: 0 }));
  const result = JSON.parse(await answer);
  expect(result).toMatchObject({ result: '1', anchorNote: expect.stringMatching(/evaluated.*frame/i) });
  expect(result).not.toHaveProperty('frame');
  expect(result.unchecked).toMatch(UNCHECKED);
});

it('unchecked: an error answer from the engine says so', async () => {
  await s.open();
  guard(throws);
  await s.launch();
  const sent = s.dap.hold('evaluate');
  const answer = s.call('evaluate_expression', { expression: 'unchecked' });
  s.dap.send(response(await sent, {}, 'Syntax error: unchecked'));
  const result = JSON.parse(await answer);
  expect(result).toMatchObject({ success: false, error: expect.stringContaining('Syntax error: unchecked') });
  expect(result.unchecked).toMatch(UNCHECKED);
});

it('unchecked: the adapter lost mid-evaluate answers the loss note and says the expression was unchecked', async () => {
  await s.open();
  guard(throws);
  await s.launch();
  const sent = s.dap.hold('evaluate');
  const answer = s.call('evaluate_expression', { expression: 'unchecked' });
  await sent;
  void s.dap.close();
  const result = JSON.parse(await answer);
  expect(result).toMatchObject({ success: false, error: expect.stringMatching(/adapter connection closed unexpectedly/i) });
  expect(result.unchecked).toMatch(UNCHECKED);
});
