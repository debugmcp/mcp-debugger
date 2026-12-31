import { expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { EndingEvidence, classifyEnding, type Act, type Observation, type Context } from '../../../../src/session/endings/evidence.js';
import { composeEnding, listedEnding, withChildWarnings } from '../../../../src/session/endings/composer.js';

it('keeps the ending vocabulary in the composer', () => {
  const forbidden = [
    /\bendingMessages\b/,
    /ErrorMessages\.(?:stepSessionEnded|detachFailed|inactive|detachReleased|detachProgramEnded|detachJoinedClose|closeStopFailed|detachUnconfirmed|closeReleaseUnconfirmed)/,
    /The server requested release with the parent|'The adapter acknowledged the detach|debugging ended'/,
    /The step did not pause|Detach operation completed|No active debug session to detach|Failed to detach:/,
    /Detached and terminated process|The debug adapter confirmed the detach|No detach was sent/,
    /The program ended without reporting|The program exited with code|The program ran to completion \(exit code/,
    /refused the restart request|whether the process still runs was not observed|Closed debug session:/,
    /separate DAP terminate request|requested shutdown of the adapter process tree|Termination not confirmed|Release not confirmed:|stopping the child connection failed/,
    /No termination request was sent|The server requested termination/
  ];
  const sites = readdirSync('src', { recursive: true, encoding: 'utf8' })
    .filter(path => path.endsWith('.ts') && path.replaceAll('\\', '/') !== 'session/endings/composer.ts')
    .filter(path => {
      const source = readFileSync('src/' + path, 'utf8');
      return forbidden.some(pattern => pattern.test(source));
    });
  expect(sites).toEqual([]);
});

it('permutes details for each tool without promoting debugger status', () => {
  for (const kind of ['adapter-exit', 'worker-exit', 'terminated', 'ipc-loss', 'exited'] as const) {
    for (const outcome of ['answered', 'refused', 'no-answer', 'not-sent', 'synthetic', 'unknown'] as const) {
      const record = new EndingEvidence();
      record.observe(kind === 'exited' ? { kind, code: 3 } : kind === 'terminated' ? { kind } : { kind, code: 75 }, { borrowed: true });
      record.recordAct({ kind: 'detach', outcome, written: outcome !== 'not-sent' });
      record.observe({ kind: 'worker-exit', code: 78 });
      record.observe({ kind: 'adapter-exit', code: 77 });
      record.observe({ kind: 'terminated' });
      for (const tool of ['wait', 'list', 'close', 'detach', 'restart'] as const) {
        const answer = () => composeEnding(classifyEnding(record), { tool });
        const expected = answer();
        for (let i = 0; i < 3; i++) {
          record.details.push(record.details.shift()!);
          expect(answer()).toEqual(expected);
          record.details.reverse();
          expect(answer()).toEqual(expected);
          record.details.reverse();
        }
        expect(expected.message).not.toMatch(/left running|terminated process|exit code 7[578]/i);
        expect(expected.exitCode).toBe(kind === 'exited' ? 3 : undefined);
      }
    }
  }
});

const advice = " If the adapter belongs to the target (it was listening before this session attached), the target's debug port may have closed with it. Whether the process is still running is not known.";

it.each([
  [{ kind: 'terminate', outcome: 'refused', message: 'busy' }, "The server requested termination. The debug adapter refused the request. The program's exit was not observed."],
  [{ kind: 'kill', outcome: 'accepted' }, "Debugging ended; the process's fate was not observed. The server requested a forced stop of the server helper process; its exit was not observed."],
  [{ kind: 'detach', written: true, synthetic: true, outcome: 'no-answer' }, 'Release not confirmed: no adapter answered (the debug target was lost).' + advice]
] as [Act, string][])('states %j', (act, message) => {
  const record = new EndingEvidence();
  record.recordAct(act);
  expect(composeEnding(classifyEnding(record), { tool: 'detach' })).toEqual({ message, ...(act.message ? { detail: act.message } : {}), ...(act.kind === 'detach' ? { warning: message } : {}) });
});

const x = { kind: 'exited', code: 9 } as const;
const t = { kind: 'terminated' } as const;
const ack = { kind: 'detach', written: true, outcome: 'answered', by: 'response' } as const;
const release = 'The debug adapter confirmed the detach in its response; the server did not ask it to end the process.';
const term = { kind: 'terminate-disconnect', written: true, outcome: 'answered' } as const;
const cases: [number, Observation[], Context, Act[], string, Record<string, unknown>][] = [
  [2, [x], {}, [], 'The program exited with code 9.', { processEnded: true, exitCode: 9 }],
  [3, [{ ...x, source: 'console-line' }], {}, [], 'The program exited with code 9.', { processEnded: true, exitCode: 9 }],
  [4, [{ ...x, afterWrite: true }], {}, [], 'The server requested termination. The program exited with code 9. Whether the program exited because of this request or on its own was not observed.', { processEnded: true, exitCode: 9 }],
  [5, [t], {}, [], 'The program ended without reporting an exit code.', {}],
  [6, [t], { borrowed: true }, [], 'The debug adapter ended the session; whether the process still runs was not observed.', {}],
  [7, [t], { borrowed: true }, [{ ...ack, outcome: 'no-answer', by: 'terminated', closedBy: 'worker' }],
    release.replace('in its response', 'by ending the session (terminated)'), { released: true, connectionClosedBy: 'server' }],
  [8, [{ kind: 'connection-closed', expected: true }], {}, [], "Debugging ended; the process's fate was not observed.", {}],
  [9, [{ kind: 'ipc-loss' }, x], {}, [], "Debugging ended; the process's fate was not observed. The server received the exit report after detecting the loss (code 9).", {}],
  [10, [{ kind: 'worker-exit', code: 0 }], {}, [], "Debugging ended; the process's fate was not observed. The server helper process exited with 0.", {}],
  [11, [t], { start: 'pending', borrowed: true }, [], 'The attach did not complete: the debug adapter ended the session during the handshake.', {}],
  [12, [{ kind: 'connection-closed' }], { start: 'pending' }, [], 'The connection closed during the handshake.', {}],
  [13, [{ kind: 'start-refused', message: 'busy.' }], {}, [], 'busy.', {}],
  [14, [x], { start: 'pending' }, [], 'The program exited with code 9.', { processEnded: true, exitCode: 9 }],
  [15, [t, x], { borrowed: true }, [], 'The program exited with code 9.', { processEnded: true, exitCode: 9 }],
  [16, [x, { ...x, code: 8 }], {}, [], 'The program exited with code 9. A second exit event reported code 8.', { processEnded: true, exitCode: 9 }],
  [17, [], {}, [ack], release, { released: true }],
  [18, [], {}, [{ ...ack, outcome: 'no-answer', synthetic: true }], 'Release not confirmed: no adapter answered (the debug target was lost).' + advice, { warning: 'Release not confirmed: no adapter answered (the debug target was lost).' + advice }],
  [19, [], {}, [{ kind: 'detach', written: false, outcome: 'not-sent', message: 'the debug adapter had ended the session' }],
    'No detach was sent: the debug adapter had ended the session.' + advice, { warning: 'No detach was sent: the debug adapter had ended the session.' + advice }],
  [20, [t, x], { borrowed: true }, [ack], 'The program exited with code 9. ' + release, { processEnded: true, exitCode: 9 }],
  [21, [], {}, [term], "The server requested termination. The debug adapter answered the request. The program's exit was not observed.", {}],
  [22, [], {}, [{ ...term, outcome: 'refused', message: 'busy' }], "The server requested termination. The debug adapter refused the request. The program's exit was not observed.", { detail: 'busy' }],
  [23, [], {}, [{ ...term, written: false, outcome: 'not-sent', message: 'no proxy' }], 'No termination request was sent: no proxy.', {}],
  [24, [], {}, [{ kind: 'kill', outcome: 'accepted' }], "Debugging ended; the process's fate was not observed. The server requested a forced stop of the server helper process; its exit was not observed.", {}]
];

it.each(cases)('R2 row %i projects only observed fields', (row, observations, context, acts, message, fields) => {
  const record = new EndingEvidence();
  if (row === 4) record.requestStop('terminate');
  for (const fact of observations) record.observe(fact, context);
  for (const act of acts) record.recordAct(act);
  for (const tool of ['detach', 'close', 'list', 'wait'] as const) {
    if (['wait', 'list'].includes(tool) && [21, 22, 23].includes(row)) continue;
    expect(composeEnding(classifyEnding(record), { tool })).toEqual({ message, ...fields });
  }
});

it('C5 joining cleanup cannot claim a release', () => {
  const record = new EndingEvidence();
  record.observe(t, { borrowed: true });
  record.recordAct({ kind: 'detach', outcome: 'sent' });
  record.recordAct({ ...ack, beforeWrite: 'terminated' });
  expect(composeEnding(classifyEnding(record), { tool: 'detach' }).released).toBeUndefined();
});

it('C11 ignores a stale ended flag after loss', () => {
  const record = new EndingEvidence();
  record.observe({ kind: 'ipc-loss' });
  record.observe(x);
  expect(composeEnding(classifyEnding(record), { tool: 'close', fallback: { processEnded: true } }).processEnded).toBeUndefined();
});

it('C21 a reported exit precludes fallback release', () => {
  const record = new EndingEvidence();
  record.observe(x);
  expect(composeEnding(classifyEnding(record), { tool: 'detach', fallback: { released: true } }).released).toBeUndefined();
});

it.each(['wait', 'list', 'summary', 'restart', 'close'] as const)('clean owned exit on %s', tool => {
  const record = new EndingEvidence();
  record.observe({ ...x, code: 0 });
  record.recordAct({ ...term, written: false, outcome: 'not-sent', message: 'Socket not connected or destroyed' });
  expect(composeEnding(classifyEnding(record), { tool })).toEqual({
    message: 'The program ran to completion (exit code 0).', processEnded: true, exitCode: 0
  });
});

it.each(['no-answer', 'synthetic', 'not-sent', 'refused', 'unknown'] as const)('unconfirmed attach %s', outcome => {
  const record = new EndingEvidence();
  record.recordAct({ kind: 'detach', outcome, written: outcome !== 'not-sent', motion: 'continue' });
  const result = composeEnding(classifyEnding(record), { tool: 'detach', borrowed: true });
  expect(result.message).toMatch(/debug port.*Whether the process is still running is not known/);
  expect(result.message).not.toMatch(/continue|step|synthetic|worker/);
  expect(result.warning).toBe(result.message);
});

it('Delve closes instead of answering a terminating disconnect', () => {
  const record = new EndingEvidence();
  record.observe({ kind: 'connection-closed' });
  record.recordAct({ ...term, outcome: 'no-answer', closedBy: 'adapter', motion: 'continue' });
  expect(composeEnding(classifyEnding(record), { tool: 'detach', terminate: true, diagnosis: 'Debug adapter connection closed unexpectedly' })).toEqual({
    message: "The server requested termination. No answer (the adapter closed the connection). The program's exit was not observed.",
    connectionClosedBy: 'adapter'
  });
});

it('a write stamp without a caller does not imply a requested termination', () => {
  const record = new EndingEvidence();
  record.observe({ ...x, afterWrite: true });
  expect(composeEnding(classifyEnding(record), { tool: 'list' }).message).toBe('The program exited with code 9.');
});

it('a requested stop can precede the disconnect account', () => {
  const record = new EndingEvidence();
  record.requestStop('terminate');
  record.observe(t);
  record.observe({ ...x, afterWrite: true });
  expect(composeEnding(classifyEnding(record), { tool: 'wait' }).message).toBe('The server requested termination. The program exited with code 9. Whether the program exited because of this request or on its own was not observed.');
});

function mark(record: EndingEvidence, kind: 'terminate' | 'release') {
  record.requestStop(kind);
}

// Each key describes what the server knows. Multiple delivery schedules can share it.
const rows = [
  ['none', false, 0, false, 'The program ran to completion (exit code 0).', ['T cleanup X', 'X T', 'T X cleanup']],
  ['none', false, 0, true, 'The program exited with code 0.', ['X T']],
  ['release', false, 0, true, 'The program exited with code 0.', ['request X T']],
  ['terminate', true, 0, false, 'The program ran to completion (exit code 0).', ['X request cleanup', 'X request X cleanup']],
  ['terminate', true, 0, true, 'The program exited with code 0.', ['X request cleanup']],
  ['terminate', false, -1, false, 'The server requested termination. The program exited with code -1.', ['request terminate X cleanup']],
  ['terminate', false, 0, false, 'The server requested termination. The program exited with code 0.', ['request write X reply']],
  ['terminate', false, 0, true, 'The server requested termination. The program exited with code 0.', ['request write X reply']],
  // M4's held and same-tick exits look identical here. Exercise both drains in ending-schedules.
  ['terminate', false, 3, false, 'The server requested termination. The program exited with code 3.', ['request X T cleanup', 'request write X reply']],
  ['terminate', false, undefined, false, "The server requested termination. The debug adapter answered the request. The program's exit was not observed.", ['request write reply']]
] as const;

for (const tool of ['close', 'detach', 'restart'] as const) {
  for (const [kind, exitAlreadyObserved, code, borrowed, expected, schedules] of rows) {
    it.each([...schedules])(`${tool} ${kind} prior=${exitAlreadyObserved} code=${code} borrowed=${borrowed} %s`, order => {
      const record = new EndingEvidence();
      for (const event of order.split(' ')) {
        switch (event) {
          case 'request': if (kind !== 'none') mark(record, kind); break;
          case 'terminate': record.recordAct({ kind: 'terminate', outcome: 'answered' }); break;
          case 'T': record.observe(t, { borrowed }); break;
          case 'X': record.observe({ ...x, code, afterWrite: record.acts.length > 0 }, { borrowed }); break;
          case 'write': record.recordAct({ kind: 'terminate-disconnect', outcome: 'sent' }); break;
          case 'reply': record.recordAct(term); break;
          case 'cleanup': record.recordAct({ ...term, beforeWrite: record.first?.kind }); break;
        }
      }
      const reply = order.includes('terminate') ? ' The adapter answered the separate DAP terminate request.'
        : code !== undefined && /reply/.test(order) ? ' The debug adapter answered the request.' : '';
      expect(composeEnding(classifyEnding(record), { tool })).toEqual({
        message: expected + reply + (kind === 'terminate' && !exitAlreadyObserved && code !== undefined
          ? ' Whether the program exited because of this request or on its own was not observed.' : ''), ...(code === undefined ? {} : { processEnded: true, exitCode: code })
      });
      if (kind !== 'none') expect(record.stopRequest).toEqual({ kind, exitAlreadyObserved });
    });
  }
}

it('exit sentence is invariant under permutations of the act stamps', () => {
  for (const kind of ['none', 'release', 'terminate'] as const) for (const early of [true, false]) {
    for (const code of [0, -1]) for (const afterWrite of [true, false]) {
      for (const beforeWrite of [undefined, 'terminated', 'exited']) for (const reverse of [true, false]) {
        const record = new EndingEvidence();
        if (early && kind !== 'none') mark(record, kind);
        record.observe({ ...x, code, afterWrite });
        if (!early && kind !== 'none') mark(record, kind);
        const acts: Act[] = [{ ...term, beforeWrite }, { kind: 'terminate', outcome: 'answered' }];
        for (const act of reverse ? acts.reverse() : acts) record.recordAct(act);
        const expected = early && kind === 'terminate' ? `The server requested termination. The program exited with code ${code}.`
          : code ? 'The program exited with code -1.' : 'The program ran to completion (exit code 0).';
        expect(composeEnding(classifyEnding(record), { tool: 'close' }).message.startsWith(expected)).toBe(true);
      }
    }
  }
});

it('N8 attached zero stays a reported exit', () => {
  const record = new EndingEvidence();
  record.observe({ ...x, code: 0 }, { borrowed: true });
  expect(composeEnding(classifyEnding(record), { tool: 'wait' })).toEqual({
    message: 'The program exited with code 0.', exitCode: 0, processEnded: true
  });
});

it('N12 separate terminate policy adds nothing after an existing exit', () => {
  const record = new EndingEvidence();
  record.observe(x);
  expect(composeEnding(classifyEnding(record), { tool: 'close', separateTerminate: true }).message)
    .toBe('The program exited with code 9.');
});

it.each([
  [{ ...term, written: false, outcome: 'not-sent', writeError: 'Socket not connected or destroyed' }, 'No termination request was sent: the connection was unavailable.'],
  [{ ...term, closedBy: 'worker', outcome: 'no-answer', message: 'we closed after waiting for the disconnect response' }, 'No answer within 2 s'],
  [{ ...term, outcome: 'unknown' }, 'The server did not record a reply to the termination request'],
  [{ kind: 'resume', outcome: 'answered' }, 'The server resumed the paused program before detaching.'],
  [{ kind: 'terminate', outcome: 'unknown' }, "The server did not record the adapter's reply."],
  [{ kind: 'terminate', outcome: 'tracker' }, 'The debug adapter did not answer the termination request in time.'],
  [{ kind: 'kill', outcome: 'rejected' }, 'The server could not force the server helper process to stop.']
] as [Act, string][])('readable ending %j', (act, phrase) => {
  const record = new EndingEvidence();
  record.recordAct(act);
  const result = composeEnding(classifyEnding(record), { tool: 'close' });
  expect(result.message).toContain(phrase);
  if ('writeError' in act) expect(result.detail).toBe(act.writeError);
});

it.each(['detach', 'close'] as const)('keeps a raw %s fallback in detail alone', tool => {
  const raw = 'Socket not connected or destroyed';
  const result = composeEnding(classifyEnding(new EndingEvidence()), { tool, fallback: { unconfirmed: raw } });
  expect(result.message).not.toContain(raw);
  expect(result.warning).not.toContain(raw);
  expect(result.detail).toBe(raw);
});

it.each(['stop', 'resume', 'detach', 'restart', 'terminate'] as const)('transport failure during %s stays in detail', failure => {
  const record = new EndingEvidence();
  const raw = 'Socket not connected or destroyed';
  if (failure === 'terminate') record.recordAct({ kind: 'terminate', outcome: 'not-sent', message: raw });
  const result = composeEnding(classifyEnding(record), {
    tool: failure === 'restart' ? 'restart' : 'detach',
    stopFailed: failure === 'stop' ? raw : undefined,
    resumeFailure: failure === 'resume' ? { error: raw } : undefined,
    detachFailure: failure === 'detach' ? raw : undefined,
    restartFailure: failure === 'restart' ? { message: raw, missing: true, refused: false } : undefined
  });
  expect([result.message, result.warning].join(' ')).not.toContain(raw);
  expect(result.detail).toBe(raw);
});

it('keeps arbitrary failures out of sentences and retains concurrent details', () => {
  const result = composeEnding(classifyEnding(new EndingEvidence()), {
    tool: 'detach', stopFailed: 'ENOENT /private/file', detachFailure: 'unexpected exception'
  });
  expect([result.message, result.warning].join(' ')).not.toMatch(/ENOENT|unexpected exception/);
  expect(result.detail).toContain('ENOENT /private/file');
  expect(result.detail).toContain('unexpected exception');
});

it('mentions an unrecorded separate reply only when it is the sole fact', () => {
  expect(composeEnding(classifyEnding(new EndingEvidence()), { tool: 'close', separateTerminate: true }))
    .toEqual({ message: "The server did not record the adapter's reply." });
});

it.each([
  [{ ...term, outcome: 'refused', message: 'ENOENT /app' }, 'The debug adapter refused the request.'],
  [{ ...term, outcome: 'no-answer', closedBy: 'adapter' }, 'No answer (the adapter closed the connection).']
] as [Act, string][])('retains the actual termination reply %j alongside an exit', (act, reply) => {
  const record = new EndingEvidence();
  record.requestStop('terminate');
  record.observe({ ...x, code: 0 });
  record.recordAct(act);
  expect(composeEnding(classifyEnding(record), { tool: 'close' }).message)
    .toBe('The server requested termination. The program exited with code 0. ' + reply + ' Whether the program exited because of this request or on its own was not observed.');
});

it('keeps a runtime exception out of the close sentence', () => {
  const record = new EndingEvidence();
  record.observe({ kind: 'error', message: 'ENOENT /app' }, { start: 'succeeded' });
  expect(composeEnding(classifyEnding(record), { tool: 'close', diagnosis: 'ENOENT /app' }))
    .toEqual({ message: "Debugging ended; the process's fate was not observed.", detail: 'ENOENT /app' });
});

it('R7 suppresses a terminating reply when the attached exit was already known', () => {
  const record = new EndingEvidence();
  record.observe(x, { borrowed: true });
  record.requestStop('terminate');
  record.recordAct(term);
  expect(composeEnding(classifyEnding(record), { tool: 'detach', terminate: true }))
    .toEqual({ message: 'The program exited with code 9.', exitCode: 9, processEnded: true });
});

it('R9 caps a local stop failure at 200 characters', () => {
  const result = composeEnding(classifyEnding(new EndingEvidence()), { tool: 'close', stopFailed: 'x'.repeat(201) });
  expect(result.detail).toBe('x'.repeat(200));
});

it('states the missing program exit once when Delve resets the connection', () => {
  const record = new EndingEvidence();
  record.requestStop('terminate');
  record.observe({ kind: 'error', message: 'DAP client error: read ECONNRESET' });
  record.recordAct({ ...term, outcome: 'no-answer', closedBy: 'adapter' });
  record.observe({ kind: 'worker-exit', code: 0 });
  expect(composeEnding(classifyEnding(record), { tool: 'close' })).toEqual({
    message: "The server requested termination. No answer (the adapter closed the connection). The program's exit was not observed.",
    detail: 'DAP client error: read ECONNRESET', connectionClosedBy: 'adapter'
  });
});

it('joins release and resume warnings as sentences', () => {
  const record = new EndingEvidence();
  record.recordAct({ ...ack, outcome: 'refused' });
  record.recordAct({ kind: 'resume', outcome: 'refused' });
  expect(composeEnding(classifyEnding(record), { tool: 'detach' }).warning)
    .toContain('not known. The adapter refused to resume');
});

it('distinguishes an exit without a code from no observed exit', () => {
  const record = new EndingEvidence();
  record.requestStop('terminate');
  record.observe({ kind: 'exited' });
  record.recordAct(term);
  expect(composeEnding(classifyEnding(record), { tool: 'close' })).toEqual({
    processEnded: true,
    message: 'The server requested termination. The program ended without reporting an exit code. ' +
      'The debug adapter answered the request. Whether the program exited because of this request or on its own was not observed.'
  });
});
it('keeps each child warning and its detail in order', () => {
  expect(withChildWarnings({ message: 'Closed.' }, new Map([
    ['a', { message: '', warning: 'Refused.', detail: 'busy' }],
    ['b', { message: '', warning: 'Failed.', detail: 'blocked' }]
  ]))).toEqual({
    message: 'Closed.', warning: 'Child session a. Refused. Child session b. Failed.', detail: 'busy\nblocked'
  });
});

it('child projections require a real release and exclude prior ends', () => {
  for (const outcome of ['answered', 'refused', 'no-answer', 'not-sent', 'synthetic'] as const) {
    for (const prior of [true, false]) {
      const record = new EndingEvidence();
      if (prior) record.observe(t, { borrowed: true });
      record.recordAct({ kind: 'detach', outcome, written: true, by: 'response', connection: 'child', beforeWrite: prior ? 'terminated' : undefined });
      for (const tool of ['wait', 'list', 'summary', 'close', 'detach'] as const) {
        const result = composeEnding(classifyEnding(record), { tool });
        expect(result.released).toBe(!prior && outcome === 'answered' ? true : undefined);
        expect(result.processEnded).toBeUndefined();
      }
    }
  }
});

it.each(['close', 'list', 'wait', 'detach', 'summary'] as const)('cut-off or synthetic child reply via %s', tool => {
  for (const act of [
    { outcome: 'answered', written: true, closedBy: 'worker' },
    { outcome: 'answered', written: true, by: 'response', synthetic: true },
    { outcome: 'no-answer', written: true, closedBy: 'worker' },
    { outcome: 'answered', written: false, by: 'response' }
  ] as const) {
    const record = new EndingEvidence();
    record.recordAct({ ...act, kind: 'detach', connection: 'child' });
    expect(classifyEnding(record).fate).toBe('unknown');
    const fields = composeEnding(classifyEnding(record), { tool });
    expect(fields.released).toBeUndefined();
    expect(fields.warning).toMatch(/^Release not confirmed: .+\.$/);
  }
});

it('an unwritten child termination with an observed end never implies a reply was due', () => {
  const record = new EndingEvidence();
  record.recordAct({ ...term, connection: 'child', written: false, outcome: 'unknown' });
  const answer = composeEnding(classifyEnding(record), { tool: 'close', fallback: { processEnded: true, released: false } });
  expect(answer.message).toContain('No termination request was sent.');
  expect(answer.message).not.toContain('reply');
});

it('an unknown child termination write with an observed end does not imply nothing was sent', () => {
  const record = new EndingEvidence();
  record.recordAct({ kind: 'terminate-disconnect', connection: 'child', outcome: 'unknown' });
  const answer = composeEnding(classifyEnding(record), { tool: 'close', fallback: { processEnded: true } });
  expect(answer.message).not.toContain('No termination request was sent');
});

it('reports a child exit alone when stopping the connection throws (#1381)', () => {
  const record = new EndingEvidence();
  record.observe({ kind: 'exited', code: 7 }, { borrowed: true });
  record.recordAct({ kind: 'detach', connection: 'child', outcome: 'unknown', message: 'cleanup error' });
  expect(listedEnding(record)).toEqual({ note: '', data: { message: 'The program exited with code 7.', processEnded: true, exitCode: 7 } });
});

it('distinguishes an unsent child detach from a thrown stop (#1381 M12)', () => {
  const record = new EndingEvidence();
  record.recordAct({ kind: 'detach', connection: 'child', outcome: 'unknown', written: false, message: 'unavailable' });
  const message = 'Release not confirmed: no detach was sent.';
  expect(listedEnding(record)).toEqual({ note: '', data: { message, warning: message } });
});
