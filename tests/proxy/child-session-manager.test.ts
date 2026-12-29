/**
 * Tests for ChildSessionManager - validates child session management abstraction
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import type { DebugProtocol } from '@vscode/debugprotocol';
import type { AdapterPolicy, ParentStart, ReverseRequestResult } from '@debugmcp/shared';
import { JS_LOGPOINT_BINDING, JsDebugAdapterPolicy, PythonAdapterPolicy, DefaultAdapterPolicy } from '@debugmcp/shared';
import { ChildSessionManager } from '../../src/proxy/child-session-manager.js';
import type { CdpFunctionBreakpointBridge } from '../../src/proxy/cdp-function-breakpoint-bridge.js';
import type { CdpProxyClient } from '../../src/proxy/cdp-proxy-client.js';
// Mock MinimalDapClient
class MockMinimalDapClient extends EventEmitter {
  // Knobs for death-aware adoption tests (issue #248); reset in beforeEach
  static lastInstance: MockMinimalDapClient | null = null;
  // All clients created in order, so a case can address any of them —
  // lastInstance alone cannot once more than one exists
  static instances: MockMinimalDapClient[] = [];
  static hangCommands = new Set<string>();
  static failCommands = new Map<string, Error>();
  static suppressInitialized = false;
  // When set, returned verbatim for setBreakpoints; otherwise a verified
  // breakpoint per requested line with child-space ids (100, 101, ...)
  static setBreakpointsResponse: unknown | undefined = undefined;
  // Per-call setBreakpoints responses, shifted in order; takes precedence
  // over setBreakpointsResponse until exhausted (drives the forceFreshEcho
  // clear+reset sequence, issue #500)
  static setBreakpointsResponses: unknown[] = [];
  // Emit a stopped event shortly after the attach request (issue #295 —
  // simulates the entry stop firing while later adoption steps still run)
  static emitStoppedAfterAttach = false;
  // Emit a post-attach 'initialized' (some adapters re-initialize after
  // attach; drives handlePostAttachInit's replay path)
  static emitInitializedAfterAttach = false;
  // Commands that emit 'initialized' synchronously during sendRequest, i.e.
  // before the caller's await resumes — models the event arriving in the same
  // socket chunk as the response (issue #529)
  static emitInitializedSyncOn = new Set<string>();
  // When set, returned verbatim for 'threads'
  static threadsResponse: unknown | undefined = undefined;
  // When true, shutdown() throws (drives the parent shutdown catch arm)
  static shutdownThrows = false;
  // stderr lines emitted (as 'output' events) synchronously inside every
  // setBreakpoints request, before its response — js-debug's syntax-error
  // report shape (issue #853)
  static stderrOnSetBreakpoints: string[] = [];
  // stderr lines emitted synchronously inside the attach request — js-debug
  // compiles the breakpoints it buffered on a pending-target connection while
  // answering attach, and reports their syntax errors then (issue #853)
  static stderrOnAttach: string[] = [];
  // When set, returned verbatim for 'requestCDPProxy': the address js-debug
  // hands out for the target's raw CDP socket. Unset, the answer is `{}` and
  // the CDP bridge finds no socket to open.
  static cdpProxyResponse: unknown | undefined = undefined;
  // When set, returned verbatim for 'stackTrace' (js-debug's frames, with its
  // marks, for the pause the target is in; the proxy stepper asks, issue #1130)
  static stackTraceResponse: unknown | undefined = undefined;

  host: string;
  port: number;
  policy?: AdapterPolicy;
  options?: { traceLabel?: string };
  connected = false;
  requests: Array<{ command: string; args: unknown }> = [];
  shutdownCalls: string[] = [];

  constructor(host: string, port: number, policy?: AdapterPolicy, options?: { traceLabel?: string }) {
    super();
    this.host = host;
    this.port = port;
    this.policy = policy;
    this.options = options;
    MockMinimalDapClient.lastInstance = this;
    MockMinimalDapClient.instances.push(this);
  }

  async connect(): Promise<void> {
    this.connected = true;
  }

  async sendRequest(command: string, args?: unknown, _timeoutMs?: number): Promise<any> {
    this.requests.push({ command, args });

    if (MockMinimalDapClient.hangCommands.has(command)) {
      return new Promise(() => {});
    }
    const failure = MockMinimalDapClient.failCommands.get(command);
    if (failure) {
      throw failure;
    }

    if (command === 'attach') {
      for (const output of MockMinimalDapClient.stderrOnAttach) {
        this.emit('output', { category: 'stderr', output });
      }
    }
    if (command === 'attach' && MockMinimalDapClient.emitStoppedAfterAttach) {
      setTimeout(() => this.emit('event', { event: 'stopped', body: { reason: 'entry', threadId: 0 } }), 5);
    }
    if (command === 'attach' && MockMinimalDapClient.emitInitializedAfterAttach) {
      setTimeout(() => this.emit('event', { event: 'initialized' }), 5);
    }
    if (MockMinimalDapClient.emitInitializedSyncOn.has(command)) {
      // Same-chunk semantics (issue #529): the real client dispatches an event
      // that shares a socket chunk with the response synchronously, while the
      // response's awaiter is still parked in the microtask queue — so a
      // listener registered after `await sendRequest(...)` never sees it.
      this.emit('event', { event: 'initialized' });
    }

    // Simulate responses
    if (command === 'initialize') {
      if (!MockMinimalDapClient.suppressInitialized) {
        setTimeout(() => this.emit('event', { event: 'initialized' }), 10);
      }
      return { body: { capabilities: {} } };
    }
    if (command === 'threads') {
      if (MockMinimalDapClient.threadsResponse !== undefined) {
        return MockMinimalDapClient.threadsResponse;
      }
      return { body: { threads: [{ id: 1, name: 'main' }] } };
    }
    if (command === 'requestCDPProxy' && MockMinimalDapClient.cdpProxyResponse !== undefined) {
      return MockMinimalDapClient.cdpProxyResponse;
    }
    if (command === 'stackTrace' && MockMinimalDapClient.stackTraceResponse !== undefined) {
      return MockMinimalDapClient.stackTraceResponse;
    }
    if (command === 'setBreakpoints') {
      for (const output of MockMinimalDapClient.stderrOnSetBreakpoints) {
        this.emit('output', { category: 'stderr', output });
      }
      if (MockMinimalDapClient.setBreakpointsResponses.length > 0) {
        return MockMinimalDapClient.setBreakpointsResponses.shift();
      }
      if (MockMinimalDapClient.setBreakpointsResponse !== undefined) {
        return MockMinimalDapClient.setBreakpointsResponse;
      }
      const a = args as { breakpoints?: DebugProtocol.SourceBreakpoint[] };
      return {
        body: {
          breakpoints: (a?.breakpoints ?? []).map((bp, i) => ({
            id: 100 + i,
            verified: true,
            line: bp.line
          }))
        }
      };
    }
    return {};
  }

  shutdown(reason: string): void {
    this.shutdownCalls.push(reason);
    if (MockMinimalDapClient.shutdownThrows) {
      throw new Error('shutdown exploded');
    }
    this.connected = false;
  }

  disconnect(): void {
    this.connected = false;
  }
}

// Mock the import to avoid circular dependency
vi.mock('../../src/proxy/minimal-dap.js', () => ({
  MinimalDapClient: MockMinimalDapClient
}));

/**
 * Drive a `startDebugging` that js-debug delivered on a child connection — a
 * fork's request lands on its parent target's socket — exactly as that
 * connection's MinimalDapClient would: the child-safe policy's reverse-request
 * handler reads it as a child report for the worker to hold (issue #1082).
 */
async function forwardStartDebugging(
  client: MockMinimalDapClient,
  configuration: Record<string, unknown>
): Promise<ReverseRequestResult> {
  const behavior = client.policy!.getDapClientBehavior();
  const request = {
    seq: 7,
    type: 'request',
    command: 'startDebugging',
    arguments: { configuration }
  } as DebugProtocol.Request;
  return behavior.handleReverseRequest!(request, {
    sendResponse: vi.fn(),
    createChildSession: vi.fn(),
    activeChildren: new Map<string, unknown>(),
    adoptedTargets: new Set<string>()
  } as never);
}

describe('ChildSessionManager', () => {
  let manager: ChildSessionManager;

  beforeEach(() => {
    MockMinimalDapClient.lastInstance = null;
    MockMinimalDapClient.instances = [];
    MockMinimalDapClient.hangCommands.clear();
    MockMinimalDapClient.failCommands.clear();
    MockMinimalDapClient.suppressInitialized = false;
    MockMinimalDapClient.setBreakpointsResponse = undefined;
    MockMinimalDapClient.setBreakpointsResponses = [];
    MockMinimalDapClient.emitStoppedAfterAttach = false;
    MockMinimalDapClient.emitInitializedAfterAttach = false;
    MockMinimalDapClient.emitInitializedSyncOn.clear();
    MockMinimalDapClient.threadsResponse = undefined;
    MockMinimalDapClient.shutdownThrows = false;
    MockMinimalDapClient.stderrOnSetBreakpoints = [];
    MockMinimalDapClient.stderrOnAttach = [];
    MockMinimalDapClient.cdpProxyResponse = undefined;
    MockMinimalDapClient.stackTraceResponse = undefined;
  });

  describe('JavaScript policy (multi-session)', () => {
    let parentStart: ParentStart;
    beforeEach(() => {
      parentStart = { request: 'launch' };
      manager = new ChildSessionManager({
        policy: JsDebugAdapterPolicy,
        host: 'localhost',
        getParentStart: () => parentStart,
        port: 9229
      });
    });
    
    it('should create child session with JavaScript policy', async () => {
      // createChildSession internally waits for a 'stopped' event (15s) and a
      // post-attach 'initialized' event (3s) that the mock never emits, so it
      // burns ~18s of REAL time. Drive those timeouts with fake timers instead:
      // start it, advance fake time past the waits, then await the result.
      vi.useFakeTimers();
      try {
        const childCreatedSpy = vi.fn();
        manager.on('childCreated', childCreatedSpy);

        const config = {
          pendingId: 'test-pending-1',
          host: 'localhost',
          port: 9229,
          parentConfig: {
            type: 'pwa-node',
            request: 'launch'
          }
        };

        const createPromise = manager.createChildSession(config);
        await vi.advanceTimersByTimeAsync(20000);
        await createPromise;

        expect(childCreatedSpy).toHaveBeenCalledWith('test-pending-1', expect.any(Object));
        expect(manager.getActiveChild()).toBeDefined();
        expect(manager.hasActiveChildren()).toBe(true);

        // Default (no breakOnExceptions): child config sends empty filters,
        // preserving pre-#220 behavior byte for byte
        const child = childCreatedSpy.mock.calls[0][1] as MockMinimalDapClient;
        const exceptionRequests = child.requests.filter(r => r.command === 'setExceptionBreakpoints');
        expect(exceptionRequests.length).toBeGreaterThan(0);
        expect(exceptionRequests[0].args).toEqual({ filters: [] });
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not stall adoption when the post-attach initialized rides the attach response (issue #529)', async () => {
      // The post-attach 'initialized' is emitted synchronously during the
      // attach request — before handlePostAttachInit could register a
      // listener. Without the latch, its 3s waitForEvent times out in full,
      // delaying the CDP bridge attach past the entry pause.
      vi.useFakeTimers();
      try {
        MockMinimalDapClient.emitInitializedSyncOn.add('attach');
        MockMinimalDapClient.emitStoppedAfterAttach = true;

        const createPromise = manager.createChildSession({
          pendingId: 'test-pending-race',
          host: 'localhost',
          port: 9229,
          parentConfig: { type: 'pwa-node' }
        });
        let resolved = false;
        void createPromise.then(() => { resolved = true; }, () => { resolved = true; });

        // Well under the 3s post-attach wait: adoption must already be done.
        await vi.advanceTimersByTimeAsync(1000);
        expect(resolved).toBe(true);
        await createPromise;

        // sawPostInit=true also gates the post-attach mirror re-send: a
        // second setExceptionBreakpoints proves the latch was consumed
        // rather than the wait timing out to false.
        const child = MockMinimalDapClient.instances[0];
        const exceptionRequests = child.requests.filter(r => r.command === 'setExceptionBreakpoints');
        expect(exceptionRequests.length).toBeGreaterThanOrEqual(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not stall adoption when initialized rides the initialize response (issue #529)', async () => {
      vi.useFakeTimers();
      try {
        MockMinimalDapClient.suppressInitialized = true;
        MockMinimalDapClient.emitInitializedSyncOn.add('initialize');
        MockMinimalDapClient.emitStoppedAfterAttach = true;

        const createPromise = manager.createChildSession({
          pendingId: 'test-pending-race-init',
          host: 'localhost',
          port: 9229,
          parentConfig: { type: 'pwa-node' }
        });
        let resolved = false;
        void createPromise.then(() => { resolved = true; }, () => { resolved = true; });

        // Well under initializeChild's 12s wait (and the 3s post-attach one).
        // The post-attach wait sees no second 'initialized' and legitimately
        // times out at 3s — advance past it, but nowhere near 12s.
        await vi.advanceTimersByTimeAsync(4000);
        expect(resolved).toBe(true);
        await createPromise;
        expect(manager.hasActiveChildren()).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('sends resolved exception filters to the child when a break mode is set (issue #220)', async () => {
      vi.useFakeTimers();
      try {
        manager.setExceptionBreakMode('uncaught');

        const childCreatedSpy = vi.fn();
        manager.on('childCreated', childCreatedSpy);

        const createPromise = manager.createChildSession({
          pendingId: 'test-pending-ex',
          host: 'localhost',
          port: 9229,
          parentConfig: {
            type: 'pwa-node',
            request: 'launch'
          }
        });
        await vi.advanceTimersByTimeAsync(20000);
        await createPromise;

        const child = childCreatedSpy.mock.calls[0][1] as MockMinimalDapClient;
        const exceptionRequests = child.requests.filter(r => r.command === 'setExceptionBreakpoints');
        expect(exceptionRequests.length).toBeGreaterThan(0);
        for (const req of exceptionRequests) {
          expect(req.args).toEqual({ filters: ['uncaught'] });
        }
      } finally {
        vi.useRealTimers();
      }
    });
    
    it('flushEvents resolves only after chained child events have been forwarded (issue #366)', async () => {
      vi.useFakeTimers();
      try {
        const childCreatedSpy = vi.fn();
        manager.on('childCreated', childCreatedSpy);
        const createPromise = manager.createChildSession({
          pendingId: 'test-pending-flush',
          host: 'localhost',
          port: 9229,
          parentConfig: { type: 'pwa-node' }
        });
        await vi.advanceTimersByTimeAsync(20000);
        await createPromise;

        const child = childCreatedSpy.mock.calls[0][1] as MockMinimalDapClient;
        const forwarded: string[] = [];
        manager.on('childEvent', (evt: { event: string }) => forwarded.push(evt.event));

        // js-debug policy => CDP bridge active => output events ride the
        // serialization chain (microtask-deferred).
        child.emit('event', { seq: 1, type: 'event', event: 'output', body: { category: 'stdout', output: 'LOGPOINT a=1\n' } });
        child.emit('event', { seq: 2, type: 'event', event: 'output', body: { category: 'stdout', output: 'done\n' } });

        await manager.flushEvents();
        expect(forwarded).toEqual(['output', 'output']);
      } finally {
        vi.useRealTimers();
      }
    });

    it('skips the entry-stop pause for attach-mode parents (issue #124)', async () => {
      manager = new ChildSessionManager({
        policy: JsDebugAdapterPolicy, host: 'localhost', port: 9229,
        getParentStart: () => ({ request: 'attach', attachArguments: {} })
      });
      vi.useFakeTimers();
      try {
        const config = {
          pendingId: 'test-pending-attach',
          host: 'localhost',
          port: 9229,
          parentConfig: {
            type: 'pwa-node',
            request: 'attach'
          }
        };

        const createPromise = manager.createChildSession(config);
        // Only the post-attach initialized wait (3s) should be pending — the
        // 15s ensureChildStopped stall must not run for attach parents.
        await vi.advanceTimersByTimeAsync(4000);
        await createPromise;

        const child = manager.getActiveChild() as unknown as MockMinimalDapClient;
        expect(child).toBeDefined();
        const commands = child.requests.map(r => r.command);
        expect(commands).not.toContain('pause');
        expect(manager.hasActiveChildren()).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    describe('parent intent on every adoption path (issues #712/#730)', () => {
      const start: ParentStart = {
        request: 'attach', stopOnEntry: false, attachArguments: { localRoot: '/forwarded' }
      };

      it('snapshots parent intent before awaiting adoption', async () => {
        vi.useFakeTimers();
        try {
          let current: ParentStart = start;
          const getParentStart = vi.fn(() => current);
          const owner = new ChildSessionManager({
            policy: JsDebugAdapterPolicy, host: 'localhost', port: 9229, getParentStart
          });
          const adoption = owner.createChildSession({
            pendingId: 'snapshot-child', host: 'localhost', port: 9229,
            parentConfig: Object.freeze({ type: 'pwa-node' })
          });
          current = { request: 'launch', stopOnEntry: true };
          await vi.advanceTimersByTimeAsync(4000);
          expect(await adoption).toBe('adopted');
          expect(getParentStart).toHaveBeenCalledExactlyOnceWith();
          const child = MockMinimalDapClient.lastInstance!;
          expect(child.requests.find(request => request.command === 'attach')?.args).toMatchObject({ localRoot: '/forwarded' });
          expect(child.requests.map(request => request.command)).not.toContain('pause');
          await owner.shutdown();
        } finally {
          vi.useRealTimers();
        }
      });

      it('uses parent intent without changing the reverse configuration', async () => {
        vi.useFakeTimers();
        try {
          const getParentStart = vi.fn(() => start);
          const enriched = new ChildSessionManager({
            policy: JsDebugAdapterPolicy,
            host: 'localhost',
            port: 9229,
            getParentStart
          });
          const bare = {
            pendingId: 'bare-launch-child',
            host: 'localhost',
            port: 9229,
            parentConfig: { type: 'pwa-node' }
          };

          const createPromise = enriched.createChildSession(bare);
          // Only the post-attach initialized wait (3s) may be pending: with
          // stopOnEntry:false threaded in, the 15s ensureChildStopped stall
          // and its forced pause must not run.
          await vi.advanceTimersByTimeAsync(4000);
          expect(await createPromise).toBe('adopted');

          expect(getParentStart).toHaveBeenCalledExactlyOnceWith();
          const child = enriched.getActiveChild() as unknown as MockMinimalDapClient;
          expect(child.requests.map((r) => r.command)).not.toContain('pause');
          // The forwardable extra reached the child's attach request
          const attach = child.requests.find((r) => r.command === 'attach');
          expect(attach?.args).toEqual(expect.objectContaining({ localRoot: '/forwarded' }));
          // The caller's object was not mutated
          expect(bare.parentConfig).toEqual({ type: 'pwa-node' });
        } finally {
          vi.useRealTimers();
        }
      });

      it("a fork's startDebugging on the adopted child's connection is a child report, not a release (issue #1082)", async () => {
        vi.useFakeTimers();
        try {
          const getParentStart = vi.fn(() => start);
          const enriched = new ChildSessionManager({
            policy: JsDebugAdapterPolicy,
            host: 'localhost',
            port: 9229,
            getParentStart
          });
          const adoption = enriched.createChildSession({
            pendingId: 'first-child',
            host: 'localhost',
            port: 9229,
            parentConfig: { type: 'pwa-node' }
          });
          await vi.advanceTimersByTimeAsync(4000);
          expect(await adoption).toBe('adopted');
          getParentStart.mockClear();

          // js-debug delivers a fork's startDebugging on the adopted child's
          // own connection. The child-safe policy reads it as a child report
          // for the worker to hold (the session tree); the manager neither
          // acks nor releases it, so its parent intent is never consulted.
          const child = MockMinimalDapClient.instances[0];
          const result = await forwardStartDebugging(child, {
            type: 'pwa-node',
            name: 'fork',
            __pendingTargetId: 'forked-child'
          });
          expect(result).toEqual({
            handled: true,
            childReport: { targetId: 'forked-child', name: 'fork', configuration: { type: 'pwa-node', name: 'fork', __pendingTargetId: 'forked-child' } }
          });
          await vi.advanceTimersByTimeAsync(20000);

          expect(getParentStart).not.toHaveBeenCalled();
          // No connection was opened for the fork: neither an adoption nor a release
          expect(MockMinimalDapClient.instances).toHaveLength(1);

          // The active child was never disturbed
          expect(enriched.getActiveChild()).toBe(child as unknown);
        } finally {
          vi.useRealTimers();
        }
      });
    });

    it('should route commands to child when policy specifies', () => {
      // JavaScript policy routes many commands to child
      expect(manager.shouldRouteToChild('threads')).toBe(false); // no adopted target yet
      expect(manager.shouldRouteToChild('pause')).toBe(true);
      expect(manager.shouldRouteToChild('continue')).toBe(true);
      expect(manager.shouldRouteToChild('stackTrace')).toBe(true);
      expect(manager.shouldRouteToChild('exceptionInfo')).toBe(true);
      
      // But not all commands
      expect(manager.shouldRouteToChild('initialize')).toBe(false);
      expect(manager.shouldRouteToChild('launch')).toBe(false);
    });
    
    it('should mirror breakpoints when policy requires', () => {
      vi.spyOn(manager as any, 'storedBreakpoints', 'get')
        .mockReturnValue(new Map());
      
      const breakpoints: DebugProtocol.SourceBreakpoint[] = [
        { line: 10 },
        { line: 20, condition: 'x > 5' }
      ];
      
      manager.storeBreakpoints('/path/to/file.js', breakpoints);
      
      // Check that breakpoints are stored
      expect((manager as any).storedBreakpoints.size).toBeGreaterThan(0);
    });

    it('mirrors stored breakpoints to the active child session', async () => {
      vi.useFakeTimers();
      try {
        const createPromise = manager.createChildSession({
          pendingId: 'child-breakpoints',
          host: 'localhost',
          port: 9229,
          parentConfig: {}
        });
        await vi.advanceTimersByTimeAsync(20000);
        await createPromise;

        const child = manager.getActiveChild() as unknown as MockMinimalDapClient;
        child.requests = [];

        manager.storeBreakpoints('/absolute/path/to/file.js', [{ line: 42 }]);

        expect(child.requests.some(req => req.command === 'setBreakpoints')).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('synthesizes breakpoint events from mid-session mirror responses (issue: verified never reaches store)', async () => {
      vi.useFakeTimers();
      try {
        const createPromise = manager.createChildSession({
          pendingId: 'child-bp-events',
          host: 'localhost',
          port: 9229,
          parentConfig: {}
        });
        await vi.advanceTimersByTimeAsync(20000);
        await createPromise;

        const events: DebugProtocol.Event[] = [];
        manager.on('childEvent', (evt: DebugProtocol.Event) => {
          if (evt.event === 'breakpoint') events.push(evt);
        });

        manager.storeBreakpoints('/absolute/path/to/file.js', [{ line: 9 }, { line: 15 }]);
        // The mirror send is fire-and-forget; flush its promise chain
        await vi.advanceTimersByTimeAsync(0);

        expect(events).toHaveLength(2);
        const bodies = events.map(e => (e as DebugProtocol.BreakpointEvent).body);
        expect(bodies[0].reason).toBe('changed');
        expect(bodies[0].breakpoint).toMatchObject({
          id: 100,
          verified: true,
          line: 9,
          source: { path: '/absolute/path/to/file.js' }
        });
        expect(bodies[1].breakpoint).toMatchObject({ id: 101, verified: true, line: 15 });
      } finally {
        vi.useRealTimers();
      }
    });

    it("stamps js-debug's syntax-error line onto the mirrored answer and the synthesized event (issue #853)", async () => {
      vi.useFakeTimers();
      try {
        const createPromise = manager.createChildSession({
          pendingId: 'child-bp-syntax',
          host: 'localhost',
          port: 9229,
          parentConfig: {}
        });
        await vi.advanceTimersByTimeAsync(20000);
        await createPromise;

        const line = `Syntax error setting breakpoint with condition "n >=" on line 9: Unexpected token ';'`;
        MockMinimalDapClient.stderrOnSetBreakpoints = [line];
        MockMinimalDapClient.setBreakpointsResponse = {
          body: { breakpoints: [{ id: 100, verified: false, line: 9, message: 'Unbound breakpoint' }, { id: 101, verified: true, line: 15 }] }
        };
        const events: DebugProtocol.BreakpointEvent[] = [];
        manager.on('childEvent', (evt: DebugProtocol.Event) => {
          if (evt.event === 'breakpoint') events.push(evt as DebugProtocol.BreakpointEvent);
        });

        const mirrored = manager.storeBreakpoints('/absolute/path/to/file.js', [{ line: 9, condition: 'n >=' }, { line: 15 }]);
        await vi.advanceTimersByTimeAsync(0);
        const resp = await mirrored;

        expect(resp?.body.breakpoints[0].message).toBe(line);
        expect(resp?.body.breakpoints[1].message).toBeUndefined();
        expect(events.map((e) => e.body.breakpoint.message)).toEqual([line, undefined]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("reports a syntax error js-debug raises while answering attach on the pre-stored breakpoint it names (issue #853)", async () => {
      vi.useFakeTimers();
      try {
        const line = `Syntax error setting breakpoint with condition "n >=" on line 9: Unexpected token ';'`;
        MockMinimalDapClient.stderrOnAttach = [line];
        manager.storeBreakpoints('/absolute/path/to/file.js', [{ line: 9, condition: 'n >=' }, { line: 15 }]);
        manager.storeBreakpoints('/absolute/path/to/other.js', [{ line: 9, condition: 'n > 1' }]);

        const events: DebugProtocol.BreakpointEvent[] = [];
        manager.on('childEvent', (evt: DebugProtocol.Event) => {
          if (evt.event === 'breakpoint') events.push(evt as DebugProtocol.BreakpointEvent);
        });

        const createPromise = manager.createChildSession({
          pendingId: 'child-bp-attach-syntax',
          host: 'localhost',
          port: 9229,
          parentConfig: {}
        });
        await vi.advanceTimersByTimeAsync(20000);
        await createPromise;

        const stamped = events.filter((e) => e.body.breakpoint.message === line);
        expect(stamped).toHaveLength(1);
        // id = the child's echoed id for that (file, index) from the replay, so
        // the SessionManager matches the record by id, not by file+line
        expect(stamped[0].body.breakpoint).toMatchObject({ id: 100, verified: false, line: 9, source: { path: '/absolute/path/to/file.js' } });
        // emitted after the replay's provisional answers, so it is the last word
        const forFileLine9 = events.filter((e) => e.body.breakpoint.line === 9 && e.body.breakpoint.source?.path === '/absolute/path/to/file.js');
        expect(forFileLine9[forFileLine9.length - 1].body.breakpoint.message).toBe(line);
      } finally {
        vi.useRealTimers();
      }
    });

    it('names the right twin when two pre-stored breakpoints share a line: the attach-time event carries its id', async () => {
      vi.useFakeTimers();
      try {
        const line = `Syntax error setting breakpoint with condition "n >=" on line 9: Unexpected token ';'`;
        MockMinimalDapClient.stderrOnAttach = [line];
        manager.storeBreakpoints('/absolute/path/to/file.js', [{ line: 9 }, { line: 9, condition: 'n >=' }]);

        const events: DebugProtocol.BreakpointEvent[] = [];
        manager.on('childEvent', (evt: DebugProtocol.Event) => {
          if (evt.event === 'breakpoint') events.push(evt as DebugProtocol.BreakpointEvent);
        });
        const createPromise = manager.createChildSession({ pendingId: 'child-bp-twins', host: 'localhost', port: 9229, parentConfig: {} });
        await vi.advanceTimersByTimeAsync(20000);
        await createPromise;

        const stamped = events.filter((e) => e.body.breakpoint.message === line);
        expect(stamped).toHaveLength(1);
        expect(stamped[0].body.breakpoint.id).toBe(101);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not watch for syntax-error lines for a policy that does not report them on stderr', async () => {
      // The js-debug behaviour flag gates the correlation; a policy without it
      // (python-like child mirroring) must never stamp output text onto records.
      vi.useFakeTimers();
      try {
        const line = `Syntax error setting breakpoint with condition "n >=" on line 9: Unexpected token ';'`;
        MockMinimalDapClient.stderrOnSetBreakpoints = [line];
        MockMinimalDapClient.setBreakpointsResponse = { body: { breakpoints: [{ id: 100, verified: false, line: 9, message: 'Unbound breakpoint' }] } };
        const quiet = new ChildSessionManager({
          policy: { ...JsDebugAdapterPolicy, getDapClientBehavior: () => ({ ...JsDebugAdapterPolicy.getDapClientBehavior(), reportsBreakpointSyntaxErrorsOnStderr: false }) } as unknown as AdapterPolicy,
          host: 'localhost',
          port: 9229,
          getParentStart: () => parentStart
        });
        const createPromise = quiet.createChildSession({ pendingId: 'child-bp-quiet', host: 'localhost', port: 9229, parentConfig: {} });
        await vi.advanceTimersByTimeAsync(20000);
        await createPromise;
        const mirrored = quiet.storeBreakpoints('/absolute/path/to/file.js', [{ line: 9, condition: 'n >=' }]);
        await vi.advanceTimersByTimeAsync(0);
        const resp = await mirrored;
        expect(resp?.body.breakpoints[0].message).toBe('Unbound breakpoint');
      } finally {
        vi.useRealTimers();
      }
    });

    it('synthesizes breakpoint events when pre-stored breakpoints are mirrored during child creation', async () => {
      vi.useFakeTimers();
      try {
        manager.storeBreakpoints('/absolute/path/to/file.js', [{ line: 7 }]);

        const events: DebugProtocol.Event[] = [];
        manager.on('childEvent', (evt: DebugProtocol.Event) => {
          if (evt.event === 'breakpoint') events.push(evt);
        });

        const createPromise = manager.createChildSession({
          pendingId: 'child-bp-configure',
          host: 'localhost',
          port: 9229,
          parentConfig: {}
        });
        await vi.advanceTimersByTimeAsync(20000);
        await createPromise;

        expect(events.length).toBeGreaterThan(0);
        const body = (events[0] as DebugProtocol.BreakpointEvent).body;
        expect(body.reason).toBe('changed');
        expect(body.breakpoint).toMatchObject({
          verified: true,
          line: 7,
          source: { path: '/absolute/path/to/file.js' }
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it('emits no breakpoint events when the mirror response has no breakpoints body', async () => {
      vi.useFakeTimers();
      try {
        MockMinimalDapClient.setBreakpointsResponse = {};

        const createPromise = manager.createChildSession({
          pendingId: 'child-bp-empty',
          host: 'localhost',
          port: 9229,
          parentConfig: {}
        });
        await vi.advanceTimersByTimeAsync(20000);
        await createPromise;

        const events: DebugProtocol.Event[] = [];
        manager.on('childEvent', (evt: DebugProtocol.Event) => {
          if (evt.event === 'breakpoint') events.push(evt);
        });

        manager.storeBreakpoints('/absolute/path/to/file.js', [{ line: 3 }]);
        await vi.advanceTimersByTimeAsync(0);

        expect(events).toHaveLength(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('resolves storeBreakpoints with the child response, and null when no child / mirror fails (issue #500)', async () => {
      // No child yet: stored for replay, resolves null
      await expect(manager.storeBreakpoints('/abs/app.js', [{ line: 1 }])).resolves.toBeNull();

      vi.useFakeTimers();
      try {
        const createPromise = manager.createChildSession({
          pendingId: 'child-bp-return',
          host: 'localhost',
          port: 9229,
          parentConfig: {}
        });
        await vi.advanceTimersByTimeAsync(20000);
        await createPromise;

        // Active child: resolves with the child's setBreakpoints response
        const respPromise = manager.storeBreakpoints('/abs/app.js', [{ line: 42 }]);
        await vi.advanceTimersByTimeAsync(0);
        const resp = await respPromise;
        expect(resp?.body?.breakpoints).toEqual([
          expect.objectContaining({ id: 100, verified: true, line: 42 })
        ]);

        // Mirror failure: resolves null, never rejects
        MockMinimalDapClient.failCommands.set('setBreakpoints', new Error('child died'));
        const failPromise = manager.storeBreakpoints('/abs/app.js', [{ line: 42 }]);
        await vi.advanceTimersByTimeAsync(0);
        await expect(failPromise).resolves.toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it('mirrors and synthesizes verified events for attach-mode parents (issue #500)', async () => {
      parentStart = { request: 'attach', attachArguments: {} };
      vi.useFakeTimers();
      try {
        const createPromise = manager.createChildSession({
          pendingId: 'child-bp-attach',
          host: 'localhost',
          port: 9229,
          parentConfig: { type: 'pwa-node' }
        });
        await vi.advanceTimersByTimeAsync(4000);
        await createPromise;

        const events: DebugProtocol.Event[] = [];
        manager.on('childEvent', (evt: DebugProtocol.Event) => {
          if (evt.event === 'breakpoint') events.push(evt);
        });

        const respPromise = manager.storeBreakpoints('/abs/attach_target.js', [{ line: 11 }]);
        await vi.advanceTimersByTimeAsync(0);
        const resp = await respPromise;

        expect(resp?.body?.breakpoints?.[0]).toMatchObject({ id: 100, verified: true, line: 11 });
        expect(events).toHaveLength(1);
        expect((events[0] as DebugProtocol.BreakpointEvent).body.breakpoint).toMatchObject({
          verified: true,
          line: 11
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it('clears and re-sets on a short no-change echo when forceFreshEcho is set (issue #500)', async () => {
      parentStart = { request: 'attach', attachArguments: {} };
      vi.useFakeTimers();
      try {
        const createPromise = manager.createChildSession({
          pendingId: 'child-bp-fresh-echo',
          host: 'localhost',
          port: 9229,
          parentConfig: { type: 'pwa-node' }
        });
        await vi.advanceTimersByTimeAsync(4000);
        await createPromise;
        const child = manager.getActiveChild() as unknown as MockMinimalDapClient;
        child.requests = [];

        // js-debug answers a no-change re-send with an EMPTY breakpoints
        // array; the clear+reset must then produce a real echo.
        MockMinimalDapClient.setBreakpointsResponses = [
          { body: { breakpoints: [] } } // initial send: short echo
          // clear + re-set fall through to the default (verified) response
        ];

        const respPromise = manager.storeBreakpoints('/abs/attach_target.js', [{ line: 11 }], {
          forceFreshEcho: true
        });
        await vi.advanceTimersByTimeAsync(0);
        const resp = await respPromise;

        const sbCalls = child.requests.filter(r => r.command === 'setBreakpoints');
        expect(sbCalls).toHaveLength(3);
        expect((sbCalls[0].args as { breakpoints: unknown[] }).breakpoints).toHaveLength(1);
        expect((sbCalls[1].args as { breakpoints: unknown[] }).breakpoints).toHaveLength(0);
        expect((sbCalls[2].args as { breakpoints: unknown[] }).breakpoints).toHaveLength(1);
        expect(resp?.body?.breakpoints?.[0]).toMatchObject({ id: 100, verified: true, line: 11 });
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not clear+reset on a short echo without forceFreshEcho, or on a complete echo with it', async () => {
      vi.useFakeTimers();
      try {
        const createPromise = manager.createChildSession({
          pendingId: 'child-bp-no-fresh-echo',
          host: 'localhost',
          port: 9229,
          parentConfig: {}
        });
        await vi.advanceTimersByTimeAsync(20000);
        await createPromise;
        const child = manager.getActiveChild() as unknown as MockMinimalDapClient;

        // Short echo, no flag: returned as-is, single send
        child.requests = [];
        MockMinimalDapClient.setBreakpointsResponses = [{ body: { breakpoints: [] } }];
        const shortPromise = manager.storeBreakpoints('/abs/app.js', [{ line: 5 }]);
        await vi.advanceTimersByTimeAsync(0);
        const shortResp = await shortPromise;
        expect(child.requests.filter(r => r.command === 'setBreakpoints')).toHaveLength(1);
        expect(shortResp?.body?.breakpoints).toHaveLength(0);

        // Complete echo, flag set: no clear+reset round-trip
        child.requests = [];
        const fullPromise = manager.storeBreakpoints('/abs/app.js', [{ line: 5 }], {
          forceFreshEcho: true
        });
        await vi.advanceTimersByTimeAsync(0);
        await fullPromise;
        expect(child.requests.filter(r => r.command === 'setBreakpoints')).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    
    it('tags the adoption connection for the DAP trace (issue #518)', async () => {
      vi.useFakeTimers();
      try {
        const adoption = manager.createChildSession({
          pendingId: 'adopted-target-1',
          host: 'localhost',
          port: 9229,
          parentConfig: {}
        });
        await vi.advanceTimersByTimeAsync(20000);
        expect(await adoption).toBe('adopted');

        const adopted = MockMinimalDapClient.instances.find(
          (c) => c.options?.traceLabel?.startsWith('child:')
        );
        expect(adopted?.options?.traceLabel).toBe('child:adopted-');
      } finally {
        vi.useRealTimers();
      }
    });

    // Every report after the program's own is relayed as a child report before
    // it reaches the manager (the js policy on the root connection, the
    // child-safe policy on every other); one that still arrives is a routing
    // bug, and an ack with nothing attached would park the target forever
    // (issue #501). The manager refuses it by name and leaves its child alone.
    it('refuses a second pending target while a child is active, without touching it (issue #1082)', async () => {
      vi.useFakeTimers();
      try {
        const adoption = manager.createChildSession({
          pendingId: 'first-child',
          host: 'localhost',
          port: 9229,
          parentConfig: {}
        });
        await vi.advanceTimersByTimeAsync(20000);
        expect(await adoption).toBe('adopted');
        const activeChild = manager.getActiveChild();
        const clientCount = MockMinimalDapClient.instances.length;

        await expect(manager.createChildSession({
          pendingId: 'forked-child',
          host: 'localhost',
          port: 9229,
          parentConfig: {}
        })).rejects.toThrow(/forked-child.*child is active.*child reports/);

        expect(MockMinimalDapClient.instances.length).toBe(clientCount);
        expect(manager.getActiveChild()).toBe(activeChild);
        expect(manager.isAdopted('forked-child')).toBe(false);
        expect(manager.getChildTargetState()).toBe('active');
      } finally {
        vi.useRealTimers();
      }
    });

    it('refuses a second pending target while the first is being adopted, and the first still adopts (issue #1082)', async () => {
      vi.useFakeTimers();
      try {
        const first = manager.createChildSession({
          pendingId: 'first-child',
          host: 'localhost',
          port: 9229,
          parentConfig: {}
        });
        const second = manager.createChildSession({
          pendingId: 'forked-child',
          host: 'localhost',
          port: 9229,
          parentConfig: {}
        });
        await expect(second).rejects.toThrow(/forked-child.*being adopted.*child reports/);

        await vi.advanceTimersByTimeAsync(20000);
        expect(await first).toBe('adopted');
        expect(MockMinimalDapClient.instances).toHaveLength(1);
        expect(manager.isAdopted('first-child')).toBe(true);
        expect(manager.isAdopted('forked-child')).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it('ignores duplicate adoption requests for the same pending target', async () => {
      vi.useFakeTimers();
      try {
        const first = manager.createChildSession({
          pendingId: 'dup-target',
          host: 'localhost',
          port: 9229,
          parentConfig: {}
        });
        await vi.advanceTimersByTimeAsync(20000);
        await first;

        expect(manager.isAdopted('dup-target')).toBe(true);

        const second = manager.createChildSession({
          pendingId: 'dup-target',
          host: 'localhost',
          port: 9229,
          parentConfig: {}
        });
        await vi.advanceTimersByTimeAsync(20000);
        await second;

        expect(manager.isAdopted('dup-target')).toBe(true);
        expect((manager as any).childSessions.size).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });

    
    it('should forward child events to parent', async () => {
      vi.useFakeTimers();
      try {
        const childEventSpy = vi.fn();
        manager.on('childEvent', childEventSpy);

        const createPromise = manager.createChildSession({
          pendingId: 'test-1',
          host: 'localhost',
          port: 9229,
          parentConfig: {}
        });
        await vi.advanceTimersByTimeAsync(20000);
        await createPromise;

        const child = manager.getActiveChild();
        if (child) {
          // Simulate child emitting an event. Forwarding for cdp-delivery
          // policies goes through the serialized event chain (issue #295), so
          // it lands a microtask later.
          (child as any).emit('event', { event: 'stopped', body: {} });
          await vi.advanceTimersByTimeAsync(0);

          expect(childEventSpy).toHaveBeenCalledWith({ event: 'stopped', body: {} });
        }
      } finally {
        vi.useRealTimers();
      }
    });
    
  });
  
  describe('Death-aware adoption (issue #248)', () => {
    const config = (pendingId: string) => ({
      pendingId,
      host: 'localhost',
      port: 9229,
      parentConfig: { type: 'pwa-node' }
    });

    beforeEach(() => {
      manager = new ChildSessionManager({
        policy: JsDebugAdapterPolicy,
        host: 'localhost',
        port: 9229
      });
    });

    it('aborts adoption promptly when the child connection closes mid-attach', async () => {
      vi.useFakeTimers();
      try {
        MockMinimalDapClient.hangCommands.add('attach');

        const guarded = manager
          .createChildSession(config('dying-child'))
          .then(() => null, (e: Error) => e);

        // Let adoption progress into the hanging attach request
        await vi.advanceTimersByTimeAsync(100);
        const child = MockMinimalDapClient.lastInstance!;
        expect(child.requests.some(r => r.command === 'attach')).toBe(true);

        child.emit('close');
        await vi.advanceTimersByTimeAsync(0);

        // Settles now — without burning the ~400s retry window
        const err = await guarded;
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toMatch(/closed/i);
        expect(manager.hasActiveChildren()).toBe(false);
        expect(manager.isAdopted('dying-child')).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it('aborts at the step boundary when the child dies while waiting for initialized', async () => {
      vi.useFakeTimers();
      try {
        // initialize responds but the initialized event never arrives; the
        // child then dies. Adoption must reject rather than march the
        // remaining steps against a dead client.
        MockMinimalDapClient.suppressInitialized = true;

        const guarded = manager
          .createChildSession(config('dead-at-init'))
          .then(() => null, (e: Error) => e);

        await vi.advanceTimersByTimeAsync(50);
        const child = MockMinimalDapClient.lastInstance!;
        expect(child.requests.some(r => r.command === 'initialize')).toBe(true);

        child.emit('close');
        await vi.advanceTimersByTimeAsync(0);

        const err = await guarded;
        expect(err).toBeInstanceOf(Error);
        expect(manager.hasActiveChildren()).toBe(false);
        expect(manager.isAdopted('dead-at-init')).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it('fails attach after the total deadline instead of retrying forever', async () => {
      vi.useFakeTimers();
      try {
        MockMinimalDapClient.hangCommands.add('attach');

        const guarded = manager
          .createChildSession(config('deadline-child'))
          .then(() => null, (e: Error) => e);

        await vi.advanceTimersByTimeAsync(100);
        // No close event — the child is alive but never answers attach.
        await vi.advanceTimersByTimeAsync(61000);

        const err = await guarded;
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toMatch(/deadline|Failed to attach/i);
        expect(manager.hasActiveChildren()).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it('rolls back registration and shuts down the child when adoption fails, allowing retry', async () => {
      vi.useFakeTimers();
      try {
        MockMinimalDapClient.failCommands.set('attach', new Error('ECONNREFUSED'));

        const guarded = manager
          .createChildSession(config('retry-target'))
          .then(() => null, (e: Error) => e);
        await vi.advanceTimersByTimeAsync(70000);

        const err = await guarded;
        expect(err).toBeInstanceOf(Error);

        const failedChild = MockMinimalDapClient.lastInstance!;
        expect(failedChild.shutdownCalls.length).toBeGreaterThan(0);
        expect(manager.hasActiveChildren()).toBe(false);
        expect(manager.isAdopted('retry-target')).toBe(false);

        // A retry for the same pending target must be able to succeed
        MockMinimalDapClient.failCommands.clear();
        const retry = manager.createChildSession(config('retry-target'));
        await vi.advanceTimersByTimeAsync(20000);
        await retry;

        expect(manager.hasActiveChildren()).toBe(true);
        expect(manager.isAdopted('retry-target')).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('Python policy (single-session)', () => {
    beforeEach(() => {
      manager = new ChildSessionManager({
        policy: PythonAdapterPolicy,
        host: 'localhost',
        port: 5678
      });
    });
    
    it('should not route commands to children for Python', () => {
      expect(manager.shouldRouteToChild('threads')).toBe(false);
      expect(manager.shouldRouteToChild('pause')).toBe(false);
      expect(manager.shouldRouteToChild('continue')).toBe(false);
    });
    
    it('should not mirror breakpoints for Python', () => {
      const breakpoints: DebugProtocol.SourceBreakpoint[] = [
        { line: 10 }
      ];
      
      manager.storeBreakpoints('/path/to/file.py', breakpoints);

      // Python doesn't mirror breakpoints
      expect((manager as any).storedBreakpoints.size).toBe(0);
    });

    it('synthesizes no breakpoint events for non-mirroring policies', async () => {
      const events: unknown[] = [];
      manager.on('childEvent', (evt: DebugProtocol.Event) => {
        if (evt.event === 'breakpoint') events.push(evt);
      });

      manager.storeBreakpoints('/path/to/file.py', [{ line: 10 }]);
      await new Promise(resolve => setImmediate(resolve));

      expect(events).toHaveLength(0);
    });
  });
  
  describe('Default policy', () => {
    beforeEach(() => {
      manager = new ChildSessionManager({
        policy: DefaultAdapterPolicy,
        host: 'localhost',
        port: 9229
      });
    });
    
    it('should handle default policy with no child sessions', () => {
      expect(manager.hasActiveChildren()).toBe(false);
      expect(manager.getActiveChild()).toBeNull();
      expect(manager.shouldRouteToChild('any-command')).toBe(false);
    });
  });
  
  describe('Shutdown', () => {
    it('should shutdown all child sessions', async () => {
      vi.useFakeTimers();
      try {
        manager = new ChildSessionManager({
          policy: JsDebugAdapterPolicy,
          host: 'localhost',
          port: 9229
        });

        // Create multiple child sessions
        const createPromise = manager.createChildSession({
          pendingId: 'child-1',
          host: 'localhost',
          port: 9229,
          parentConfig: {}
        });
        await vi.advanceTimersByTimeAsync(20000);
        await createPromise;

        expect(manager.hasActiveChildren()).toBe(true);

        await manager.shutdown();

        expect(manager.hasActiveChildren()).toBe(false);
        expect(manager.getActiveChild()).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('CDP function breakpoints (issue #295)', () => {
    class FakeBridge extends EventEmitter {
      attachCalls: unknown[] = [];
      detachCalls = 0;
      syncCalls: DebugProtocol.FunctionBreakpoint[][] = [];
      armed = false;
      holdMs = 0;
      transform: ((evt: DebugProtocol.Event) => DebugProtocol.Event) | null = null;

      /** When set, attachToChild waits for it (models a slow requestCDPProxy). */
      attachGate: Promise<void> | null = null;

      async attachToChild(child: unknown): Promise<void> {
        this.attachCalls.push(child);
        if (this.attachGate) {
          await this.attachGate;
        }
      }

      detach(): void {
        this.detachCalls++;
      }

      /** Releases asked of the bridge, and a gate a test can hold one behind (issue #1212). */
      releaseCalls = 0;
      releaseGate: Promise<void> | null = null;
      async release(): Promise<void> {
        this.releaseCalls++;
        if (this.releaseGate) {
          await this.releaseGate;
        }
      }

      /** How often the manager said the target was sent a logpoint (issue #1212). */
      logpointNotes = 0;
      noteLogpoints(): void {
        this.logpointNotes++;
      }

      hasArmedOrPending(): boolean {
        return this.armed;
      }

      async sync(bps: DebugProtocol.FunctionBreakpoint[]): Promise<{ breakpoints: DebugProtocol.Breakpoint[] }> {
        this.syncCalls.push(bps);
        return { breakpoints: bps.map((_, i) => ({ id: 1_000_000 + i, verified: true })) };
      }

      async processStoppedEvent(evt: DebugProtocol.Event): Promise<DebugProtocol.Event> {
        if (this.holdMs) {
          await new Promise((r) => setTimeout(r, this.holdMs));
        }
        return this.transform ? this.transform(evt) : evt;
      }
    }

    let bridge: FakeBridge;
    let factoryCalls: number;

    function makeManager(policy: AdapterPolicy): ChildSessionManager {
      return new ChildSessionManager({
        policy,
        host: 'localhost',
        port: 9229,
        cdpBridgeFactory: () => {
          factoryCalls++;
          return bridge as never;
        }
      });
    }

    async function adopt(mgr: ChildSessionManager): Promise<MockMinimalDapClient> {
      vi.useFakeTimers();
      try {
        const childCreatedSpy = vi.fn();
        mgr.on('childCreated', childCreatedSpy);
        const createPromise = mgr.createChildSession({
          pendingId: 'cdp-child',
          host: 'localhost',
          port: 9229,
          parentConfig: { type: 'pwa-node' }
        });
        await vi.advanceTimersByTimeAsync(20000);
        await createPromise;
        return childCreatedSpy.mock.calls[0][1] as MockMinimalDapClient;
      } finally {
        vi.useRealTimers();
      }
    }

    beforeEach(() => {
      bridge = new FakeBridge();
      factoryCalls = 0;
    });

    it('creates the bridge only for cdp-delivery policies', () => {
      makeManager(PythonAdapterPolicy);
      expect(factoryCalls).toBe(0);
      makeManager(JsDebugAdapterPolicy);
      expect(factoryCalls).toBe(1);
    });

    it('syncFunctionBreakpoints delegates to the bridge', async () => {
      const mgr = makeManager(JsDebugAdapterPolicy);
      const body = await mgr.syncFunctionBreakpoints([{ name: 'greet' }]);
      expect(bridge.syncCalls).toEqual([[{ name: 'greet' }]]);
      expect(body.breakpoints[0]).toMatchObject({ id: 1_000_000, verified: true });
    });

    it('syncFunctionBreakpoints without a bridge returns an all-pending body', async () => {
      const mgr = makeManager(PythonAdapterPolicy);
      const body = await mgr.syncFunctionBreakpoints([{ name: 'a' }, { name: 'b' }]);
      expect(body.breakpoints).toHaveLength(2);
      expect(body.breakpoints.every((bp) => bp.verified === false)).toBe(true);
    });

    it('attaches the bridge to the child during adoption', async () => {
      const mgr = makeManager(JsDebugAdapterPolicy);
      const child = await adopt(mgr);
      expect(bridge.attachCalls).toEqual([child]);
    });

    it('skips the entry-stop wait when the child already reported a stop during adoption (issue #295)', async () => {
      MockMinimalDapClient.emitStoppedAfterAttach = true;
      const mgr = makeManager(JsDebugAdapterPolicy);
      vi.useFakeTimers();
      try {
        const createPromise = mgr.createChildSession({
          pendingId: 'cdp-early-stop',
          host: 'localhost',
          port: 9229,
          parentConfig: { type: 'pwa-node' }
        });
        await vi.advanceTimersByTimeAsync(40000);
        await createPromise;
      } finally {
        vi.useRealTimers();
      }
      // The stop arrived while earlier adoption steps ran; ensureChildStopped
      // must not fall back to the threads + pause path against a paused target
      const child = MockMinimalDapClient.lastInstance!;
      expect(child.requests.map((r) => r.command)).not.toContain('pause');
    });

    it('keeps skipping the entry pause with stopOnEntry false when no function breakpoints are pending', async () => {
      bridge.armed = false;
      const mgr = new ChildSessionManager({
        policy: JsDebugAdapterPolicy, host: 'localhost', port: 9229,
        cdpBridgeFactory: () => bridge as unknown as CdpFunctionBreakpointBridge,
        getParentStart: () => ({ request: 'launch', stopOnEntry: false })
      });
      vi.useFakeTimers();
      try {
        const createPromise = mgr.createChildSession({
          pendingId: 'cdp-no-entry-pause',
          host: 'localhost',
          port: 9229,
          parentConfig: { type: 'pwa-node' }
        });
        await vi.advanceTimersByTimeAsync(40000);
        await createPromise;
      } finally {
        vi.useRealTimers();
      }
      const child = MockMinimalDapClient.lastInstance!;
      expect(child.requests.map((r) => r.command)).not.toContain('pause');
    });

    it("beforeRelease() has the bridge take the proxy's things out of the program, and waits for it (issue #1212)", async () => {
      // The root client awaits this ahead of a disconnect that leaves the
      // program running: after that disconnect the target's CDP socket is gone.
      const mgr = makeManager(JsDebugAdapterPolicy);
      await adopt(mgr);
      let open!: () => void;
      bridge.releaseGate = new Promise<void>((resolve) => { open = resolve; });

      let released = false;
      const releasing = mgr.beforeRelease().then(() => { released = true; });
      await new Promise((resolve) => setImmediate(resolve));
      expect(bridge.releaseCalls).toBe(1);
      expect(released).toBe(false);

      open();
      await releasing;
      expect(released).toBe(true);
      // The socket is not closed by it.
      expect(bridge.detachCalls).toBe(0);
    });

    it("tells the bridge when the program's target is sent a logpoint, in the form it travels in (issue #1212)", async () => {
      // A target that holds a logpoint is the one to tell when its logpoints cannot be delivered.
      const mgr = makeManager(JsDebugAdapterPolicy);
      await adopt(mgr);

      mgr.storeBreakpoints('/absolute/path/to/file.js', [{ line: 9 }, { line: 15, condition: 'n > 1' }]);
      expect(bridge.logpointNotes).toBe(0);

      // On the wire the logMessage is gone: the condition is the compiled logpoint.
      mgr.storeBreakpoints('/absolute/path/to/file.js', [
        { line: 9, condition: `(() => { ${JS_LOGPOINT_BINDING}('n'); return false; })()` }
      ]);
      expect(bridge.logpointNotes).toBeGreaterThan(0);
    });

    it('routes stopped events through the bridge and preserves order around a held stop', async () => {
      const mgr = makeManager(JsDebugAdapterPolicy);
      const child = await adopt(mgr);

      bridge.armed = true;
      bridge.holdMs = 25;
      bridge.transform = (evt) => ({
        ...evt,
        body: { ...(evt.body as object), reason: 'function breakpoint' }
      });

      const forwarded: DebugProtocol.Event[] = [];
      mgr.on('childEvent', (evt: DebugProtocol.Event) => forwarded.push(evt));

      (child as unknown as EventEmitter).emit('event', { event: 'stopped', body: { reason: 'breakpoint' } });
      (child as unknown as EventEmitter).emit('event', { event: 'output', body: { output: 'later' } });

      await new Promise((r) => setTimeout(r, 80));
      expect(forwarded.map((e) => e.event)).toEqual(['stopped', 'output']);
      expect((forwarded[0].body as { reason: string }).reason).toBe('function breakpoint');
    });

    it('forwards non-stopped events without consulting the bridge when nothing is armed', async () => {
      const mgr = makeManager(JsDebugAdapterPolicy);
      const child = await adopt(mgr);
      bridge.armed = false;
      bridge.transform = () => {
        throw new Error('must not be called');
      };
      const forwarded: DebugProtocol.Event[] = [];
      mgr.on('childEvent', (evt: DebugProtocol.Event) => forwarded.push(evt));
      (child as unknown as EventEmitter).emit('event', { event: 'stopped', body: { reason: 'step' } });
      await new Promise((r) => setTimeout(r, 10));
      expect(forwarded).toHaveLength(1);
      expect((forwarded[0].body as { reason: string }).reason).toBe('step');
    });

    it('bypasses the bridge for entry and step stops when nothing is armed', async () => {
      const mgr = makeManager(JsDebugAdapterPolicy);
      const child = await adopt(mgr);
      bridge.armed = false;
      const seen: string[] = [];
      bridge.transform = (evt) => {
        seen.push((evt.body as { reason: string }).reason);
        return evt;
      };
      const forwarded: DebugProtocol.Event[] = [];
      mgr.on('childEvent', (evt: DebugProtocol.Event) => forwarded.push(evt));
      (child as unknown as EventEmitter).emit('event', { event: 'stopped', body: { reason: 'entry' } });
      (child as unknown as EventEmitter).emit('event', { event: 'stopped', body: { reason: 'step' } });
      await new Promise((r) => setTimeout(r, 10));
      expect(seen).toEqual([]);
      expect(forwarded.map((e) => (e.body as { reason: string }).reason)).toEqual(['entry', 'step']);
    });

    it('re-emits bridge breakpointEvents as childEvents', async () => {
      const mgr = makeManager(JsDebugAdapterPolicy);
      const forwarded: DebugProtocol.Event[] = [];
      mgr.on('childEvent', (evt: DebugProtocol.Event) => forwarded.push(evt));
      const bpEvent = { seq: 0, type: 'event', event: 'breakpoint', body: { reason: 'changed', breakpoint: { id: 1_000_001, verified: true } } };
      bridge.emit('breakpointEvent', bpEvent);
      expect(forwarded).toEqual([bpEvent]);
    });

    it('keeps a logpoint delivery behind child events the chain is still holding (issue #850)', async () => {
      const mgr = makeManager(JsDebugAdapterPolicy);
      const child = await adopt(mgr);
      bridge.armed = true;
      bridge.holdMs = 25;
      const forwarded: DebugProtocol.Event[] = [];
      mgr.on('childEvent', (evt: DebugProtocol.Event) => forwarded.push(evt));

      (child as unknown as EventEmitter).emit('event', { event: 'output', body: { category: 'stdout', output: 'before' } });
      (child as unknown as EventEmitter).emit('event', { event: 'stopped', body: { reason: 'breakpoint' } });
      bridge.emit('outputEvent', { seq: 0, type: 'event', event: 'output', body: { category: 'console', output: 'LP' } });

      await new Promise((r) => setTimeout(r, 80));
      expect(forwarded.map((e) => `${e.event}:${(e.body as { output?: string; reason?: string }).output ?? (e.body as { reason?: string }).reason}`))
        .toEqual(['output:before', 'stopped:breakpoint', 'output:LP']);
    });

    it('re-emits bridge outputEvents (logpoint deliveries, issue #850) as childEvents', async () => {
      const mgr = makeManager(JsDebugAdapterPolicy);
      const forwarded: DebugProtocol.Event[] = [];
      mgr.on('childEvent', (evt: DebugProtocol.Event) => forwarded.push(evt));
      const outputEvent = { seq: 0, type: 'event', event: 'output', body: { category: 'console', output: 'n=1' } };
      bridge.emit('outputEvent', outputEvent);
      await new Promise((r) => setTimeout(r, 0)); // delivered through the child event chain
      expect(forwarded).toEqual([outputEvent]);
    });

    it('holds a child stop that lands before the bridge attach settles, even with nothing armed (issue #850)', async () => {
      // A forced entry stop exists so the logpoint binding is installed
      // before the SessionManager auto-continues; it must not overtake the
      // bridge attach that installs it.
      MockMinimalDapClient.emitStoppedAfterAttach = true;
      bridge.armed = false;
      let openGate!: () => void;
      bridge.attachGate = new Promise<void>((resolve) => { openGate = resolve; });
      const mgr = makeManager(JsDebugAdapterPolicy);
      const forwarded: DebugProtocol.Event[] = [];
      mgr.on('childEvent', (evt: DebugProtocol.Event) => forwarded.push(evt));
      vi.useFakeTimers();
      try {
        const createPromise = mgr.createChildSession({
          pendingId: 'cdp-held-stop',
          host: 'localhost',
          port: 9229,
          parentConfig: { type: 'pwa-node' }
        });
        // handlePostAttachInit may wait its full 3 s for a post-attach
        // 'initialized' before the bridge attach step is reached
        await vi.advanceTimersByTimeAsync(10000);
        expect(bridge.attachCalls).toHaveLength(1);
        expect(forwarded.map((e) => e.event)).not.toContain('stopped');

        openGate();
        await vi.advanceTimersByTimeAsync(40000);
        await createPromise;
        expect(forwarded.map((e) => e.event)).toContain('stopped');
      } finally {
        vi.useRealTimers();
      }
    });

    it('releases held events when adoption fails before the bridge attach', async () => {
      MockMinimalDapClient.failCommands.set('attach', new Error('attach refused'));
      bridge.armed = false;
      const mgr = makeManager(JsDebugAdapterPolicy);
      const forwarded: DebugProtocol.Event[] = [];
      mgr.on('childEvent', (evt: DebugProtocol.Event) => forwarded.push(evt));
      vi.useFakeTimers();
      try {
        const createPromise = mgr.createChildSession({
          pendingId: 'cdp-failed-adoption',
          host: 'localhost',
          port: 9229,
          parentConfig: { type: 'pwa-node' }
        });
        await vi.advanceTimersByTimeAsync(40000);
        await expect(createPromise).rejects.toThrow();
        const child = MockMinimalDapClient.lastInstance!;
        (child as unknown as EventEmitter).emit('event', { event: 'output', body: { output: 'after failure' } });
        await vi.advanceTimersByTimeAsync(10);
        expect(forwarded.map((e) => e.event)).toContain('output');
      } finally {
        vi.useRealTimers();
      }
    });

    it('detaches the bridge on child close and on shutdown', async () => {
      const mgr = makeManager(JsDebugAdapterPolicy);
      const child = await adopt(mgr);
      (child as unknown as EventEmitter).emit('close');
      expect(bridge.detachCalls).toBe(1);
      await mgr.shutdown();
      expect(bridge.detachCalls).toBe(2);
    });
  });

  /**
   * The proxy's own stepper for the program's target (issue #1130): js-debug's
   * is kept off, and a session that asked for `smartStep` has its steps served
   * over the target's CDP socket, the one the function-breakpoint bridge
   * opens. The stepper and the bridge are the real ones here; the socket is
   * the fake below, handed in through `cdpClientFactory`, and the test plays
   * V8 (the socket's events) and js-debug (the child's DAP events).
   */
  describe('the proxy stepper of the program target (issue #1130)', () => {
    class FakeCdpClient extends EventEmitter {
      readonly sent: string[] = [];
      /** Results by method; any other command is answered `{}`. */
      answers: Record<string, unknown> = {};
      private open = false;

      async connect(): Promise<void> {
        this.open = true;
      }

      async send(method: string): Promise<unknown> {
        this.sent.push(method);
        return this.answers[method] ?? {};
      }

      isConnected(): boolean {
        return this.open;
      }

      dispose(): void {
        this.open = false;
      }

      /** V8 pauses, as CDP reports it: in `fn` (default `f`), which `f` called when it is another. */
      paused(pause: { reason: string; line: number; fn?: string; hitBreakpoints?: string[] }): void {
        const frame = (functionName: string, lineNumber: number) =>
          ({ functionName, location: { scriptId: '1', lineNumber, columnNumber: 0 } });
        this.emit('cdp-event', 'Debugger.paused', {
          reason: pause.reason,
          ...(pause.hitBreakpoints ? { hitBreakpoints: pause.hitBreakpoints } : {}),
          callFrames: pause.fn ? [frame(pause.fn, pause.line), frame('f', 1)] : [frame('f', pause.line)]
        });
      }

      resumed(): void {
        this.emit('cdp-event', 'Debugger.resumed', {});
      }
    }

    const STEP = { threadId: 1 };
    const dapEvent = (event: string, body: Record<string, unknown>): DebugProtocol.Event => ({ seq: 0, type: 'event', event, body });
    /** js-debug's sessions and CDP bridge, with an adapter that does its own stepping. */
    const ownStepperPolicy: AdapterPolicy = {
      ...JsDebugAdapterPolicy,
      getDapClientBehavior: () => ({ ...JsDebugAdapterPolicy.getDapClientBehavior(), stepsThroughSkippedCode: undefined })
    };
    let cdpClients: FakeCdpClient[];

    function makeManager(policy: AdapterPolicy = JsDebugAdapterPolicy): ChildSessionManager {
      return new ChildSessionManager({
        policy,
        host: 'localhost',
        port: 9229,
        cdpClientFactory: () => {
          const cdp = new FakeCdpClient();
          cdpClients.push(cdp);
          return cdp as unknown as CdpProxyClient;
        }
      });
    }

    /** Adopt the program's target: its CDP socket is open when this returns. */
    async function adoptTarget(mgr: ChildSessionManager): Promise<{ child: MockMinimalDapClient; cdp: FakeCdpClient }> {
      vi.useFakeTimers();
      try {
        const adoption = mgr.createChildSession({
          pendingId: 'stepper-target',
          host: 'localhost',
          port: 9229,
          parentConfig: { type: 'pwa-node' }
        });
        await vi.advanceTimersByTimeAsync(20000);
        await adoption;
      } finally {
        vi.useRealTimers();
      }
      return { child: MockMinimalDapClient.lastInstance!, cdp: cdpClients[cdpClients.length - 1] };
    }

    /**
     * A session that chose to step through skipped code, its target adopted
     * and paused in program code. `forwarded` is what the parent connection is
     * handed from here on.
     */
    async function steppingTarget(): Promise<{
      mgr: ChildSessionManager;
      child: MockMinimalDapClient;
      cdp: FakeCdpClient;
      forwarded: DebugProtocol.Event[];
    }> {
      const mgr = makeManager();
      // The start request comes before the target exists.
      mgr.setStepThroughSkippedCode(true);
      const { child, cdp } = await adoptTarget(mgr);
      const forwarded: DebugProtocol.Event[] = [];
      mgr.on('childEvent', (evt: DebugProtocol.Event) => forwarded.push(evt));
      cdp.paused({ reason: 'other', line: 1 });
      return { mgr, child, cdp, forwarded };
    }

    beforeEach(() => {
      cdpClients = [];
      MockMinimalDapClient.cdpProxyResponse = { body: { host: '127.0.0.1', port: 9333, path: '/cdp-of-the-target' } };
      // js-debug's frame for a pause, unmarked: program code.
      MockMinimalDapClient.stackTraceResponse = { success: true, body: { stackFrames: [{ id: 1, name: 'f', line: 3, column: 1 }] } };
    });

    it('binds a pending function before forwarding an entry stop that precedes CDP attachment', async () => {
      // js-debug 1.151 can report the entry stop while requestCDPProxy is
      // connecting. Replay the CDP pause only when Debugger.enable runs,
      // after the DAP stop has already reached the child-session listener.
      MockMinimalDapClient.emitStoppedAfterAttach = true;
      MockMinimalDapClient.emitInitializedSyncOn.add('attach');
      let finishConnect!: () => void;
      const connecting = new Promise<void>((resolve) => { finishConnect = resolve; });
      const cdp = new FakeCdpClient();
      cdp.answers = {
        'Debugger.evaluateOnCallFrame': { result: { type: 'function', objectId: 'work-object' } },
        'Debugger.setBreakpointOnFunctionCall': { breakpointId: 'fn:work' }
      };
      const connect = cdp.connect.bind(cdp);
      vi.spyOn(cdp, 'connect').mockImplementation(async () => {
        await connecting;
        await connect();
      });
      const send = cdp.send.bind(cdp);
      vi.spyOn(cdp, 'send').mockImplementation(async (method) => {
        if (method === 'Debugger.enable') {
          cdp.emit('cdp-event', 'Debugger.paused', {
            reason: 'other',
            hitBreakpoints: ['entry-breakpoint'],
            callFrames: [{
              callFrameId: 'entry-frame',
              functionName: '',
              location: { scriptId: '1', lineNumber: 9, columnNumber: 0 }
            }]
          });
        }
        return send(method);
      });
      const mgr = new ChildSessionManager({
        policy: JsDebugAdapterPolicy, host: '127.0.0.1', port: 9229,
        cdpClientFactory: () => cdp as unknown as CdpProxyClient,
        getParentStart: () => ({ request: 'launch', stopOnEntry: true })
      });
      const forwarded: DebugProtocol.Event[] = [];
      mgr.on('childEvent', (evt: DebugProtocol.Event) => forwarded.push(evt));
      const pending = await mgr.syncFunctionBreakpoints([{ name: 'work' }]);
      expect(pending.breakpoints[0].verified).toBe(false);
      vi.useFakeTimers();
      try {
        const adoption = mgr.createChildSession({
          pendingId: 'early-entry', host: '127.0.0.1', port: 9229,
          parentConfig: { type: 'pwa-node' }
        });
        await vi.advanceTimersByTimeAsync(100);
        expect(cdp.connect).toHaveBeenCalledOnce();
        expect(forwarded.filter((evt) => evt.event === 'stopped')).toEqual([]);

        finishConnect();
        await vi.advanceTimersByTimeAsync(100);
        await adoption;
        await mgr.flushEvents();
        const stops = forwarded.filter((evt) => evt.event === 'stopped');
        expect(stops).toHaveLength(1);
        const body = stops[0].body as DebugProtocol.StoppedEvent['body'];
        expect(body.reason).toBe('entry');
        expect(body.text).toBeUndefined();
        expect(cdp.sent).toContain('Debugger.setBreakpointOnFunctionCall');
        const boundIndex = forwarded.findIndex((evt) => evt.event === 'breakpoint' && evt.body?.breakpoint?.verified);
        expect(boundIndex).toBeGreaterThanOrEqual(0);
        expect(boundIndex).toBeLessThan(forwarded.indexOf(stops[0]));
        const commands = MockMinimalDapClient.lastInstance!.requests.map((request) => request.command);
        expect(commands).not.toContain('pause');
        expect(commands).not.toContain('continue');
        expect(cdp.sent).not.toContain('Debugger.resume');
        expect(cdp.sent.some((method) => method.startsWith('Debugger.step'))).toBe(false);
      } finally {
        finishConnect();
        await mgr.shutdown();
        vi.useRealTimers();
      }
    });

    it("serves the target's steps over the CDP socket the bridge opens, once the session chose to step through skipped code", async () => {
      const mgr = makeManager();
      // A stepper from the start, not asked for yet.
      expect(mgr.isSteppingThroughSkippedCode()).toBe(false);
      mgr.setStepThroughSkippedCode(true);
      expect(mgr.isSteppingThroughSkippedCode()).toBe(true);

      const { child, cdp } = await adoptTarget(mgr);
      // One CDP socket per target: the bridge's, and the stepper listens on it too.
      expect(cdpClients).toHaveLength(1);
      expect(cdp.listenerCount('cdp-event')).toBe(2);
      // Running, there is nothing to step from: the request is the adapter's.
      expect(mgr.stepRequest('next', STEP)).toBeNull();

      cdp.paused({ reason: 'other', line: 1 });
      const stepped = mgr.stepRequest('next', STEP);

      expect(stepped).not.toBeNull();
      await expect(stepped).resolves.toMatchObject({ type: 'response', command: 'next', success: true });
      // One engine step over the CDP socket; js-debug is never sent the `next`.
      expect(cdp.sent).toContain('Debugger.stepOver');
      expect(child.requests.map((r) => r.command)).not.toContain('next');
      // Not a step: the adapter's as it is.
      expect(mgr.stepRequest('evaluate', { expression: 'x' })).toBeNull();
    });

    it("leaves the steps to js-debug until the session asks, and again when it stops asking", async () => {
      const mgr = makeManager();
      const { cdp } = await adoptTarget(mgr);
      cdp.paused({ reason: 'other', line: 1 });

      // Never asked: plain steps.
      expect(mgr.stepRequest('next', STEP)).toBeNull();
      expect(cdp.sent).not.toContain('Debugger.stepOver');

      mgr.setStepThroughSkippedCode(true);
      await mgr.stepRequest('next', STEP);
      expect(cdp.sent).toContain('Debugger.stepOver');

      mgr.setStepThroughSkippedCode(false);
      expect(mgr.isSteppingThroughSkippedCode()).toBe(false);
      expect(mgr.stepRequest('next', STEP)).toBeNull();
    });

    it('builds no stepper for a policy whose adapter does its own stepping', async () => {
      // No child sessions of this kind at all (Python): nothing to ask, nothing to serve.
      const python = makeManager(PythonAdapterPolicy);
      python.setStepThroughSkippedCode(true);
      expect(python.isSteppingThroughSkippedCode()).toBeUndefined();
      expect(python.stepRequest('next', STEP)).toBeNull();
      await expect(python.beforeChildRequest('continue')).resolves.toBeUndefined();

      // js-debug's sessions and bridge without the pin: the socket is the bridge's alone.
      const ownStepper = makeManager(ownStepperPolicy);
      ownStepper.setStepThroughSkippedCode(true);
      const { cdp } = await adoptTarget(ownStepper);
      cdp.paused({ reason: 'other', line: 1 });
      expect(cdp.listenerCount('cdp-event')).toBe(1);
      expect(ownStepper.isSteppingThroughSkippedCode()).toBeUndefined();
      expect(ownStepper.stepRequest('next', STEP)).toBeNull();
    });

    it("withholds the target's stopped and continued events while a step is in flight, and reports one stopped for the step", async () => {
      const { mgr, child, cdp, forwarded } = await steppingTarget();
      await mgr.stepRequest('next', STEP);

      // V8 resumes and lands on the next line; js-debug reports both, the
      // landing as a pause it did not ask for.
      cdp.resumed();
      child.emit('event', dapEvent('continued', { threadId: 1, allThreadsContinued: false }));
      cdp.paused({ reason: 'step', line: 2 });
      child.emit('event', dapEvent('stopped', { reason: 'pause', description: 'Paused on debugger statement', threadId: 1 }));
      await vi.waitFor(() => expect(forwarded).not.toHaveLength(0));
      await mgr.flushEvents();

      // One `stopped`, the stepper's; nothing of js-debug's.
      expect(forwarded).toEqual([
        expect.objectContaining({ event: 'stopped', body: expect.objectContaining({ reason: 'step', threadId: 1 }) })
      ]);

      // With no step in flight the target's events are forwarded as they are.
      forwarded.length = 0;
      const resumed = dapEvent('continued', { threadId: 1, allThreadsContinued: true });
      const breakpointStop = dapEvent('stopped', { reason: 'breakpoint', threadId: 1, hitBreakpointIds: [4] });
      child.emit('event', resumed);
      child.emit('event', breakpointStop);
      await mgr.flushEvents();
      expect(forwarded).toEqual([resumed, breakpointStop]);
    });

    it.each(['exited', 'terminated', 'transportLost', 'close'])('discards private target events at %s', async end => {
      const { mgr, child, forwarded } = await steppingTarget();
      const lost = vi.fn();
      mgr.on('targetLost', lost);
      await mgr.stepRequest('next', STEP);
      const resume = dapEvent('continued', { threadId: 1 });
      const stop = dapEvent('stopped', { reason: 'breakpoint', threadId: 1 });
      child.emit('event', resume);
      child.emit('event', stop);
      const terminal = end === 'exited' || end === 'terminated';
      if (terminal) child.emit('event', dapEvent(end, {}));
      else child.emit(end);
      await mgr.flushEvents();
      expect(forwarded).toEqual(terminal ? [dapEvent(end, {})] : []);
      expect(lost.mock.calls).toEqual(terminal ? [] : [[child]]);
      expect(mgr.stepRequest('next', STEP)).toBeNull();
    });

    it('drains released events through the bridge before a replacement step writes', async () => {
      const { mgr, child, forwarded, cdp } = await steppingTarget();
      await mgr.stepRequest('next', STEP);
      const batch = [
        dapEvent('continued', { threadId: 1 }),
        dapEvent('stopped', { reason: 'breakpoint', threadId: 1 }),
        dapEvent('continued', { threadId: 1 }),
        dapEvent('stopped', { reason: 'exception', threadId: 1 })
      ];
      for (const evt of batch) {
        if (evt.event === 'continued') cdp.resumed();
        else cdp.paused({ reason: 'other', line: 2 });
        child.emit('event', evt);
      }
      let atWrite: DebugProtocol.Event[] = [];
      await mgr.stepRequest('stepIn', STEP, () => { atWrite = [...forwarded]; });
      expect(atWrite).toEqual([expect.objectContaining({ event: 'proxyStepWalkEnded' }), batch[3]]);
    });

    it('a request that resumes the target ends a step in flight; any other request leaves it', async () => {
      const { mgr, child, forwarded, cdp } = await steppingTarget();
      await mgr.stepRequest('next', STEP);

      await mgr.beforeChildRequest('threads');
      cdp.resumed();
      cdp.paused({ reason: 'step', line: 2 });
      const resume = dapEvent('continued', { threadId: 1 });
      child.emit('event', resume);
      child.emit('event', dapEvent('stopped', { reason: 'pause', threadId: 1 }));
      await mgr.flushEvents();
      // Still the step's: withheld.
      expect(forwarded).toEqual([]);

      await mgr.beforeChildRequest('continue');
      expect(forwarded).toEqual([expect.objectContaining({ event: 'proxyStepWalkEnded' }), dapEvent('stopped', { reason: 'pause', threadId: 1 })]);
      const breakpointStop = dapEvent('stopped', { reason: 'breakpoint', threadId: 1, hitBreakpointIds: [4] });
      child.emit('event', breakpointStop);
      await mgr.flushEvents();
      expect(forwarded).toEqual([expect.objectContaining({ event: 'proxyStepWalkEnded' }), dapEvent('stopped', { reason: 'pause', threadId: 1 }), breakpointStop]);
    });

    it("hands the stepper's own report to the function-breakpoint bridge like any stop of the target", async () => {
      const { mgr, child, cdp, forwarded } = await steppingTarget();
      cdp.answers = {
        'Runtime.evaluate': { result: { type: 'function', objectId: 'greet-object' } },
        'Debugger.setBreakpointOnFunctionCall': { breakpointId: 'fn-call:1' }
      };
      const { breakpoints: [armed] } = await mgr.syncFunctionBreakpoints([{ name: 'greet' }]);
      expect(armed).toMatchObject({ verified: true });
      await mgr.stepRequest('next', STEP);

      // The step runs into the armed function: V8 pauses on the bridge's
      // breakpoint, which js-debug reports as a breakpoint that names none.
      // The step ends there, and the stop the stepper hands on is that one.
      cdp.resumed();
      cdp.paused({ reason: 'other', line: 10, fn: 'greet', hitBreakpoints: ['fn-call:1'] });
      child.emit('event', dapEvent('stopped', { reason: 'breakpoint', threadId: 1, hitBreakpointIds: [] }));
      await vi.waitFor(() => expect(forwarded).not.toHaveLength(0));
      await mgr.flushEvents();

      // Through the bridge: named as the function breakpoint it is.
      expect(forwarded).toHaveLength(1);
      expect(forwarded[0]).toMatchObject({
        event: 'stopped',
        body: { reason: 'function breakpoint', threadId: 1, hitBreakpointIds: [armed.id] }
      });
    });

    it("takes the stepper off the target's CDP socket when the target's connection closes", async () => {
      const { mgr, child, cdp } = await steppingTarget();
      expect(cdp.listenerCount('cdp-event')).toBe(2);

      child.emit('close');

      // The bridge's listener and the stepper's are both gone.
      expect(cdp.listenerCount('cdp-event')).toBe(0);
      expect(mgr.stepRequest('next', STEP)).toBeNull();
    });

    it("takes the stepper off the target's CDP socket on shutdown", async () => {
      const { mgr, cdp } = await steppingTarget();
      expect(cdp.listenerCount('cdp-event')).toBe(2);

      await mgr.shutdown();

      expect(cdp.listenerCount('cdp-event')).toBe(0);
      expect(mgr.stepRequest('next', STEP)).toBeNull();
    });
  });

  describe('adoption edges and the child-safe policy (coverage sprint)', () => {
    const childConfig = {
      pendingId: 'edge-pending-1',
      host: 'localhost',
      port: 9229,
      parentConfig: { type: 'pwa-node' }
    };

    async function createChild(mgr: ChildSessionManager): Promise<void> {
      vi.useFakeTimers();
      try {
        const promise = mgr.createChildSession(childConfig);
        await vi.advanceTimersByTimeAsync(20000);
        await promise;
      } finally {
        vi.useRealTimers();
      }
    }

    it('hands the program target a policy that never adopts in-session and reads forks as child reports', async () => {
      const baseHandle = vi.fn(async (req: DebugProtocol.Request) =>
        req.command === 'startDebugging' ? { handled: true, wouldSpawn: true } : { handled: false }
      );
      const basePolicy: AdapterPolicy = {
        ...JsDebugAdapterPolicy,
        getDapClientBehavior: () => ({
          ...JsDebugAdapterPolicy.getDapClientBehavior(),
          handleReverseRequest: baseHandle as never
        })
      };
      const mgr = new ChildSessionManager({ policy: basePolicy, host: 'localhost', port: 9229 });
      await createChild(mgr);

      const childPolicy = MockMinimalDapClient.lastInstance!.policy!;
      expect(childPolicy.supportsReverseStartDebugging).toBe(false);
      expect(childPolicy.childSessionStrategy).toBe('none');
      expect(childPolicy.childAdoption).toBe(JsDebugAdapterPolicy.childAdoption);

      const behavior = childPolicy.getDapClientBehavior();
      expect(behavior.mirrorBreakpointsToChild).toBe(false);
      expect(behavior.pauseAfterChildAttach).toBe(false);
      expect(behavior.childRoutedCommands?.size).toBe(0);

      // A startDebugging that names no pending target is not a report: the
      // base handler runs, and whatever it would adopt is stopped here.
      const spawnResult = await behavior.handleReverseRequest!(
        { seq: 1, type: 'request', command: 'startDebugging' } as never,
        {} as never
      );
      expect(spawnResult).toEqual({ handled: true });
      expect(baseHandle).toHaveBeenCalledTimes(1);

      // A fork's report is read through the tree contract, never acked here (issue #1082).
      const forkResult = await forwardStartDebugging(MockMinimalDapClient.lastInstance!, { __pendingTargetId: 'fork-1', name: 'child.js [7]' });
      expect(forkResult).toEqual({ handled: true, childReport: { targetId: 'fork-1', name: 'child.js [7]', configuration: { __pendingTargetId: 'fork-1', name: 'child.js [7]' } } });
      expect(baseHandle).toHaveBeenCalledTimes(1);

      // Unhandled reverse requests pass through untouched
      const passthrough = await behavior.handleReverseRequest!(
        { seq: 2, type: 'request', command: 'somethingElse' } as never,
        {} as never
      );
      expect(passthrough).toEqual({ handled: false });

      await mgr.shutdown();
    });

    it("relays a fork reported on the program target's connection as a child report with that connection (issue #1082)", async () => {
      const mgr = new ChildSessionManager({ policy: JsDebugAdapterPolicy, host: 'localhost', port: 9229 });
      await createChild(mgr);

      // js-debug delivers fork startDebugging requests on the ADOPTED
      // CHILD's connection: the manager hands the held request up, naming
      // the connection it must be answered on, and never releases it itself.
      const forkParent = MockMinimalDapClient.lastInstance!;
      const relayed = vi.fn();
      mgr.on('childReport', relayed);
      const request = { seq: 7, type: 'request', command: 'startDebugging', arguments: { configuration: { __pendingTargetId: 'fork-1' } } };
      const report = { targetId: 'fork-1', name: 'child.js [7]', configuration: { __pendingTargetId: 'fork-1' } };

      forkParent.emit('child-report', { request, report });

      expect(relayed).toHaveBeenCalledWith({ request, report, client: forkParent });
      expect(MockMinimalDapClient.instances, 'the manager never releases a fork itself').toHaveLength(1);

      await mgr.shutdown();
    });

    it("advertises supportsStartDebuggingRequest on the program target's initialize under the tree contract (issue #1082)", async () => {
      const mgr = new ChildSessionManager({ policy: JsDebugAdapterPolicy, host: 'localhost', port: 9229 });
      await createChild(mgr);

      const initialize = MockMinimalDapClient.lastInstance!.requests.find((r) => r.command === 'initialize');
      expect(initialize?.args).toMatchObject({ supportsStartDebuggingRequest: true });

      await mgr.shutdown();
    });

    it('survives failing configuration requests during adoption', async () => {
      MockMinimalDapClient.failCommands.set('setExceptionBreakpoints', new Error('no exception filters'));
      MockMinimalDapClient.failCommands.set('configurationDone', new Error('not required'));
      MockMinimalDapClient.failCommands.set('setBreakpoints', new Error('bp mirror failed'));

      const mgr = new ChildSessionManager({ policy: JsDebugAdapterPolicy, host: 'localhost', port: 9229 });
      mgr.storeBreakpoints('/abs/app.js', [{ line: 3 }]);
      const created = vi.fn();
      mgr.on('childCreated', created);

      await createChild(mgr);

      expect(created).toHaveBeenCalled();
      await mgr.shutdown();
    });

    it('replays stored breakpoints after a post-attach initialized event', async () => {
      MockMinimalDapClient.emitInitializedAfterAttach = true;
      const mgr = new ChildSessionManager({ policy: JsDebugAdapterPolicy, host: 'localhost', port: 9229 });
      mgr.storeBreakpoints('/abs/app.js', [{ line: 7 }]);

      await createChild(mgr);

      const child = MockMinimalDapClient.lastInstance!;
      const bpRequests = child.requests.filter(
        (r) => r.command === 'setBreakpoints' &&
          (r.args as { source?: { path?: string } })?.source?.path === '/abs/app.js'
      );
      // Once from configureChild's mirror, once from the post-attach replay
      expect(bpRequests.length).toBeGreaterThanOrEqual(2);
      await mgr.shutdown();
    });

    it('applies the js-debug double-pause quirk when the first thread id is 0', async () => {
      MockMinimalDapClient.threadsResponse = { body: { threads: [{ id: 0, name: 'main' }] } };
      const mgr = new ChildSessionManager({ policy: JsDebugAdapterPolicy, host: 'localhost', port: 9229 });

      await createChild(mgr);

      const pauses = MockMinimalDapClient.lastInstance!.requests
        .filter((r) => r.command === 'pause')
        .map((r) => (r.args as { threadId?: number })?.threadId);
      expect(pauses).toEqual(expect.arrayContaining([0, 1]));
      await mgr.shutdown();
    });

    it('tolerates a threads request failure while trying to pause the child', async () => {
      MockMinimalDapClient.failCommands.set('threads', new Error('threads unavailable'));
      const mgr = new ChildSessionManager({ policy: JsDebugAdapterPolicy, host: 'localhost', port: 9229 });
      const created = vi.fn();
      mgr.on('childCreated', created);

      await createChild(mgr);

      expect(created).toHaveBeenCalled();
      await mgr.shutdown();
    });

    it('rejects adoption once the child errors, ignoring the follow-up close', async () => {
      vi.useFakeTimers();
      try {
        MockMinimalDapClient.hangCommands.add('attach');
        const mgr = new ChildSessionManager({ policy: JsDebugAdapterPolicy, host: 'localhost', port: 9229 });
        const promise = mgr.createChildSession(childConfig);
        promise.catch(() => {});
        await vi.advanceTimersByTimeAsync(50);

        const child = MockMinimalDapClient.lastInstance!;
        child.emit('error', new Error('socket reset'));
        child.emit('close'); // second death signal must be a no-op

        await expect(promise).rejects.toThrow(/errored during adoption: socket reset/);
        await mgr.shutdown();
      } finally {
        vi.useRealTimers();
      }
    });

    it('shutdown survives a child whose own shutdown throws', async () => {
      const mgr = new ChildSessionManager({ policy: JsDebugAdapterPolicy, host: 'localhost', port: 9229 });
      await createChild(mgr);
      MockMinimalDapClient.shutdownThrows = true;

      await expect(mgr.shutdown()).resolves.toBeUndefined();
      expect((mgr as unknown as { childSessions: Map<string, unknown> }).childSessions.size).toBe(0);
    });
  });

  describe('stored breakpoint lifecycle (issue #405)', () => {
    beforeEach(() => {
      manager = new ChildSessionManager({
        policy: JsDebugAdapterPolicy,
        host: 'localhost',
        port: 9229
      });
    });

    it('clears stored breakpoints on shutdown', async () => {
      manager.storeBreakpoints('/abs/app.js', [{ line: 1 }]);
      manager.storeBreakpoints('/abs/lib.js', [{ line: 2 }]);
      expect((manager as any).storedBreakpoints.size).toBe(2);

      await manager.shutdown();

      expect((manager as any).storedBreakpoints.size).toBe(0);
    });

    it('deletes the entry when a file clears to zero breakpoints', () => {
      manager.storeBreakpoints('/abs/app.js', [{ line: 1 }]);
      expect((manager as any).storedBreakpoints.size).toBe(1);

      manager.storeBreakpoints('/abs/app.js', []);

      expect((manager as any).storedBreakpoints.size).toBe(0);
    });
  });

  describe('getChildTargetState (issue #513)', () => {
    const config = (pendingId: string) => ({
      pendingId,
      host: 'localhost',
      port: 9229,
      parentConfig: { type: 'pwa-node' }
    });

    beforeEach(() => {
      manager = new ChildSessionManager({
        policy: JsDebugAdapterPolicy,
        host: 'localhost',
        port: 9229
      });
    });

    it.each([false, true])('keeps a child with threads unready through the event flush (dies=%s, issue #762)', async dies => {
      vi.useFakeTimers();
      let finishFlush!: () => void;
      const flush = new Promise<void>(resolve => { finishFlush = resolve; });
      try {
        manager = new ChildSessionManager({
          policy: JsDebugAdapterPolicy, host: 'localhost', port: 9229,
          getParentStart: () => ({ request: 'launch', stopOnEntry: false })
        });
        const flushSpy = vi.spyOn(manager, 'flushEvents').mockReturnValue(flush);
        const created = vi.fn();
        manager.on('childCreated', created);
        const outcome = manager.createChildSession(config('early-threads')).then(
          value => ({ value, error: undefined }), error => ({ value: undefined, error })
        );
        await vi.advanceTimersByTimeAsync(4000);
        expect(flushSpy).toHaveBeenCalled();
        const child = MockMinimalDapClient.lastInstance!;
        expect((await child.sendRequest('threads')).body.threads).toHaveLength(1);
        expect(manager.getChildTargetState()).toBe('adopting');
        expect(manager.shouldRouteToChild('threads')).toBe(false);
        expect(created).not.toHaveBeenCalled();
        if (dies) child.emit('close');
        finishFlush();
        const result = await outcome;
        if (dies) {
          expect(result.error?.message).toContain('closed');
          expect(manager.shouldRouteToChild('threads')).toBe(false);
          expect(created).not.toHaveBeenCalled();
        } else {
          expect(result.value).toBe('adopted');
          expect(manager.shouldRouteToChild('threads')).toBe(true);
          expect(created).toHaveBeenCalledOnce();
        }
      } finally {
        finishFlush();
        await manager.shutdown();
        vi.useRealTimers();
      }
    });

    it('walks none → adopting → active → ended, and adopting again on re-adoption', async () => {
      expect(manager.getChildTargetState()).toBe('none');

      vi.useFakeTimers();
      try {
        const adoption = manager.createChildSession(config('state-child-1'));
        // adoptionInProgress is stamped synchronously, before the client
        // connects and becomes the active child
        expect(manager.getChildTargetState()).toBe('adopting');

        await vi.advanceTimersByTimeAsync(20000);
        await adoption;
        expect(manager.getChildTargetState()).toBe('active');

        const child = MockMinimalDapClient.lastInstance!;
        child.emit('close');
        await vi.advanceTimersByTimeAsync(0);
        // An adopted child that closed with nothing replacing it: routed
        // commands can only hit the parent from here on
        expect(manager.getChildTargetState()).toBe('ended');

        const readoption = manager.createChildSession(config('state-child-2'));
        expect(manager.getChildTargetState()).toBe('adopting');
        await vi.advanceTimersByTimeAsync(20000);
        await readoption;
        expect(manager.getChildTargetState()).toBe('active');
      } finally {
        vi.useRealTimers();
      }
    });

    it('reports none after shutdown', async () => {
      vi.useFakeTimers();
      try {
        const adoption = manager.createChildSession(config('state-child-3'));
        await vi.advanceTimersByTimeAsync(20000);
        await adoption;
        MockMinimalDapClient.lastInstance!.emit('close');
        await vi.advanceTimersByTimeAsync(0);
        expect(manager.getChildTargetState()).toBe('ended');
      } finally {
        vi.useRealTimers();
      }

      await manager.shutdown();
      expect(manager.getChildTargetState()).toBe('none');
    });

    it('blanks childRequiredCommands on the child-safe policy', async () => {
      vi.useFakeTimers();
      try {
        const adoption = manager.createChildSession(config('state-child-4'));
        await vi.advanceTimersByTimeAsync(20000);
        await adoption;
      } finally {
        vi.useRealTimers();
      }

      const childPolicy = MockMinimalDapClient.lastInstance!.policy!;
      const behavior = childPolicy.getDapClientBehavior();
      // Child/release connections talk to the real target directly — they
      // must never self-gate on child availability
      expect(behavior.childRequiredCommands?.size).toBe(0);
    });
  });
});
