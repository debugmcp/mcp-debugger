import { describe, expect, it, vi } from 'vitest';
import { SessionState } from '@debugmcp/shared';
import { reresolveAnchors } from '../../../../src/session/breakpoints/anchor-resolution.js';
import { hoistPausedChild, hoistStopLanding } from '../../../../src/server/handlers/shared.js';
import { handleGetSourceContext } from '../../../../src/server/handlers/inspection-tools.js';
import { createMockToolContext } from './server-test-helpers.js';

vi.mock('../../../../src/container/dependencies.js');
vi.mock('../../../../src/session/session-manager.js');

const file = '/app/main.ts';
const location = { file, line: 4, column: 0 };
const context = { lineContent: 'work();', surrounding: [] };
const disclosure = `Line context is read from ${file} on this host; the target is not verified to be on this host, so this may not be the source it runs.`;

describe.each(['remote', 'unknown', 'in flight', 'launch', 'pid', 'loopback'])('%s source context', kind => {
  const local = ['launch', 'pid', 'loopback'].includes(kind);
  function setup() {
    const ctx: any = createMockToolContext();
    const run = kind === 'launch' || kind === 'in flight' ? {} : { attachMode: true, attachLocality: kind };
    ctx.sessionManager.getSession.mockImplementation((id: string) => ({ id, run, parentSessionId: id === 'child' ? 'root' : undefined }));
    ctx.sessionManager.targetChangeInFlight.mockReturnValue(kind === 'in flight');
    ctx.fileChecker = { checkExists: vi.fn().mockResolvedValue({ exists: true, effectivePath: file }) };
    ctx.lineReader = { getLineContext: vi.fn().mockResolvedValue(context), getLineContextResult: vi.fn().mockResolvedValue(context) };
    ctx.buildStaleness = { check: vi.fn().mockResolvedValue(undefined) };
    return ctx;
  }

  it('appends once to a stop note', async () => {
    const ctx = setup();
    const answer: Record<string, unknown> = {};
    await hoistStopLanding(ctx, answer, { location, note: 'Earlier.' }, 'root', 'step');
    expect(answer.context).toEqual(context);
    expect(answer.note).toBe(local ? 'Earlier.' : 'Earlier. ' + disclosure);
    expect(ctx.buildStaleness.check).toHaveBeenCalledTimes(local ? 1 : 0);
  });

  it('labels the paused child context', async () => {
    const ctx = setup();
    const answer: any = {};
    await hoistPausedChild(ctx, answer, { pausedChild: { sessionId: 'child', location, name: 'worker', state: SessionState.PAUSED, reason: 'step' } }, 'child');
    expect(answer.pausedChild.context).toEqual(context);
    expect(answer.pausedChild.note).toBe(local ? undefined : disclosure);
    expect(ctx.buildStaleness.check).toHaveBeenCalledTimes(local ? 1 : 0);
  });

  it('names the effective path in get_source_context', async () => {
    const ctx = setup();
    const result = await handleGetSourceContext(ctx, { sessionId: 'root', file: '/mapped/main.ts', line: 4 });
    const answer = JSON.parse(result.content[0].text);
    expect(answer).toMatchObject(context);
    expect(answer.note).toBe(local ? undefined : disclosure);
    expect(ctx.buildStaleness.check).not.toHaveBeenCalled();
  });
});

it('does not re-read anchors while the target may change', async () => {
  const ctx: any = createMockToolContext();
  const readFile = vi.fn().mockResolvedValue('work();');
  const session: any = { id: 'root', run: {}, breakpoints: new Map([
    ['bp', { id: 'bp', file, line: 4, anchor: { statement: 'work();' } }]
  ]) };
  const deps = { fileSystem: { readFile }, logger: ctx.logger, targetChangeInFlight: () => true };
  const result = await reresolveAnchors(session, deps);
  expect(readFile).not.toHaveBeenCalled();
  expect(result?.stale[0]).toMatchObject({ notReresolved: true, line: 4 });
});

it('checks the live claim on each operation of a bound source', async () => {
  const ctx: any = createMockToolContext();
  ctx.sessionManager.getSession.mockReturnValue({ id: 'root', run: {} });
  ctx.lineReader = { getFileLines: vi.fn().mockResolvedValue(['work();']) };
  const source = ctx.targetSourceFor('root');
  ctx.sessionManager.targetChangeInFlight.mockReturnValue(true);
  expect(await source.linesForAddressing(file)).toBeUndefined();
  expect(ctx.lineReader.getFileLines).not.toHaveBeenCalled();
  ctx.sessionManager.targetChangeInFlight.mockReturnValue(false);
  expect(await source.linesForAddressing(file)).toEqual(['work();']);
});
