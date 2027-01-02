/**
 * Server-level scripted DAP tests for dead/closing/errored child connections (#1474).
 *
 * Verifies that resume-shaped and inspection tools addressed to a dead in-session
 * js-debug target or a dead session-tree child never answer as success and always
 * report that the connection ended along with the session's current state.
 */
import { once } from 'node:events';
import type net from 'node:net';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { JsDebugAdapterPolicy, MockAdapterPolicy, PythonAdapterPolicy, type AdapterPolicy } from '@debugmcp/shared';
import { AdapterRegistry } from '../../../../src/adapters/adapter-registry.js';
import { event } from '../../../test-utils/helpers/scripted-dap-adapter.js';
import { requireScheduleBuild, StopSchedule } from '../../../test-utils/helpers/stop-schedule.js';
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

function policy(overrides: Partial<AdapterPolicy>) {
  s.policy = { ...MockAdapterPolicy, ...overrides };
  overridePolicy(s.manager, overrides);
  vi.spyOn(s.manager as unknown as { selectPolicy(): AdapterPolicy }, 'selectPolicy').mockReturnValue(s.policy);
}

function clientSocket(client: unknown): net.Socket {
  return (client as { socket: net.Socket }).socket;
}

async function openJsRoutedSession() {
  await s.open();
  const jsBehavior = JsDebugAdapterPolicy.getDapClientBehavior();
  policy({
    supportsReverseStartDebugging: true,
    getDapClientBehavior: () => ({
      ...MockAdapterPolicy.getDapClientBehavior(),
      childRoutedCommands: jsBehavior.childRoutedCommands,
      childRequiredCommands: jsBehavior.childRequiredCommands,
      stackTraceRequiresChild: true
    })
  });
  await s.launch();
  return s.target();
}

const RESUME_TOOLS = [
  { tool: 'continue_execution', command: 'continue', needsRunning: false },
  { tool: 'step_over', command: 'next', needsRunning: false },
  { tool: 'step_into', command: 'stepIn', needsRunning: false },
  { tool: 'step_out', command: 'stepOut', needsRunning: false },
  { tool: 'pause_execution', command: 'pause', needsRunning: true }
] as const;

it.each(RESUME_TOOLS)(
  'in-session child destroyed before $tool fails with connection-closed and error state',
  async ({ tool, needsRunning }) => {
    const { target } = await openJsRoutedSession();
    if (needsRunning) {
      expect(JSON.parse(await s.call('continue_execution')).success).toBe(true);
    }

    const parentBefore = s.dap.requests.length;
    clientSocket(target).destroy();

    const answer = JSON.parse(await s.call(tool));
    expect(answer.success).toBe(false);
    expect(answer.state).toBe('error');
    expect(answer.error).toMatch(/connection closed unexpectedly|ended or disconnected/i);
    expect(s.manager.getSession(s.id)?.state).toBe('error');
    expect(s.dap.requests.slice(parentBefore)).toEqual([]);
  }
);

it.each(RESUME_TOOLS)(
  'in-session child dies in flight during $tool and never answers as success',
  async ({ tool, command, needsRunning }) => {
    const { child, target } = await openJsRoutedSession();
    if (needsRunning) {
      expect(JSON.parse(await s.call('continue_execution')).success).toBe(true);
    }

    const parentBefore = s.dap.requests.length;
    const held = child.hold(command);
    const pending = s.call(tool);
    await held;
    clientSocket(target).destroy(new Error('read ECONNRESET'));

    const answer = JSON.parse(await pending);
    expect(answer.success).toBe(false);
    expect(answer.state).toBe('error');
    expect(answer.error).toMatch(/connection closed unexpectedly|ended or disconnected/i);
    expect(s.manager.getSession(s.id)?.state).toBe('error');
    expect(s.dap.requests.slice(parentBefore)).toEqual([]);
  }
);

it.each([
  'continue_execution',
  'step_over',
  'step_into',
  'step_out',
  'pause_execution'
] as const)(
  'in-session child already closed behind held terminated fails %s with no parent writes and settles to stopped',
  async (tool) => {
    const { manager, child, target } = await openJsRoutedSession();
    if (tool === 'pause_execution') {
      expect(JSON.parse(await s.call('continue_execution')).success).toBe(true);
    }

    let releaseBridge!: () => void;
    const bridgeGate = new Promise<void>(resolve => { releaseBridge = resolve; });
    Object.assign(manager, { cdpBridge: {}, bridgeAttachSettled: bridgeGate });

    try {
      const terminated = once(target, 'terminated');
      child.send(event('terminated', {}));
      await terminated;
      const closed = once(target, 'close');
      clientSocket(target).destroy();
      await closed;

      const parentBefore = s.dap.requests.length;
      const answer = JSON.parse(await s.call(tool));
      expect(answer.success).toBe(false);
      expect(answer.error).toMatch(/ended or disconnected|no debug target/i);
      expect(answer.error).not.toMatch(/re-attach/i);
      expect(answer.error).not.toMatch(/wait_for_stop/i);
      expect(answer.error).toMatch(/last one before the target ended/i);
      expect(answer.error).toMatch(/restart_debugging/i);
      expect(answer.error).toMatch(/close_debug_session/i);
      expect(answer.error).toMatch(/list_debug_sessions/i);
      expect(answer.state).toBe(tool === 'pause_execution' ? 'running' : 'paused');
      expect(s.dap.requests.slice(parentBefore)).toEqual([]);
    } finally {
      releaseBridge();
    }

    await vi.waitFor(() => {
      expect(s.manager.getSession(s.id)?.state).toBe('stopped');
    });

    const closeAnswer = JSON.parse(await s.call('close_debug_session'));
    expect(closeAnswer).toEqual({
      success: true,
      message: 'Closed debug session: session-0. The program ended without reporting an exit code.'
    });
  }
);

it('attach session closed behind held terminated advises re-attaching (M-1)', async () => {
  await s.open();
  const jsBehavior = JsDebugAdapterPolicy.getDapClientBehavior();
  policy({
    supportsReverseStartDebugging: true,
    getInitializationBehavior: () => ({ sendAttachBeforeInitialized: true }),
    getDapClientBehavior: () => ({
      ...MockAdapterPolicy.getDapClientBehavior(),
      childRoutedCommands: jsBehavior.childRoutedCommands,
      childRequiredCommands: jsBehavior.childRequiredCommands,
      stackTraceRequiresChild: true
    })
  });
  // A factory that declares no modes, so the attach gate is skipped; undefined is an unread declaration, refused (#1654).
  vi.spyOn(AdapterRegistry.prototype, 'getFactoryMetadata').mockResolvedValue({ language: 'mock', displayName: 'Mock', version: '0.0.0', author: 'test', description: 'declares no modes' });
  expect(JSON.parse(await s.call('attach_to_process', { processId: 4242 })).success).toBe(true);
  const { manager, child, target } = await s.target();

  let releaseBridge!: () => void;
  const bridgeGate = new Promise<void>(resolve => { releaseBridge = resolve; });
  Object.assign(manager, { cdpBridge: {}, bridgeAttachSettled: bridgeGate });

  try {
    const terminated = once(target, 'terminated');
    child.send(event('terminated', {}));
    await terminated;
    const closed = once(target, 'close');
    clientSocket(target).destroy();
    await closed;

    const answer = JSON.parse(await s.call('continue_execution'));
    expect(answer.success).toBe(false);
    expect(answer.error).toMatch(/ended or disconnected/i);
    expect(answer.error).toMatch(/re-attach/i);
    expect(answer.error).toMatch(/last one before the target ended/i);
    expect(answer.error).not.toMatch(/wait_for_stop/i);
    expect(answer.error).not.toMatch(/restart_debugging/i);
    expect(answer.state).toBe('paused');
  } finally {
    releaseBridge();
  }

  await vi.waitFor(() => {
    expect(s.manager.getSession(s.id)?.state).toBe('stopped');
  });
});

it.each([
  { tool: 'list_threads', args: {} },
  { tool: 'get_stack_trace', args: {} },
  { tool: 'evaluate_expression', args: { expression: '1 + 1' } },
  { tool: 'get_local_variables', args: {} }
] as const)(
  '$tool on an ended child behind held terminated returns a structured failure with state and launch advice (M-2/R-2)',
  async ({ tool, args }) => {
    const { manager, child, target } = await openJsRoutedSession();

    let releaseBridge!: () => void;
    const bridgeGate = new Promise<void>(resolve => { releaseBridge = resolve; });
    Object.assign(manager, { cdpBridge: {}, bridgeAttachSettled: bridgeGate });

    try {
      const terminated = once(target, 'terminated');
      child.send(event('terminated', {}));
      await terminated;
      const closed = once(target, 'close');
      clientSocket(target).destroy();
      await closed;

      const parentBefore = s.dap.requests.length;
      const answer = JSON.parse(await s.call(tool, args));
      expect(answer.success).toBe(false);
      expect(answer.state).toBe('paused');
      expect(answer.error).toMatch(/ended or disconnected|no debug target/i);
      expect(answer.error).not.toMatch(/re-attach/i);
      expect(answer.error).not.toMatch(/wait_for_stop/i);
      expect(answer.error).toMatch(/last one before the target ended/i);
      expect(answer.error).toMatch(/restart_debugging/i);
      expect(answer.error).toMatch(/close_debug_session/i);
      expect(answer.error).toMatch(/list_debug_sessions/i);
      expect(s.dap.requests.slice(parentBefore)).toEqual([]);
    } finally {
      releaseBridge();
    }

    await vi.waitFor(() => {
      expect(s.manager.getSession(s.id)?.state).toBe('stopped');
    });
  }
);

it.each(RESUME_TOOLS)(
  'follow-up $tool after target loss already transitioned session to error reports the connection loss',
  async ({ tool }) => {
    const { target } = await openJsRoutedSession();
    const exited = once(s.proxy, 'exit');
    clientSocket(target).destroy(new Error('read ECONNRESET'));
    await exited;
    expect(s.manager.getSession(s.id)?.state).toBe('error');

    const answer = JSON.parse(await s.call(tool));
    expect(answer.success).toBe(false);
    expect(answer.error).toMatch(/connection closed unexpectedly/i);
    expect(answer.state).toBe('error');
  }
);

it.each(RESUME_TOOLS)(
  'session-tree child dying in flight during $tool fails child with error state while root stays paused',
  async ({ tool, command, needsRunning }) => {
    await s.open();
    policy({
      childAdoption: PythonAdapterPolicy.childAdoption,
      getDapClientBehavior: PythonAdapterPolicy.getDapClientBehavior
    });
    await s.launch();
    const adopted = once(s.manager, 'child-session-adopted');
    const childDap = s.dap.reportChild();
    const [childId] = await adopted;
    await vi.waitFor(() => expect(s.manager.getSession(childId)?.state).toBe('paused'));

    if (needsRunning) {
      expect(JSON.parse(await s.call('continue_execution', { sessionId: childId })).success).toBe(true);
    }

    const held = childDap.hold(command);
    const pending = s.call(tool, { sessionId: childId });
    await held;
    const worker = s.worker as unknown as { childConnections: { clientOf(id: string): unknown } };
    clientSocket(worker.childConnections.clientOf(childId)).destroy(new Error('read ECONNRESET'));

    const answer = JSON.parse(await pending);
    expect(answer.success).toBe(false);
    expect(answer.state).toBe('error');
    expect(answer.error).toMatch(/connection closed unexpectedly/i);
    expect(s.manager.getSession(childId)?.state).toBe('error');
    expect(s.manager.getSession(s.id)?.state).toBe('paused');
  }
);

const ATTACH_ADVICE =
  " If the adapter belongs to the target (it was listening before this session attached), the target's debug port may have closed with it. Whether the process is still running is not known.";

it.each([
  'launch-child-lost-in-error-root-gone',
  'launch-child-lost-in-error-launcher-alive',
  'launch-child-destroyed-before-close',
  'launch-child-closed-behind-terminated',
  'attach-child-destroyed-before-close',
  'attach-child-disconnected-before-close'
] as const)(
  'guard: close_debug_session on a session whose child connection is already dead matches main (%s)',
  async (mode) => {
    if (mode === 'attach-child-destroyed-before-close' || mode === 'attach-child-disconnected-before-close') {
      await s.open();
      const jsBehavior = JsDebugAdapterPolicy.getDapClientBehavior();
      policy({
        supportsReverseStartDebugging: true,
        getInitializationBehavior: () => ({ sendAttachBeforeInitialized: true }),
        getDapClientBehavior: () => ({
          ...MockAdapterPolicy.getDapClientBehavior(),
          childRoutedCommands: jsBehavior.childRoutedCommands,
          childRequiredCommands: jsBehavior.childRequiredCommands,
          stackTraceRequiresChild: true
        })
      });
      // A factory that declares no modes, so the attach gate is skipped; undefined is an unread declaration, refused (#1654).
  vi.spyOn(AdapterRegistry.prototype, 'getFactoryMetadata').mockResolvedValue({ language: 'mock', displayName: 'Mock', version: '0.0.0', author: 'test', description: 'declares no modes' });
      expect(JSON.parse(await s.call('attach_to_process', { processId: 4242 })).success).toBe(true);
      const { target } = await s.target();
      if (mode === 'attach-child-destroyed-before-close') {
        clientSocket(target).destroy();
        clientSocket(s.client).destroy();
        const answer = JSON.parse(await s.call('close_debug_session'));
        expect(answer).toEqual({
          success: true,
          message: `Closed debug session: session-0. No detach was sent: the connection was unavailable.${ATTACH_ADVICE}`,
          warning: `No detach was sent: the connection was unavailable.${ATTACH_ADVICE}`,
          detail: 'Socket not connected or destroyed'
        });
      } else {
        vi.spyOn(target, 'sendRequest').mockRejectedValueOnce(Error('DAP client disconnected'));
        const answer = JSON.parse(await s.call('close_debug_session'));
        expect(answer).toEqual({
          success: true,
          message: `Closed debug session: session-0. No detach was sent: no adapter answered (the debug target was lost).${ATTACH_ADVICE}`,
          warning: `No detach was sent: no adapter answered (the debug target was lost).${ATTACH_ADVICE}`
        });
      }
      return;
    }

    const { manager, child, target } = await openJsRoutedSession();
    if (mode === 'launch-child-lost-in-error-root-gone') {
      const exited = once(s.proxy, 'exit');
      clientSocket(target).destroy(new Error('read ECONNRESET'));
      clientSocket(s.client).destroy();
      await exited;
      const answer = JSON.parse(await s.call('close_debug_session'));
      expect(answer).toEqual({
        success: true,
        message: 'Closed debug session: session-0. Debug adapter connection closed unexpectedly. No termination request was sent: the connection was unavailable.',
        detail: 'Socket not connected or destroyed'
      });
    } else if (mode === 'launch-child-lost-in-error-launcher-alive') {
      // Plain destroy emits only 'close' (not 'error'), so childClosed clears
      // activeChild synchronously before the queued dap_connection_closed triggers
      // shutdown's disconnect — letting the live launcher socket answer it deterministically.
      const exited = once(s.proxy, 'exit');
      clientSocket(target).destroy();
      await exited;
      const answer = JSON.parse(await s.call('close_debug_session'));
      expect(answer).toEqual({
        success: true,
        message: "Closed debug session: session-0. Debug adapter connection closed unexpectedly. The server requested termination. The debug adapter answered the request. The program's exit was not observed."
      });
    } else if (mode === 'launch-child-destroyed-before-close') {
      clientSocket(target).destroy();
      clientSocket(s.client).destroy();
      const answer = JSON.parse(await s.call('close_debug_session'));
      expect(answer).toEqual({
        success: true,
        message: 'Closed debug session: session-0. No termination request was sent: the connection was unavailable.',
        detail: 'Socket not connected or destroyed'
      });
    } else {
      let releaseBridge!: () => void;
      const bridgeGate = new Promise<void>(resolve => { releaseBridge = resolve; });
      Object.assign(manager, { cdpBridge: {}, bridgeAttachSettled: bridgeGate });
      try {
        const terminated = once(target, 'terminated');
        child.send(event('terminated', {}));
        await terminated;
        const closed = once(target, 'close');
        clientSocket(target).destroy();
        await closed;

        const answer = JSON.parse(await s.call('close_debug_session'));
        expect(answer).toEqual({
          success: true,
          message: 'Closed debug session: session-0. The program ended without reporting an exit code.'
        });
      } finally {
        releaseBridge();
      }
    }
  }
);
