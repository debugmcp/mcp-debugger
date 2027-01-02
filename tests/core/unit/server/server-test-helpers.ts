/**
 * Shared test helpers and mock setup for server tests
 */
import { vi } from 'vitest';
import type { EmptyResult, GetPromptResult, ListPromptsResult, ListResourcesResult, ReadResourceResult, Tool } from '@modelcontextprotocol/server';
import type { IAdapterRegistry } from '@debugmcp/shared';
import { DebugMcpServer, type DebugMcpServerOptions } from '../../../../src/server.js';
import { createProtocolServer } from '../../../../src/server/protocol-facade.js';
import type { SessionManager } from '../../../../src/session/session-manager.js';
import type { ToolResult } from '../../../../src/server/tool-result.js';
import {
  createProductionDependencies,
  type Dependencies
} from '../../../../src/container/dependencies.js';
import {
  createMockFileSystem,
  createMockLogger,
  createMockNetworkManager,
  createMockProcessManager,
  createMockProxyProcessLauncher
} from '../../../test-utils/helpers/test-dependencies.js';
import { MockProxyManagerFactory } from '../../../../src/factories/proxy-manager-factory.js';
import { MockSessionStoreFactory } from '../../../../src/factories/session-store-factory.js';
import { createMockAdapterRegistry } from '../../../test-utils/mocks/mock-adapter-registry.js';

export function createMockDependencies(): Dependencies {
  const mockLogger = createMockLogger();
  const mockAdapterRegistry = createMockAdapterRegistry();
  
  return {
    logger: mockLogger,
    // The shared double (issue #742). `readFile` keeps answering '{}', the value the
    // inline literal had: nothing in src/ parses an injected readFile, so this only
    // preserves what the server tests saw before.
    fileSystem: createMockFileSystem({ readFile: vi.fn(async () => '{}') }),
    // Real shapes, not bare `vi.fn()`. Nothing in the server tests calls these, but a
    // double that satisfies none of its interfaces means the whole bag has to be cast at
    // every call site -- which then silences the members that ARE exercised too.
    processManager: createMockProcessManager(),
    networkManager: createMockNetworkManager(),
    proxyProcessLauncher: createMockProxyProcessLauncher(),
    proxyManagerFactory: new MockProxyManagerFactory(),
    sessionStoreFactory: new MockSessionStoreFactory(),
    environment: {
      get: vi.fn((key: string) => process.env[key]),
      getAll: vi.fn(() => ({ ...process.env })),
      getCurrentWorkingDirectory: vi.fn(() => process.cwd())
    },
    adapterRegistry: mockAdapterRegistry
  };
}

export function createMockServer() {
  return {
    setRequestHandler: vi.fn(),
    connect: vi.fn(),
    close: vi.fn(),
    sendResourceUpdated: vi.fn().mockResolvedValue(undefined),
    sendResourceListChanged: vi.fn().mockResolvedValue(undefined),
    getClientVersion: vi.fn(),
    getNegotiatedProtocolVersion: vi.fn(),
    onerror: undefined as ((error: Error) => void) | undefined,
    onclose: undefined as (() => void) | undefined,
    oninitialized: undefined as (() => void) | undefined
  };
}

/**
 * The core plus one legacy-era facade over it, which is what every suite that
 * reads handlers off the mocked SDK Server needs (issue #1025, step 2): the
 * core itself constructs no Server, so `new DebugMcpServer()` alone registers
 * nothing on `createMockServer()`.
 */
export function createDebugServerWithFacade(options?: DebugMcpServerOptions): DebugMcpServer {
  const core = new DebugMcpServer(options);
  createProtocolServer(core, { era: 'legacy', deliver: 'instance' });
  return core;
}

export type MockServer = ReturnType<typeof createMockServer>;
export type MockSessionManager = ReturnType<typeof createMockSessionManager>;

/**
 * The request shape the server tests hand to a registered handler. Every
 * field is optional: the handlers only read `params`, and many tests omit
 * the JSON-RPC envelope entirely.
 */
export type TestRequest = { method?: string; params?: Record<string, unknown>; jsonrpc?: string };
export type CallToolHandler = (request: TestRequest, callCtx?: { mcpReq: { signal?: AbortSignal } }) => Promise<ToolResult>;
export type ListToolsHandler = (request?: TestRequest) => Promise<{ tools: Tool[] }>;

/**
 * A SessionManager double whose keys are pinned to the real class: a member
 * the class no longer has fails to compile here (excess-property check on
 * the `satisfies` literal), which is the drift guard. Every member stays a
 * bare `vi.fn()` so tests can keep returning partial session objects.
 *
 * The exception is a member with a default implementation: `vi.fn(impl)`
 * infers the mock's signature from the impl, and a default that returns a
 * subset of the real result (`removed: []` infers `never[]`; an omitted
 * optional field is an excess property from then on) rejects the fuller
 * shapes tests legitimately stub. Those are pinned with
 * `vi.fn<SessionManager['member']>(impl)` so `.mockResolvedValue(...)` is
 * checked against the real return type instead.
 */
export function createMockSessionManager(mockAdapterRegistry: IAdapterRegistry) {
  /**
   * Late-bound on purpose: it reads `manager.getVariables` at call time, so a
   * test that REASSIGNS `mockSessionManager.getVariables = vi.fn()...` (the
   * idiom the server tests use for getSession/startDebugging) still feeds the
   * detailed variant. A function declaration hoists past the literal, and the
   * explicit return annotation is what keeps the self-reference from being a
   * TS7022 circularity.
   */
  async function delegateToGetVariables(
    ...args: Parameters<SessionManager['getVariablesDetailed']>
  ): ReturnType<SessionManager['getVariablesDetailed']> {
    return { variables: (await manager.getVariables(...args)) ?? [] };
  }
  /** Late-bound like delegateToGetVariables: tests stub `getScopes` and the tool reads the detailed variant (issue #1295). */
  async function delegateToGetScopes(
    ...args: Parameters<SessionManager['getScopesDetailed']>
  ): ReturnType<SessionManager['getScopesDetailed']> {
    return { scopes: (await manager.getScopes(...args)) ?? [] };
  }
  // The owner-key seam's defaults (issue #1025, step 2): the anonymous
  // single-tenant view — visibility follows existence, the listing is the
  // whole list. Hoisted declarations with explicit return types, like
  // delegateToGetVariables, so the self-reference is not a TS7022 circularity.
  function sessionVisible(...args: Parameters<SessionManager['isSessionVisibleTo']>): ReturnType<SessionManager['isSessionVisibleTo']> {
    return manager.getSession(args[0]) !== undefined;
  }
  function visibleSessions(..._args: Parameters<SessionManager['getSessionsVisibleTo']>): ReturnType<SessionManager['getSessionsVisibleTo']> {
    return manager.getAllSessions() ?? [];
  }
  const manager = {
    createSession: vi.fn(),
    getAllSessions: vi.fn(),
    // The owner-key seam (issue #1025, step 2): the default is the anonymous
    // single-tenant view, every session visible, the listing = getAllSessions.
    isSessionVisibleTo: vi.fn<SessionManager['isSessionVisibleTo']>(sessionVisible),
    getSessionsVisibleTo: vi.fn<SessionManager['getSessionsVisibleTo']>(visibleSessions),
    touchActivity: vi.fn(),
    idleMsOf: vi.fn<SessionManager['idleMsOf']>(() => undefined),
    idleExpiryOf: vi.fn<SessionManager['idleExpiryOf']>(() => undefined),
    holdIdle: vi.fn<SessionManager['holdIdle']>(() => () => undefined),
    holdForCall: vi.fn<SessionManager['holdForCall']>(() => () => undefined),
    idleCloseInFlight: vi.fn<SessionManager['idleCloseInFlight']>(() => undefined),
    sweepIdle: vi.fn<SessionManager['sweepIdle']>(async () => []),
    getSession: vi.fn(),
    closeSession: vi.fn(),
    closeSessionReporting: vi.fn(),
    closeDebugSession: vi.fn(),
    // A child whose output rides the launch session (js-debug, issue #1082) answers its root's id.
    outputOnFor: vi.fn().mockReturnValue(undefined),
    // The `children` list of a tree answer; undefined for a session with no descendants.
    treeChildrenOf: vi.fn().mockReturnValue(undefined),
    closeAllSessions: vi.fn(),
    setBreakpoint: vi.fn(),
    setFunctionBreakpoint: vi.fn(),
    // The session layer owns function-breakpoint names (issue #559). The
    // defaults are the no-policy answers: the name resolves to itself, and
    // nothing matches it.
    resolveFunctionBreakpointName: vi.fn<SessionManager['resolveFunctionBreakpointName']>(
      (_sessionId, requestedName) => ({
        requestedName,
        effectiveName: requestedName
      })
    ),
    removeFunctionBreakpointsByName: vi.fn<SessionManager['removeFunctionBreakpointsByName']>(
      async (_sessionId, requestedName) => ({
        removed: [],
        functionName: requestedName,
        requestedName
      })
    ),
    listFunctionBreakpoints: vi.fn().mockReturnValue([]),
    listBreakpoints: vi.fn().mockReturnValue([]),
    removeBreakpoint: vi.fn().mockResolvedValue({ removed: undefined }),
    removeBreakpointsByLocation: vi.fn().mockResolvedValue({ removed: [] }),
    clearBreakpoints: vi.fn().mockResolvedValue({ cleared: 0, files: [] }),
    startDebugging: vi.fn(),
    restartDebugging: vi.fn().mockResolvedValue({ success: false, state: 'created', error: 'not stubbed' }),
    stepOver: vi.fn(),
    stepInto: vi.fn(),
    stepOut: vi.fn(),
    continue: vi.fn(),
    getVariables: vi.fn(),
    // Delegates to getVariables so existing tests that stub/assert on
    // getVariables keep working now that the tool handler calls the
    // detailed variant (issues #356/#359).
    getVariablesDetailed: vi.fn<SessionManager['getVariablesDetailed']>(delegateToGetVariables),
    getLocalVariables: vi.fn(),
    getStackTrace: vi.fn(),
    getStackTraceDetailed: vi.fn().mockResolvedValue({
      frames: [],
      totalFrameCount: 0,
      hiddenFrameCount: 0,
      allFramesInternal: false
    }),
    getScopes: vi.fn(),
    // Delegates to getScopes for the same reason as getVariablesDetailed.
    getScopesDetailed: vi.fn<SessionManager['getScopesDetailed']>(delegateToGetScopes),
    evaluateExpression: vi.fn(),
    getSessionPolicy: vi.fn().mockReturnValue({}),
    // No call that may change the target holds the claim (issue #1654).
    targetChangeInFlight: vi.fn<SessionManager['targetChangeInFlight']>(() => false),
    activeRunGate: vi.fn<SessionManager['activeRunGate']>(() => undefined),
    pause: vi.fn(),
    listThreads: vi.fn(),
    waitForStop: vi.fn(),
    detachFromProcess: vi.fn(),
    attachToProcess: vi.fn(),
    hotReload: vi.fn(),
    exposeSession: vi.fn(),
    unexposeSession: vi.fn(),
    adapterRegistry: mockAdapterRegistry,
    // EventEmitter surface used by DebugMcpServer for output-captured (issue #218)
    on: vi.fn(),
    removeListener: vi.fn()
  } satisfies Partial<Record<keyof SessionManager, unknown>>;
  return manager;
}

export function createMockStdioTransport() {
  return {};
}

/**
 * A live ToolContext for the handler tests in ./handlers.
 *
 * It is a real DebugMcpServer — which is what implements ToolContext — with
 * its session manager and logger swapped for mocks, rather than a hand-rolled
 * object literal: the handlers read their dependencies off the context at call
 * time, and a literal would be free to drift away from the interface they
 * program against. Tests replace further members (fileChecker, lineReader,
 * validateSession) by assigning to the returned context, which is exactly what
 * the live-read contract is there for.
 *
 * The caller MUST vi.mock the dependency container: DebugMcpServer builds its
 * real dependencies in the constructor, and an unmocked one opens winston's
 * shared file transport (and a session log dir) per construction, none of
 * which is ever stopped.
 */
export function createMockToolContext(): DebugMcpServer {
  if (!vi.isMockFunction(createProductionDependencies)) {
    throw new Error(
      'createMockToolContext requires the test file to vi.mock ../src/container/dependencies.js — ' +
      'otherwise every call opens a real winston file transport that is never closed.'
    );
  }
  vi.mocked(createProductionDependencies).mockReturnValue(createMockDependencies());
  const server = new DebugMcpServer({ logLevel: 'info' });
  Object.assign(server, {
    sessionManager: createMockSessionManager(createMockAdapterRegistry()),
    logger: createMockLogger()
  });
  // Keep existing handler doubles on the test context only.
  const readers = server['sourceProvider'];
  for (const key of ['lineReader', 'buildStaleness'] as const) {
    Object.defineProperty(server, key, {
      get: () => readers[key],
      set: value => Object.assign(readers, { [key]: value })
    });
  }
  return server;
}

/**
 * Find the handler registered for a request method. Lookup is by the method
 * string the SDK registers handlers under rather than by registration
 * position, so the registration order in src/server.ts (tools, resources,
 * prompts) is not a hidden test contract.
 */
function findHandler(mockServer: MockServer, method: string): unknown {
  const call = mockServer.setRequestHandler.mock.calls.find(
    ([registered]: unknown[]) => registered === method
  );
  return call?.[1];
}

// The `as <Handler>` casts below are the one sanctioned cast per lookup:
// `mock.calls` of an untyped `vi.fn` is `any[]`, so the registered handler
// comes back as `unknown` and only the method string says which it is.
export function getToolHandlers(mockServer: MockServer) {
  return {
    listToolsHandler: findHandler(mockServer, 'tools/list') as ListToolsHandler,
    callToolHandler: findHandler(mockServer, 'tools/call') as CallToolHandler
  };
}

// Debuggee-output resource handlers (issue #218). Casts: see the note above
// getToolHandlers.
export function getResourceHandlers(mockServer: MockServer) {
  return {
    listResourcesHandler: findHandler(mockServer, 'resources/list') as
      (request?: TestRequest) => Promise<ListResourcesResult>,
    readResourceHandler: findHandler(mockServer, 'resources/read') as
      (request: TestRequest) => Promise<ReadResourceResult>,
    subscribeHandler: findHandler(mockServer, 'resources/subscribe') as
      (request: TestRequest) => Promise<EmptyResult>,
    unsubscribeHandler: findHandler(mockServer, 'resources/unsubscribe') as
      (request: TestRequest) => Promise<EmptyResult>,
    listResourceTemplatesHandler: findHandler(mockServer, 'resources/templates/list') as
      (request?: TestRequest) => Promise<{ resourceTemplates: unknown[] }>
  };
}

// Casts: see the note above getToolHandlers.
export function getPromptHandlers(mockServer: MockServer) {
  return {
    listPromptsHandler: findHandler(mockServer, 'prompts/list') as
      (request?: TestRequest) => Promise<ListPromptsResult>,
    getPromptHandler: findHandler(mockServer, 'prompts/get') as
      (request: TestRequest) => Promise<GetPromptResult>
  };
}

/**
 * Synchronous variant of `findTool` for callers that already hold a tools array (or a
 * structurally-typed projection of one). Throws with the tool name so a
 * missing tool fails loudly instead of as `undefined` three lines later.
 */
export function findToolIn<T extends { name: string }>(tools: readonly T[], name: string): T {
  const tool = tools.find((t) => t.name === name);
  if (!tool) {
    throw new Error(`${name} is not in tools/list`);
  }
  return tool;
}

/**
 * One tool out of `tools/list`, or a thrown error naming it: a schema test
 * must fail on a missing tool rather than let `toBeUndefined()` pass
 * vacuously on `undefined.inputSchema`.
 */
export async function findTool(listToolsHandler: ListToolsHandler, name: string): Promise<Tool> {
  const { tools } = await listToolsHandler({ method: 'tools/list', params: {} });
  return findToolIn(tools, name);
}
