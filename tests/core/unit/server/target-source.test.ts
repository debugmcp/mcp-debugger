import { describe, expect, it, vi } from 'vitest';
import { SessionManagerOperations } from '../../../../src/session/session-manager-operations.js';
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
const failureDisclosure = `This answer is about ${file} on this host; the target is not verified to be on this host, so the file it runs may differ.`;

describe.each(['remote', 'unknown', 'in flight', 'launch', 'pid', 'loopback'])('%s source context', kind => {
  const local = ['launch', 'pid', 'loopback'].includes(kind);
  function setup() {
    const ctx: any = createMockToolContext();
    const run = kind === 'launch' || kind === 'in flight' ? {} : { attachMode: true, targetLocality: kind };
    const rows = new Map([
      ['root', { id: 'root', run }],
      ['child', { id: 'child', run, parentSessionId: 'root' }]
    ]);
    const get = (id: string) => rows.get(id);
    ctx.sessionManager.getSession.mockImplementation(get);
    const manager = { sessionStore: { get }, inFlight: { targetChangeInFlight: (id: string) => id === 'root' && kind === 'in flight' } };
    ctx.sessionManager.targetChangeInFlight.mockImplementation(SessionManagerOperations.prototype.targetChangeInFlight.bind(manager));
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
    expect(ctx.sessionManager.targetChangeInFlight.mock.calls).toEqual([['child'], ['child']]);
    expect(answer.pausedChild.context).toEqual(context);
    expect(answer.pausedChild.note).toBe(local ? undefined : disclosure);
    expect(ctx.buildStaleness.check).toHaveBeenCalledTimes(local ? 1 : 0);
  });

  it('adds no disclosure to a stop without context', async () => {
    const ctx = setup();
    ctx.lineReader.getLineContext.mockResolvedValue(null);
    const answer: any = {};
    await hoistStopLanding(ctx, answer, { location }, 'root', 'step');
    expect(answer.note).toBeUndefined();
  });

  it.each(['missing', 'unreadable', 'range'])('labels a %s host file failure', async failure => {
    const ctx = setup();
    ctx.fileChecker.checkExists.mockResolvedValue({ exists: failure !== 'missing', effectivePath: file });
    ctx.lineReader.getLineContextResult.mockResolvedValue(failure === 'range' ? { lineCount: 2 } : null);
    const result = handleGetSourceContext(ctx, { sessionId: 'root', file, line: 4 });
    if (local && failure === 'missing') {
      await expect(result).rejects.toThrow('Source file not found');
      return;
    }
    const answer = JSON.parse((await result).content[0].text);
    expect(answer.success).toBe(false);
    expect(answer.error).toContain(failure === 'missing' ? 'Source file not found' : failure === 'range' ? 'out of range' : 'Could not read');
    expect(answer.note).toBe(local ? undefined : failureDisclosure);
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
  const session: any = { id: 'root', run: { attachMode: true, targetLocality: 'remote' }, breakpoints: new Map([
    ['bp', { id: 'bp', file, line: 4, anchor: { statement: 'work();' } }]
  ]) };
  const deps = { fileSystem: { readFile }, logger: ctx.logger, targetChangeInFlight: () => true };
  const result = await reresolveAnchors(session, deps);
  expect(readFile).not.toHaveBeenCalled();
  expect(result?.stale[0]).toMatchObject({ notReresolved: true, line: 4, reason: "not re-resolved: the target is not verified to be on this host" });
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

describe.each([true, false])('claim becomes %s during a read', changing => {
  it.each(['lineContext', 'sourceContext'])('checks %s at completion', async method => {
    const ctx: any = createMockToolContext();
    ctx.sessionManager.getSession.mockReturnValue({ id: 'root', run: {} });
    ctx.sessionManager.targetChangeInFlight.mockReturnValue(!changing);
    ctx.fileChecker = { checkExists: async () => ({ exists: true, effectivePath: file }) };
    const read = async () => {
      ctx.sessionManager.targetChangeInFlight.mockReturnValue(changing);
      return context;
    };
    ctx.lineReader = { getLineContext: read, getLineContextResult: read };
    const result = await ctx.targetSourceFor('root')[method](file, 4, method === 'lineContext' ? 'stop' : 2);
    expect(result.context).toEqual(context);
    expect(result.note).toBe(changing ? disclosure : undefined);
  });
});

it('falls back to the requested line and original path when a claim starts during existence checking', async () => {
  const ctx: any = createMockToolContext();
  ctx.sessionManager.getSession.mockReturnValue({ id: 'root', run: {} });
  ctx.sessionManager.getSessionPolicy.mockReturnValue({});
  ctx.sessionManager.setBreakpoint.mockResolvedValue({ breakpoint: {} });
  ctx.lineReader = { getFileLines: vi.fn() };
  ctx.fileChecker = { checkExists: async () => {
    ctx.sessionManager.targetChangeInFlight.mockReturnValue(true);
    return { exists: true, effectivePath: '/mapped/main.ts' };
  } };
  const result = await ctx.setBreakpoint({ sessionId: 'root', file, line: 4, expectedContent: 'work();' });
  expect(ctx.lineReader.getFileLines).not.toHaveBeenCalled();
  expect(ctx.sessionManager.setBreakpoint).toHaveBeenCalledWith('root', expect.objectContaining({ file, line: 4 }));
  expect(result.contentAddressable).toBe(false);
  expect(result.warning).toContain("the target is not verified to be on this host");
});
