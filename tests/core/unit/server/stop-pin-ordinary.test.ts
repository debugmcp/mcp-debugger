import { readFileSync, writeFileSync } from 'node:fs';
/** Regression probes from the two reviews of #1362's stop-record stage. */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DartAdapterPolicy, DebugLanguage, MockAdapterPolicy, SessionState, type AdapterPolicy } from '@debugmcp/shared';
import { DebugMcpServer } from '../../../../src/server.js';
import { registerToolHandlers } from '../../../../src/server/tool-dispatch.js';
import { createProductionDependencies, type Dependencies } from '../../../../src/container/dependencies.js';
import { createMockDependencies, overridePolicy } from '../session/session-manager-test-utils.js';
import { type OperationsContext } from '../../../../src/session/operations-context.js';
import { pinStop } from '../../../../src/session/stop-record.js';

vi.mock('../../../../src/container/dependencies.js');

type Payload = Record<string, any>;
type Handler = (request: unknown, context: unknown) => Promise<{ content: Array<{ text: string }> }>;
const frame = (name: string, line: number) => ({ id: 1, name, source: { path: '/w/app.py' }, line, column: 0 });

describe('stop pins: ordinary answer compatibility', () => {
  let core: DebugMcpServer;
  let deps: ReturnType<typeof createMockDependencies>;
  let handler: Handler;

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    deps = createMockDependencies();
    vi.mocked(createProductionDependencies).mockReturnValue(deps as unknown as Dependencies);
    core = new DebugMcpServer();
    registerToolHandlers({ setRequestHandler: (method: string, registered: Handler) => {
      if (method === 'tools/call') handler = registered;
    } } as never, core);
  });
  afterEach(async () => {
    await core.sessionManager.closeAllSessions().catch(() => undefined);
    vi.useRealTimers();
    vi.restoreAllMocks();
    deps.mockProxyManager.reset();
  });
  const ctx = () => (core.sessionManager as unknown as { opsContext: OperationsContext }).opsContext;
  const stop = (name: string, reason = 'breakpoint', threadId = 1) =>
    deps.mockProxyManager.simulateStopped(threadId, reason, { threadId, reason, description: name });
  const call = async (name: string, args: Payload): Promise<Payload> => JSON.parse((await handler(
    { method: 'tools/call', params: { name, arguments: args } },
    { mcpReq: { signal: new AbortController().signal } }
  )).content[0].text) as Payload;
  const policy = (overrides: Partial<AdapterPolicy>) => {
    overridePolicy(core.sessionManager, overrides);
    vi.spyOn(core.sessionManager as unknown as { selectPolicy: () => AdapterPolicy }, 'selectPolicy')
      .mockReturnValue({ ...MockAdapterPolicy, ...overrides });
  };
  async function running() {
    const s = await core.sessionManager.createSession({ language: DebugLanguage.MOCK });
    const pending = core.sessionManager.startDebugging(s.id, 'app.py', [], { stopOnEntry: false });
    await vi.runAllTimersAsync();
    expect((await pending).state).toBe(SessionState.RUNNING);
    return s.id;
  }


  const expectedFile = new URL('../../../fixtures/stop-pin-ordinary.json', import.meta.url);
  const recorded: Record<string, unknown> = {};
  function normalized(value: unknown): unknown {
    const ids = new Map<string, string>();
    const visit = (v: unknown): unknown => {
      if (typeof v === 'string') return v.replace(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/gi, id => {
        if (!ids.has(id)) ids.set(id, 'session-' + ids.size);
        return ids.get(id)!;
      });
      if (Array.isArray(v)) return v.map(visit);
      if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().filter(k => k !== 'timestamp').map(k => [k, visit((v as Payload)[k])]));
      return v;
    };
    return visit(JSON.parse(JSON.stringify(value)));
  }
  function check(name: string, value: unknown) {
    recorded[name] = normalized(value);
    if (!process.env.RECORD_STOP_ANSWERS) expect(recorded[name]).toEqual(JSON.parse(readFileSync(expectedFile, 'utf8'))[name]);
  }
  afterAll(() => { if (process.env.RECORD_STOP_ANSWERS) writeFileSync(process.env.RECORD_STOP_ANSWERS, JSON.stringify(recorded, null, 2) + '\n'); });
  it.each(['wait_for_stop','step_over','step_into','step_out','pause_execution','start_debugging'].flatMap(tool => ['stackTrace','scopes','variables'].map(read => ({tool,read}))))('ordinary $tool / $read', async ({tool,read}) => {
    const s = tool === 'start_debugging' ? (await core.sessionManager.createSession({language:DebugLanguage.MOCK})).id : await running();
    if (tool !== 'start_debugging' && tool !== 'pause_execution') stop('A');
    const p=deps.mockProxyManager;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let reached = false;
    p.setDapRequestHandler(async command=>{
      if (command === read && !reached) { reached = true; await gate; }
      if(['next','stepIn','stepOut','pause'].includes(command)){process.nextTick(()=>stop('A',command==='pause'?'pause':'step'));return {success:true};}
      if(command==='stackTrace')return {success:true,body:{stackFrames:[frame('A',11)]}};
      if(command==='threads')return {success:true,body:{threads:[{id:1,name:'main'}]}};
      if(command==='scopes')return {success:true,body:{scopes:[{name:'Locals',variablesReference:100,expensive:false}]}};
      if(command==='variables')return {success:true,body:{variables:[{name:'who',value:'A',variablesReference:0}]}};
      return {success:true};
    });
    let pending:Promise<unknown>;
    if(tool==='start_debugging'){pending=core.sessionManager.startDebugging(s,'app.py',[],{stopOnEntry:false});await vi.advanceTimersByTimeAsync(50);stop('A');}
    else pending=call(tool,{sessionId:s,timeout:2000});
    await vi.advanceTimersByTimeAsync(20);
    expect(reached, `ordinary ${tool}: gate at ${read}`).toBe(true);
    release();
    await vi.advanceTimersByTimeAsync(3000);check(tool+'/'+read,await pending);
  });
  it.each(['tree wait','paused child'])('ordinary %s',async kind=>{
    const s=await core.sessionManager.createSession({language:DebugLanguage.MOCK});
    const launch=core.sessionManager.startDebugging(s.id,'app.py',[],{stopOnEntry:false});
    if(kind==='tree wait'){await vi.runAllTimersAsync();await launch;}else await vi.advanceTimersByTimeAsync(20);
    deps.mockProxyManager.simulateEvent('child-reported',{reportId:'ordinary-child',targetId:'4242',name:'Child',configuration:{type:'python',subProcessId:4242}});
    await vi.advanceTimersByTimeAsync(30);
    const child=core.sessionManager.getAllSessions().find(item=>item.parentSessionId===s.id)!;
    const p=deps.mockProxyManager.childViews.get(child.id)!;
    p.setDapRequestHandler(async command=>command==='stackTrace'?{success:true,body:{stackFrames:[frame('A',11)]}}:command==='scopes'?{success:true,body:{scopes:[]}}:{success:true});
    p.simulateStopped(1,'breakpoint',{threadId:1,reason:'breakpoint',description:'A'});
    const pending=kind==='tree wait'?core.sessionManager.waitForStop(s.id,2000):launch;
    await vi.runAllTimersAsync();check(kind,await pending);
  });
  it('ordinary hidden entry and shown exception',async()=>{
    const s=await running(),p=deps.mockProxyManager;stop('entry','entry');await vi.advanceTimersByTimeAsync(30);
    const hidden=core.sessionManager.getSession(s)!;const stateAfterHidden={state:hidden.state,lastStop:hidden.lastStop};
    p.setDapRequestHandler(async command=>command==='stackTrace'?{success:true,body:{stackFrames:[frame('exception',50)]}}:command==='scopes'?{success:true,body:{scopes:[]}}:{success:true});
    stop('ShownException','exception');check('hidden',{stateAfterHidden,answer:await core.sessionManager.waitForStop(s,2000)});
  });
  it.each(['restart','reload'])('ordinary %s',async kind=>{
    policy(kind==='restart'?{restartViaDapRequest:true}:{liveUpdate:DartAdapterPolicy.liveUpdate});
    const s=await running(),p=deps.mockProxyManager;
    if(kind==='restart'){stop('origin');p.emit('adapter-capabilities',{supportsRestartRequest:true});}
    else {p.emit('dap-event','flutter.appStart',{launchMode:'run',supportsRestart:true});p.emit('dap-event','flutter.appStarted',{});}
    p.setDapRequestHandler(async command=>{
      if(command==='stackTrace')return {success:true,body:{stackFrames:[frame('A',11)]}};
      if(command==='scopes')return {success:true,body:{scopes:[]}};
      if(command==='hotReload')return new Promise(resolve=>setTimeout(()=>resolve({success:true,body:{}}),60000));
      return {success:true};
    });
    const pending=kind==='restart'?core.sessionManager.restartDebugging(s):core.sessionManager.hotReload(s,{});
    await vi.advanceTimersByTimeAsync(50);stop('A');await vi.advanceTimersByTimeAsync(2000);check(kind,await pending);
    if(kind==='reload')await vi.runAllTimersAsync();
  });
});
