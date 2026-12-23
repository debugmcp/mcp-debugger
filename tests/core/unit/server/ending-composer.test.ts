import { expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { EndingEvidence, classifyEnding, type Act, type Observation, type Context } from '../../../../src/session/endings/evidence.js';
import { composeEnding } from '../../../../src/session/endings/composer.js';

it('keeps the ending vocabulary in the composer', () => {
  const sites = readdirSync('src', { recursive: true, encoding: 'utf8' })
    .filter(path => path.endsWith('.ts') && !path.endsWith('composer.ts'))
    .filter(path => /No active debug session to detach|Failed to detach:|Detached and terminated process|The debug adapter confirmed the detach|The program ended without reporting|refused the restart request|The program exited with code|whether the process still runs was not observed|Closed debug session:|No termination request was sent/.test(readFileSync('src/' + path, 'utf8')));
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

it.each([
  [{ kind: 'terminate', outcome: 'refused', message: 'busy' }, 'The debug adapter refused the termination request: busy.'],
  [{ kind: 'kill', outcome: 'accepted' }, "Debugging ended; the process's fate was not observed. The server requested a worker kill; worker exit was not observed."],
  [{ kind: 'detach', written: true, synthetic: true, outcome: 'no-answer' }, 'Release not confirmed: synthetic response.']
] as [Act, string][])('states %j', (act, message) => {
  const record = new EndingEvidence();
  record.recordAct(act);
  expect(composeEnding(classifyEnding(record), { tool: 'detach' })).toEqual({ message, ...(act.kind === 'detach' ? { warning: message } : {}) });
});

const x = { kind: 'exited', code: 9 } as const;
const t = { kind: 'terminated' } as const;
const ack = { kind: 'detach', written: true, outcome: 'answered', by: 'response' } as const;
const release = 'The debug adapter confirmed the detach by response; the server did not ask it to end the process.';
const term = { kind: 'terminate-disconnect', written: true, outcome: 'answered' } as const;
const cases: [number, Observation[], Context, Act[], string, Record<string, unknown>][] = [
  [2, [x], {}, [], 'The program exited with code 9.', { processEnded: true, exitCode: 9 }],
  [3, [{ ...x, source: 'console-line' }], {}, [], 'The program exited with code 9 (console-line).', { processEnded: true, exitCode: 9 }],
  [4, [{ ...x, afterWrite: true }], {}, [], 'Exit code 9 reported after the termination request.', { processEnded: true, exitCode: 9 }],
  [5, [t], {}, [], 'The program ended without reporting an exit code.', {}],
  [6, [t], { borrowed: true }, [], 'The debug adapter ended the session; whether the process still runs was not observed.', {}],
  [7, [t], { borrowed: true }, [{ ...ack, outcome: 'no-answer', by: 'terminated', closedBy: 'worker' }],
    release.replace('response', 'terminated'), { released: true, closedBy: 'worker' }],
  [8, [{ kind: 'connection-closed', expected: true }], {}, [], "Debugging ended; the process's fate was not observed.", {}],
  [9, [{ kind: 'ipc-loss' }, x], {}, [], "Debugging ended; the process's fate was not observed. The server received the exit report after detecting the loss (code 9).", {}],
  [10, [{ kind: 'worker-exit', code: 0 }], {}, [], "Debugging ended; the process's fate was not observed. The worker exited with 0.", {}],
  [11, [t], { start: 'pending', borrowed: true }, [], 'The attach did not complete: the debug adapter ended the session during the handshake.', {}],
  [12, [{ kind: 'connection-closed' }], { start: 'pending' }, [], 'The connection closed during the handshake.', {}],
  [13, [{ kind: 'start-refused', message: 'busy.' }], {}, [], 'busy.', {}],
  [14, [x], { start: 'pending' }, [], 'The program exited with code 9.', { processEnded: true, exitCode: 9 }],
  [15, [t, x], { borrowed: true }, [], 'The program exited with code 9.', { processEnded: true, exitCode: 9 }],
  [16, [x, { ...x, code: 8 }], {}, [], 'The program exited with code 9. A second exited reported code 8.', { processEnded: true, exitCode: 9 }],
  [17, [], {}, [ack], release, { released: true }],
  [18, [], {}, [{ ...ack, outcome: 'no-answer', synthetic: true }], 'Release not confirmed: synthetic response.', { warning: 'Release not confirmed: synthetic response.' }],
  [19, [], {}, [{ kind: 'detach', written: false, outcome: 'not-sent', message: 'the debug adapter had ended the session' }],
    'No detach was sent: the debug adapter had ended the session.', { warning: 'No detach was sent: the debug adapter had ended the session.' }],
  [20, [t, x], { borrowed: true }, [ack], 'The program exited with code 9. ' + release, { processEnded: true, exitCode: 9 }],
  [21, [], {}, [term], "Termination requested; the debug adapter answered; the process's exit was not observed.", {}],
  [22, [], {}, [{ ...term, outcome: 'refused', message: 'busy' }], 'The debug adapter refused the termination request: busy.', {}],
  [23, [], {}, [{ ...term, written: false, outcome: 'not-sent', message: 'no proxy' }], 'No termination request was sent: no proxy.', {}],
  [24, [], {}, [{ kind: 'kill', outcome: 'accepted' }], "Debugging ended; the process's fate was not observed. The server requested a worker kill; worker exit was not observed.", {}]
];

it.each(cases)('R2 row %i projects only observed fields', (row, observations, context, acts, message, fields) => {
  const record = new EndingEvidence();
  for (const fact of observations) record.observe(fact, context);
  for (const act of acts) record.recordAct(act);
  for (const tool of ['detach', 'close', 'list', 'wait'] as const) {
    if (tool === 'wait' && [2, 3, 14, 16].includes(row)) continue;
    if (['wait', 'list'].includes(tool) && [21, 22, 23].includes(row)) continue;
    expect(composeEnding(classifyEnding(record), { tool })).toEqual({ message, ...fields });
  }
});
