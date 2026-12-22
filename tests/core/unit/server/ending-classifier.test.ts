import { expect, it } from 'vitest';
import { classifyEnding, EndingEvidence, type Observation, type Context, type Act } from '../../../../src/session/endings/evidence.js';

const x = { kind: 'exited', code: 3, source: 'adapter' } as const;
const t = { kind: 'terminated' } as const;
const socket = { kind: 'connection-closed', expected: false } as const;
const adapter = { kind: 'adapter-exit', code: 0, expected: false } as const;
const worker = { kind: 'worker-exit', code: 0 } as const;
const pending = { start: 'pending' } as const;
const detach = { kind: 'detach', outcome: 'answered' } as const;
const terminate = { kind: 'terminate', outcome: 'answered' } as const;
const ack = { ...t, detachMatched: true };
const ipc = { kind: 'ipc-loss' } as const;
const ended = { phase: 'ended', fate: 'unknown' };
const failed = { phase: 'failed', fate: 'unknown' };
const exited = { phase: 'ended', fate: 'exited', exitCode: 3 };

function* permutations(details: Observation[]): Generator<Observation[]> {
  if (!details.length) yield [];
  for (const [i, fact] of details.entries()) {
    const rest = details.slice();
    rest.splice(i, 1);
    for (const tail of permutations(rest)) yield [fact, ...tail];
  }
}

function fixture(name: string, first: Observation | undefined, expected: object, context: Context = {},
  later: Observation[] = [], acts: Act[] = []) {
  it('E5 ' + name, () => {
    const evidence = new EndingEvidence();
    if (first) evidence.observe(first, context);
    else evidence.context = context;
    for (const detail of later) evidence.observe(detail);
    for (const act of acts) evidence.recordAct(act);
    for (const message of ['a', 'b', 'c']) evidence.observe({ kind: 'motion-refused', message });
    const answer = classifyEnding(evidence);
    expect(answer).toMatchObject(expected);
    if (!('exitCode' in expected)) expect(answer.exitCode).toBeUndefined();
    // Fix first, its context and firstExit before permuting any details.
    for (const details of permutations(evidence.details)) {
      expect(classifyEnding({ ...evidence, details })).toEqual(answer);
    }
  });
}

fixture('1 moving', undefined, { phase: 'unknown' }, { moving: true });
fixture('2 native', x, { ...exited, source: 'adapter' });
for (const source of ['console-line', 'exit-file', 'adapter-process-status'] as const) {
  fixture('3 ' + source, { ...x, source }, { ...exited, source });
}
fixture('4 post-write wins over fallback', { ...x, source: 'exit-file', afterWrite: true },
  { ...exited, afterWrite: true, processEnded: true, source: 'exit-file' });
fixture('5 owned', t, { phase: 'ended', fate: 'program-ended' });
fixture('6 borrowed', t, ended, { borrowed: true });
fixture('7 matched T', ack, { phase: 'ended', fate: 'released', channel: 'terminated' });
for (const event of [socket, adapter, worker]) {
  fixture('8 expected ' + event.kind, { ...event, expected: true }, ended);
  fixture('E12f 12 ' + event.kind, event, { ...failed, cause: event.kind }, pending);
}
for (const event of [adapter, worker]) {
  fixture('9 interrupted ' + event.kind, event, failed, { interrupted: true });
  fixture('9 crash ' + event.kind, { ...event, code: 4 }, failed);
  fixture('9 signal ' + event.kind, { ...event, code: null, signal: 'SIGKILL' }, failed);
  fixture('10 clean ' + event.kind, event, ended);
}
fixture('E5b 9/15 socket then X', socket, { ...failed, diagnosticExit: 3, late: 'after-loss' }, {}, [x]);
fixture('E5c 9 IPC then worker', ipc, { ...failed, cause: 'ipc-loss', details: expect.arrayContaining([worker]) }, {}, [worker]);
fixture('E5c 9 socket then adapter', socket, { ...failed, cause: socket.kind,
  details: expect.arrayContaining([{ ...adapter, code: 9 }]) }, {}, [{ ...adapter, code: 9 }]);
fixture('9 parent loss then X', ipc, { ...failed, late: 'received-after-loss' }, {}, [x]);
fixture('E12f answered before T', t, ended, { start: 'succeeded', borrowed: true });
fixture('E12f 11 pending T', t, { ...failed, cause: 'terminated' }, pending, [x]);
fixture('E12f 13 refused', { kind: 'start-refused', message: 'no' }, { ...failed, startFailure: 'no' }, { start: 'refused' });
fixture('E12f 14 fast', x, { ...exited, startFailure: undefined }, pending);
fixture('14 observed failure', x, { ...exited, startFailure: 'oops' }, pending, [{ kind: 'start-failed', message: 'oops' }]);
fixture('15 T then X', t, exited, {}, [x]);
fixture('16 conflicting X', x, { ...exited, laterCodes: [8] }, {}, [{ ...x, code: 8, afterWrite: true }]);
fixture('E5d moving then X then refusal', x, exited, { moving: true }, [{ kind: 'motion-refused', message: 'late' }]);
fixture('17 release', undefined, { phase: 'ended', fate: 'released', channel: 'response' }, { teardown: 'complete' }, [], [detach]);
fixture('20 X beats acknowledgement', ack, { ...exited, channel: 'terminated' }, {}, [x], [detach]);
fixture('17/18 unmatched T and synthetic reply', t, ended, { borrowed: true }, [], [{ ...detach, outcome: 'synthetic' }]);
fixture('20 acknowledgement after failure with X', socket, failed, {}, [x], [detach]);
fixture('21 request answered', undefined, { ...ended, success: true }, { teardown: 'complete' }, [], [terminate]);
for (const kind of ['terminate', 'terminate-disconnect', 'detach'] as const) {
  for (const outcome of ['synthetic', 'tracker', 'socket', 'unknown', 'not-sent', 'refused'] as const) {
    const act = { kind, outcome, message: 'reason' };
    fixture('18/19/22/23 ' + kind + ' ' + outcome, undefined, { ...ended, acts: [act], success: true },
      { teardown: 'complete' }, [], [act]);
  }
}
fixture('21 terminating disconnect answered', undefined, { ...ended, success: true },
  { teardown: 'complete' }, [], [{ ...terminate, kind: 'terminate-disconnect' }]);
fixture('24 kill accepted', ipc, { ...failed, success: false, acts: [{ kind: 'kill', outcome: 'accepted' }] },
  { teardown: 'failed' }, [], [{ kind: 'kill', outcome: 'accepted' }]);

it('pins X even beyond 16 distinct details, bounds strings and retains conflicting outcomes', () => {
  const e = new EndingEvidence();
  e.observe(t);
  for (let i = 0; i < 20; i++) {
    for (let j = 0; j < 2; j++) e.observe({ kind: 'motion-refused', message: String(i) + 'a'.repeat(250) });
  }
  e.observe(x);
  e.observe({ ...x, code: 8 });
  e.recordAct(detach);
  e.recordAct({ ...detach, outcome: 'refused' });
  expect(e.details).toHaveLength(16);
  expect(new Set(e.details.map(d => JSON.stringify(d))).size).toBe(16);
  expect(e.details[0]).toMatchObject({ message: expect.stringMatching(/^.{200}$/) });
  expect(classifyEnding(e)).toMatchObject({ ...exited, acts: e.acts });
});

fixture('failed teardown alone', undefined, { ...failed, success: false }, { teardown: 'failed' });
fixture('first start failure by arrival', x, { ...exited, startFailure: 'z' }, pending,
  [{ kind: 'start-failed', message: 'z' }, { kind: 'start-failed', message: 'a' }]);
