/**
 * Cross-policy contract test.
 *
 * Eleven `AdapterPolicy` implementations satisfy one interface, and until now each was tested
 * only on its own terms — the rules that must hold for *every* policy lived in doc comments
 * on `adapter-policy.ts` and in the head of whoever added a language last. A twelfth adapter
 * can currently ship with, say, `functionBreakpointsVia: 'cdp'` and no
 * `supportsFunctionBreakpoints`, and nothing complains until a user hits it.
 *
 * These assertions run against the REAL policies via `getPolicyForLanguage` — no mocks — so
 * they double as a description of what a new policy has to provide.
 *
 * The pinned capability table is deliberately a duplicate of what the policies declare: a
 * capability flipping is a user-visible behaviour change (it gates `set_breakpoint` up front),
 * so it should require editing this table on purpose rather than passing silently.
 */
import { describe, it, expect, vi } from 'vitest';
import type { DebugProtocol } from '@vscode/debugprotocol';
import {
  DebugLanguage,
  toWireSourceBreakpoint,
  DefaultAdapterPolicy,
  emptyLocalVariableExtraction,
  getLldbAttachBehavior,
  getPolicyForLanguage,
  resolveExceptionFilters,
  type AdapterPolicy,
  type ChildSessionStrategy,
  type ExceptionBreakMode,
  type GeneratedFileCandidate,
  type GeneratedFileContext,
  type LocalVariableExtraction,
  type LogpointPolicy,
  type StackFrame,
  type UnboundBreakpointContext,
  type Variable
} from '@debugmcp/shared';
import { createChildSafePolicy } from '../../../src/proxy/child-safe-policy.js';

/** The abstract break-on-exception modes `resolveExceptionFilters` accepts. */
const EXCEPTION_MODES: ExceptionBreakMode[] = ['none', 'uncaught', 'all'];

interface ChildReportFixture {
  /** The adapter's `startDebugging` for a process the debuggee started, as measured. */
  request: DebugProtocol.Request;
  targetId: string;
  name: string;
}

/**
 * The child reports the two reporting engines send (issues #1081/#1082), in the shape each
 * spike measured: debugpy's names the parent's program and the adapter's own port under
 * `request: 'attach'`; js-debug's is three keys under `request: 'launch'`, whatever the
 * adoption is (docs/javascript/spike-notes-forks.md).
 */
const CHILD_REPORT_FIXTURES: Partial<Record<DebugLanguage, ChildReportFixture>> = {
  [DebugLanguage.PYTHON]: {
    request: {
      seq: 7,
      type: 'request',
      command: 'startDebugging',
      arguments: {
        request: 'attach',
        configuration: { type: 'python', name: 'Subprocess 37012', subProcessId: 37012, connect: { host: '127.0.0.1', port: 5678 } }
      }
    },
    targetId: '37012',
    name: 'Subprocess 37012'
  },
  [DebugLanguage.JAVASCRIPT]: {
    request: {
      seq: 8,
      type: 'request',
      command: 'startDebugging',
      arguments: {
        request: 'launch',
        configuration: { type: 'pwa-node', name: 'child.js [4242]', __pendingTargetId: 'a1b2c3d4e5f60718293a4b5c' }
      }
    },
    targetId: 'a1b2c3d4e5f60718293a4b5c',
    name: 'child.js [4242]'
  }
};

interface GeneratedFileHook {
  /** What links the source to the candidate: a `.map` naming it, or the launch that runs it. */
  linkedBy: GeneratedFileCandidate['linkedBy'];
  /** A probe this policy answers (a source it compiles, with the launch where one is needed). */
  probe: GeneratedFileContext;
  /** A path one of the answered candidates must match. */
  candidate: RegExp;
}

/**
 * Where each language's policy says a source binds through a compiled file
 * (issues #938/#950). js-debug proves its candidates through the `.js.map`;
 * the compiled languages name the artefact the transformed launch runs (so a
 * probe without a launch answers nothing); Java derives the `.class` from the
 * classpath and the source's directory chain. Python, Ruby, Dart and Mock run
 * the file the breakpoint names and declare no hook.
 */
const GENERATED_FILE_HOOKS: Record<DebugLanguage, GeneratedFileHook | undefined> = {
  [DebugLanguage.PYTHON]: undefined,
  [DebugLanguage.RUBY]: undefined,
  [DebugLanguage.JAVASCRIPT]: { linkedBy: 'sourceMap', probe: { sourcePath: '/p/a.ts' }, candidate: /a\.js$/ },
  [DebugLanguage.RUST]: {
    linkedBy: 'launch',
    probe: { sourcePath: '/p/src/main.rs', program: '/p/target/debug/app', launchConfig: { program: '/p/target/debug/app' } },
    candidate: /target[\\/]debug[\\/]app$/
  },
  [DebugLanguage.GO]: {
    linkedBy: 'launch',
    probe: { sourcePath: '/p/main.go', program: '/p/app', launchConfig: { mode: 'exec', program: '/p/app' } },
    candidate: /[\\/]app$/
  },
  [DebugLanguage.JAVA]: {
    linkedBy: 'launch',
    probe: { sourcePath: '/p/src/com/x/Foo.java', program: '/p/src/com/x/Foo.java', launchConfig: { classpath: '/p/out', cwd: '/p' } },
    candidate: /out[\\/]com[\\/]x[\\/]Foo\.class$/
  },
  [DebugLanguage.DOTNET]: {
    linkedBy: 'launch',
    probe: { sourcePath: '/p/Program.cs', program: '/p/bin/Debug/net8.0/app.dll', launchConfig: { program: '/p/bin/Debug/net8.0/app.dll' } },
    candidate: /app\.dll$/
  },
  [DebugLanguage.CPP]: {
    linkedBy: 'launch',
    probe: { sourcePath: '/p/main.cpp', program: '/p/a.out', launchConfig: { program: '/p/a.out' } },
    candidate: /a\.out$/
  },
  [DebugLanguage.COBOL]: {
    linkedBy: 'launch',
    probe: { sourcePath: '/p/payroll.cob', program: '/p/dist/payroll.exe', launchConfig: { program: '/p/dist/payroll.exe' } },
    candidate: /payroll\.exe$/
  },
  [DebugLanguage.DART]: undefined,
  [DebugLanguage.MOCK]: undefined
};

interface PinnedCapabilities {
  /** `policy.name` — the diagnostics identifier. */
  policyName: string;
  sendAttachBeforeInitialized?: boolean;
  /** Static function-breakpoint verdict; `undefined` means "unknown, re-check live". */
  supportsFunctionBreakpoints: boolean | undefined;
  /** Whether the engine keeps at most one source breakpoint per file and line (issue #1593). */
  oneSourceBreakpointPerLine: boolean | undefined;
  /** The engine's thread-list entries that are not threads, matched exactly (issue #1643); `undefined` means none. */
  threadPlaceholders: ReadonlyArray<{ id: number; name: string; means: 'running' | 'unavailable' }> | undefined;
  /** Whether the engine declares a custom breakpoint file identity key (issue #1619: js-debug on Windows). */
  breakpointFileKey: boolean;
  /** Static support and delivery for one logpoint on its line. */
  logpoints: { supported: false } | {
    supported: true;
    grammar: string;
    category: string;
    honoursCondition: boolean;
    hold: string;
    wire: 'native' | 'condition' | 'shim';
    check: 'none' | 'checker' | 'compile' | 'guard' | 'condition-guard';
  };
  /** Out-of-band function-breakpoint delivery; `undefined` means the standard DAP request. */
  functionBreakpointsVia: 'dap' | 'cdp' | undefined;
  /** Whether verified:false at launch is by design rather than a warning. */
  functionBreakpointsBindLate: boolean | undefined;
  /** Whether the policy explains an attach-time unbound breakpoint whose message is about the target's file system (issues #357, #1320). */
  describeUnboundBreakpoint: boolean;
  /** Whether a `noDebug` launch actually turns the debugger off (issue #710). */
  honoursNoDebug: boolean | undefined;
  /** Whether shutdown sends DAP `terminate` ahead of the launch-mode `disconnect` (issue #885). */
  terminateBeforeDisconnect: boolean | undefined;
  /** Whether restart_debugging sends DAP `restart` when the adapter advertises it, instead of relaunching (issue #876). */
  restartViaDapRequest: boolean | undefined;
  /** The launch key the adapter reads for an entry stop when it is not `stopOnEntry` (issue #973). */
  entryStopLaunchKey: string | undefined;
  /**
   * The launch-config keys that name what the adapter runs, when `program` is not the only one
   * (issue #985): debugpy takes `program`, `module` or `code`, exactly one of them, so the
   * connection manager must not fill `program` beside a `module`. `undefined` means `program` only.
   */
  launchTargetKeys: readonly string[] | undefined;
  /** Whether the policy reads the launch config before answering a mode's filter ids (issue #985: python's pytest launches). */
  exceptionFiltersForLaunch: boolean;
  /** Whether the policy undecorates the exception name its adapter reports (issue #985: pydevd's paused-at note). */
  normalizeExceptionTypeName: boolean;
  /** Whether `next` stops once per token position, so step_over repeats it on the same line (issue #879). */
  stepsByTokenPosition: boolean | undefined;
  /** Whether a pause is preceded by an evaluation that gives an idle program something to run (issue #1146). */
  wakesBeforePause: boolean;
  /** Whether breakpoint requests wait while a pause is armed and no stop has been observed (issue #1146). */
  holdsBreakpointsWhilePauseArmed: boolean | undefined;
  childSessionStrategy: ChildSessionStrategy;
  requiresCommandQueueing: boolean;
  /**
   * The session-tree adoption contract (issue #1081): the adapters that can report a child the
   * debuggee started, with the lever that releases an unadopted one, where the child's own output
   * lands, and what an explicit close of the child does to its process. `undefined` means the
   * adapter reports no children and keeps `attach_to_process` as the route to one.
   */
  childAdoption:
    | {
        releaseLever: 'reject-request' | 'throwaway-attach';
        childOutput: 'own-connection' | 'launch-session';
        closeChild: 'terminate' | 'release';
      }
    | undefined;
  /**
   * Break-on-exception mode applied to LAUNCH sessions when the user named none.
   * `undefined` means the policy deliberately declines a default.
   */
  defaultExceptionBreakMode: ExceptionBreakMode | undefined;
}

/**
 * What each language's policy declares today. Every field is pinned for every language — the
 * `undefined`s included — so an adapter that starts declaring one fails a test instead of
 * quietly switching an assertion off.
 *
 * The deviations worth knowing: `javascript -> 'js-debug'` is the one policy name that differs
 * from its language, and the only policy delivering function breakpoints over CDP; ruby is the
 * adapter pinning function breakpoints OFF for a debugger that advertises them (rdbg ignores the
 * request, #636) and the only one declining a default exception mode; cobol's function breakpoints
 * are paragraph and section names its shim resolves, and its logpoints are `{WS-NAME}` messages the
 * shim interpolates (#759); ruby/java/dotnet are the three that reject logpoints; js, java and cobol are the three
 * that bind function breakpoints late; python and ruby are the two that explain an attach-time unbound breakpoint whose message is about the target's file system (#357, #1320); js, python, go, cpp, cobol and dart are the six whose debugger a
 * `noDebug` launch turns off (#710); dart is the one whose close sends DAP `terminate` ahead of the
 * disconnect (#885), and the one whose `restart_debugging` is the adapter's own hot restart (#876); dotnet is the one whose adapter reads its entry stop as `stopAtEntry` (#973); dart is the one whose `next` stops per token position (#879); js is the one whose pause is preceded by a wake evaluation and whose breakpoint requests wait for an armed pause (#1146); python is the one whose launch target may be `module` or `code` instead of `program`, and the one whose exception filters read the launch config — a pytest module launch arms `userUnhandled` (#985).
 */
const PINNED: Record<DebugLanguage, PinnedCapabilities> = {
  [DebugLanguage.PYTHON]: {
    policyName: 'python',
    sendAttachBeforeInitialized: true,
    supportsFunctionBreakpoints: true,
    oneSourceBreakpointPerLine: undefined,
    threadPlaceholders: undefined,
    breakpointFileKey: false,
    logpoints: { supported: true, grammar: 'debugpy', category: 'stdout', honoursCondition: true, hold: 'none', wire: 'native', check: 'checker' }, // #1265 / #1279 shares stdout
    functionBreakpointsVia: undefined,
    functionBreakpointsBindLate: undefined,
    describeUnboundBreakpoint: true,
    honoursNoDebug: true,
    terminateBeforeDisconnect: undefined,
    restartViaDapRequest: undefined,
    entryStopLaunchKey: undefined,
    launchTargetKeys: ['program', 'module', 'code'],
    exceptionFiltersForLaunch: true,
    normalizeExceptionTypeName: true,
    stepsByTokenPosition: undefined,
    wakesBeforePause: false,
    holdsBreakpointsWhilePauseArmed: undefined,
    childSessionStrategy: 'none',
    requiresCommandQueueing: false,
    childAdoption: { releaseLever: 'reject-request', childOutput: 'own-connection', closeChild: 'terminate' },
    defaultExceptionBreakMode: 'uncaught'
  },
  [DebugLanguage.RUBY]: {
    policyName: 'ruby',
    supportsFunctionBreakpoints: false,
    oneSourceBreakpointPerLine: undefined,
    threadPlaceholders: undefined,
    breakpointFileKey: false,
    logpoints: { supported: false },
    functionBreakpointsVia: undefined,
    functionBreakpointsBindLate: undefined,
    describeUnboundBreakpoint: true,
    honoursNoDebug: undefined,
    terminateBeforeDisconnect: undefined,
    restartViaDapRequest: undefined,
    entryStopLaunchKey: undefined,
    launchTargetKeys: undefined,
    exceptionFiltersForLaunch: false,
    normalizeExceptionTypeName: false,
    stepsByTokenPosition: undefined,
    wakesBeforePause: false,
    holdsBreakpointsWhilePauseArmed: undefined,
    childSessionStrategy: 'none',
    requiresCommandQueueing: false,
    childAdoption: undefined,
    defaultExceptionBreakMode: undefined
  },
  [DebugLanguage.JAVASCRIPT]: {
    policyName: 'js-debug',
    supportsFunctionBreakpoints: true,
    oneSourceBreakpointPerLine: undefined,
    threadPlaceholders: undefined,
    breakpointFileKey: true,
    logpoints: { supported: true, grammar: 'javascript', category: 'console', honoursCondition: true, hold: 'none', wire: 'condition', check: 'compile' },
    functionBreakpointsVia: 'cdp',
    functionBreakpointsBindLate: true,
    describeUnboundBreakpoint: false,
    honoursNoDebug: true,
    terminateBeforeDisconnect: undefined,
    restartViaDapRequest: undefined,
    entryStopLaunchKey: undefined,
    launchTargetKeys: undefined,
    exceptionFiltersForLaunch: false,
    normalizeExceptionTypeName: false,
    stepsByTokenPosition: undefined,
    wakesBeforePause: true,
    holdsBreakpointsWhilePauseArmed: true,
    childSessionStrategy: 'launchWithPendingTarget',
    requiresCommandQueueing: true,
    childAdoption: { releaseLever: 'throwaway-attach', childOutput: 'launch-session', closeChild: 'release' },
    defaultExceptionBreakMode: 'uncaught'
  },
  [DebugLanguage.RUST]: {
    policyName: 'rust',
    supportsFunctionBreakpoints: true,
    oneSourceBreakpointPerLine: true,
    threadPlaceholders: [{ id: 0, name: '', means: 'running' }], // CodeLLDB 1.12.3 debug_session.rs:677-700 (issue #1643)
    breakpointFileKey: false,
    logpoints: { supported: true, grammar: 'codelldb', category: 'console', honoursCondition: true, hold: 'engine', wire: 'native', check: 'guard' },
    functionBreakpointsVia: undefined,
    functionBreakpointsBindLate: undefined,
    describeUnboundBreakpoint: true,
    honoursNoDebug: undefined,
    terminateBeforeDisconnect: undefined,
    restartViaDapRequest: undefined,
    entryStopLaunchKey: undefined,
    launchTargetKeys: undefined,
    exceptionFiltersForLaunch: false,
    normalizeExceptionTypeName: false,
    stepsByTokenPosition: undefined,
    wakesBeforePause: false,
    holdsBreakpointsWhilePauseArmed: undefined,
    childSessionStrategy: 'none',
    requiresCommandQueueing: false,
    childAdoption: undefined,
    defaultExceptionBreakMode: 'uncaught'
  },
  [DebugLanguage.GO]: {
    policyName: 'go',
    sendAttachBeforeInitialized: true,
    supportsFunctionBreakpoints: true,
    oneSourceBreakpointPerLine: undefined,
    threadPlaceholders: [{ id: -1, name: 'Current', means: 'running' }, { id: 1, name: 'Dummy', means: 'unavailable' }], // Delve v1.27.2 server.go:767-781, 2169-2210 (issue #1643)
    breakpointFileKey: false,
    logpoints: { supported: true, grammar: 'delve', category: 'stdout', honoursCondition: true, hold: 'engine', wire: 'native', check: 'none' }, // Shares stdout (ordering concern like #1279)
    functionBreakpointsVia: undefined,
    functionBreakpointsBindLate: undefined,
    describeUnboundBreakpoint: false,
    honoursNoDebug: true,
    terminateBeforeDisconnect: undefined,
    restartViaDapRequest: undefined,
    entryStopLaunchKey: undefined,
    launchTargetKeys: undefined,
    exceptionFiltersForLaunch: false,
    normalizeExceptionTypeName: false,
    stepsByTokenPosition: undefined,
    wakesBeforePause: false,
    holdsBreakpointsWhilePauseArmed: undefined,
    childSessionStrategy: 'none',
    requiresCommandQueueing: false,
    childAdoption: undefined,
    defaultExceptionBreakMode: 'uncaught'
  },
  [DebugLanguage.JAVA]: {
    policyName: 'java',
    supportsFunctionBreakpoints: true,
    oneSourceBreakpointPerLine: undefined,
    threadPlaceholders: undefined,
    breakpointFileKey: false,
    logpoints: { supported: false },
    functionBreakpointsVia: undefined,
    functionBreakpointsBindLate: true,
    describeUnboundBreakpoint: false,
    honoursNoDebug: undefined,
    terminateBeforeDisconnect: undefined,
    restartViaDapRequest: undefined,
    entryStopLaunchKey: undefined,
    launchTargetKeys: undefined,
    exceptionFiltersForLaunch: false,
    normalizeExceptionTypeName: false,
    stepsByTokenPosition: undefined,
    wakesBeforePause: false,
    holdsBreakpointsWhilePauseArmed: undefined,
    childSessionStrategy: 'none',
    requiresCommandQueueing: false,
    childAdoption: undefined,
    defaultExceptionBreakMode: 'uncaught'
  },
  [DebugLanguage.DOTNET]: {
    policyName: 'dotnet',
    sendAttachBeforeInitialized: false,
    supportsFunctionBreakpoints: true,
    oneSourceBreakpointPerLine: undefined,
    threadPlaceholders: undefined,
    breakpointFileKey: false,
    logpoints: { supported: false },
    functionBreakpointsVia: undefined,
    functionBreakpointsBindLate: undefined,
    describeUnboundBreakpoint: false,
    honoursNoDebug: undefined,
    terminateBeforeDisconnect: undefined,
    restartViaDapRequest: undefined,
    entryStopLaunchKey: 'stopAtEntry',
    launchTargetKeys: undefined,
    exceptionFiltersForLaunch: false,
    normalizeExceptionTypeName: false,
    stepsByTokenPosition: undefined,
    wakesBeforePause: false,
    holdsBreakpointsWhilePauseArmed: undefined,
    childSessionStrategy: 'none',
    requiresCommandQueueing: false,
    childAdoption: undefined,
    defaultExceptionBreakMode: 'uncaught'
  },
  [DebugLanguage.CPP]: {
    policyName: 'cpp',
    sendAttachBeforeInitialized: true,
    supportsFunctionBreakpoints: true,
    oneSourceBreakpointPerLine: true,
    threadPlaceholders: [{ id: 0, name: '', means: 'running' }], // CodeLLDB 1.12.3 debug_session.rs:677-700 (issue #1643)
    breakpointFileKey: false,
    logpoints: { supported: true, grammar: 'codelldb', category: 'console', honoursCondition: true, hold: 'engine', wire: 'native', check: 'guard' },
    functionBreakpointsVia: undefined,
    functionBreakpointsBindLate: undefined,
    describeUnboundBreakpoint: true,
    honoursNoDebug: true,
    terminateBeforeDisconnect: undefined,
    restartViaDapRequest: undefined,
    entryStopLaunchKey: undefined,
    launchTargetKeys: undefined,
    exceptionFiltersForLaunch: false,
    normalizeExceptionTypeName: false,
    stepsByTokenPosition: undefined,
    wakesBeforePause: false,
    holdsBreakpointsWhilePauseArmed: undefined,
    childSessionStrategy: 'none',
    requiresCommandQueueing: false,
    childAdoption: undefined,
    defaultExceptionBreakMode: 'uncaught'
  },
  [DebugLanguage.COBOL]: {
    policyName: 'cobol',
    sendAttachBeforeInitialized: true,
    supportsFunctionBreakpoints: true,
    oneSourceBreakpointPerLine: undefined,
    threadPlaceholders: [{ id: 0, name: '', means: 'running' }], // CodeLLDB 1.12.3 debug_session.rs:677-700 (issue #1643)
    breakpointFileKey: false,
    logpoints: { supported: true, grammar: 'cobol', category: 'console', honoursCondition: true, hold: 'shim', wire: 'shim', check: 'condition-guard' }, // #759 shim interpolates logMessage; #1358 native conditions reach CodeLLDB
    functionBreakpointsVia: undefined,
    functionBreakpointsBindLate: true,
    describeUnboundBreakpoint: true,
    honoursNoDebug: true,
    terminateBeforeDisconnect: undefined,
    restartViaDapRequest: undefined,
    entryStopLaunchKey: undefined,
    launchTargetKeys: undefined,
    exceptionFiltersForLaunch: false,
    normalizeExceptionTypeName: false,
    stepsByTokenPosition: undefined,
    wakesBeforePause: false,
    holdsBreakpointsWhilePauseArmed: undefined,
    childSessionStrategy: 'none',
    requiresCommandQueueing: false,
    childAdoption: undefined,
    defaultExceptionBreakMode: 'uncaught'
  },
  [DebugLanguage.DART]: {
    policyName: 'dart',
    sendAttachBeforeInitialized: true,
    supportsFunctionBreakpoints: false,
    oneSourceBreakpointPerLine: undefined,
    threadPlaceholders: undefined,
    breakpointFileKey: false,
    logpoints: { supported: true, grammar: 'dart', category: 'console', honoursCondition: false, hold: 'sdk', wire: 'native', check: 'none' }, // #790 SDK ignores the condition and resumes the isolate
    functionBreakpointsVia: undefined,
    functionBreakpointsBindLate: undefined,
    describeUnboundBreakpoint: false,
    honoursNoDebug: true,
    terminateBeforeDisconnect: true,
    restartViaDapRequest: true,
    entryStopLaunchKey: undefined,
    launchTargetKeys: undefined,
    exceptionFiltersForLaunch: false,
    normalizeExceptionTypeName: false,
    stepsByTokenPosition: true,
    wakesBeforePause: false,
    holdsBreakpointsWhilePauseArmed: undefined,
    childSessionStrategy: 'none',
    requiresCommandQueueing: false,
    childAdoption: undefined,
    defaultExceptionBreakMode: 'uncaught'
  },
  [DebugLanguage.MOCK]: {
    policyName: 'mock',
    supportsFunctionBreakpoints: true,
    oneSourceBreakpointPerLine: undefined,
    threadPlaceholders: undefined,
    breakpointFileKey: false,
    logpoints: { supported: true, grammar: 'mock', category: 'console', honoursCondition: false, hold: 'none', wire: 'native', check: 'none' },
    functionBreakpointsVia: undefined,
    functionBreakpointsBindLate: undefined,
    describeUnboundBreakpoint: false,
    honoursNoDebug: undefined,
    terminateBeforeDisconnect: undefined,
    restartViaDapRequest: undefined,
    entryStopLaunchKey: undefined,
    launchTargetKeys: undefined,
    exceptionFiltersForLaunch: false,
    normalizeExceptionTypeName: false,
    stepsByTokenPosition: undefined,
    wakesBeforePause: false,
    holdsBreakpointsWhilePauseArmed: undefined,
    childSessionStrategy: 'none',
    requiresCommandQueueing: false,
    childAdoption: undefined,
    defaultExceptionBreakMode: 'uncaught'
  }
};

const LANGUAGES = Object.values(DebugLanguage);

/**
 * What every policy must return when it cannot name a scope it read locals
 * from. Taken from the shipped helper rather than restated here, so a change
 * to the empty shape cannot pass this file while breaking its callers.
 */
const EMPTY_EXTRACTION: LocalVariableExtraction = emptyLocalVariableExtraction();

/** `getLocalScopeName()` may return one name or several; callers treat both as a list. */
function normaliseScopeNames(policy: AdapterPolicy): string[] {
  const names = policy.getLocalScopeName?.();
  if (names === undefined) return [];
  return Array.isArray(names) ? names : [names];
}

describe('AdapterPolicy contract — dispatch', () => {
  it('maps every DebugLanguage to a real policy, never the placeholder', () => {
    for (const language of LANGUAGES) {
      const policy = getPolicyForLanguage(language);
      expect(policy, language).not.toBe(DefaultAdapterPolicy);
      expect(policy.name, language).not.toBe('default');
    }
  });

  it('gives every policy a unique name', () => {
    const names = LANGUAGES.map((language) => getPolicyForLanguage(language).name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('falls back to DefaultAdapterPolicy for an unknown language', () => {
    expect(getPolicyForLanguage('klingon')).toBe(DefaultAdapterPolicy);
    expect(getPolicyForLanguage('klingon').logpoints).toBeUndefined();
  });

  it('keeps message hooks, not condition guards, off an engine without logpoints (checked by typecheck:tests)', () => {
    // @ts-expect-error -- it has no log message to check (#1472)
    const checksMessages: LogpointPolicy = { supported: false, validate: () => undefined };
    // @ts-expect-error -- it has no log message to translate (#1472)
    const translatesMessages: LogpointPolicy = { supported: false, toWire: (bp) => ({ line: bp.line }) };
    const guardsConditions: LogpointPolicy = { supported: false, validateCondition: () => undefined, withholdFromWire: () => undefined };
    for (const policy of [checksMessages, translatesMessages, guardsConditions]) expect(policy.supported).toBe(false);
  });
});

describe.each(LANGUAGES)('AdapterPolicy contract — %s', (language) => {
  const policy = getPolicyForLanguage(language);
  const pinned = PINNED[language];

  // ===== 1. Identity =====

  it('declares the pinned policy name', () => {
    expect(policy.name).toBe(pinned.policyName);
  });

  // ===== 2. Reverse startDebugging is exactly "has a child session strategy" =====

  it('ties supportsReverseStartDebugging to childSessionStrategy', () => {
    expect(policy.childSessionStrategy).toBe(pinned.childSessionStrategy);
    expect(policy.supportsReverseStartDebugging).toBe(policy.childSessionStrategy !== 'none');
  });

  // ===== 2b. The session-tree adoption contract (issue #1081) =====

  it('pins the child-adoption contract', () => {
    if (pinned.childAdoption === undefined) {
      expect(policy.childAdoption).toBeUndefined();
      return;
    }
    expect(policy.childAdoption?.releaseLever).toBe(pinned.childAdoption.releaseLever);
    expect(policy.childAdoption?.childOutput).toBe(pinned.childAdoption.childOutput);
    expect(policy.childAdoption?.closeChild).toBe(pinned.childAdoption.closeChild);
    // A reporting adapter must be asked for the request form: it is the only one with a release lever.
    expect(policy.childAdoption?.advertiseStartDebugging).toBe(true);
  });

  it('combines the tree contract with in-session reverse adoption only when the program is itself a pending target', () => {
    // MinimalDapClient builds the single-target ChildSessionManager for a policy that
    // `supportsReverseStartDebugging`. A tree-contract policy gets one only when its program
    // arrives as the first pending target (js-debug, issue #1082); every connection it opens
    // after the root's runs the child-safe derivative, which never adopts in-session.
    if (policy.childAdoption !== undefined && policy.supportsReverseStartDebugging) {
      expect(policy.childSessionStrategy).toBe('launchWithPendingTarget');
      const childSafe = createChildSafePolicy(policy);
      expect(childSafe.supportsReverseStartDebugging).toBe(false);
      expect(childSafe.childSessionStrategy).toBe('none');
      expect(childSafe.childAdoption).toBe(policy.childAdoption);
    }
  });

  it('recognises its own child reports through the tree contract, and no other adapter’s', () => {
    const contract = policy.childAdoption;
    if (contract === undefined) {
      return;
    }
    const own = CHILD_REPORT_FIXTURES[language];
    expect(own, `a reporting policy needs a report fixture for ${language}`).toBeDefined();
    expect(contract.readChildReport(own!.request)).toMatchObject({ targetId: own!.targetId, name: own!.name });
    for (const [other, fixture] of Object.entries(CHILD_REPORT_FIXTURES)) {
      if (other !== language && fixture) {
        expect(contract.readChildReport(fixture.request), `${language} must not read ${other}'s report`).toBeUndefined();
      }
    }
    expect(contract.readChildReport({ seq: 1, type: 'request', command: 'runInTerminal', arguments: {} })).toBeUndefined();
    // The attach a child connection sends names the target the adapter named.
    const report = contract.readChildReport(own!.request)!;
    expect(JSON.stringify(contract.buildChildAttachArguments(report))).toContain(own!.targetId);
  });

  it('returns a child report only through the tree contract, unanswered', async () => {
    const fixture = CHILD_REPORT_FIXTURES[language] ?? CHILD_REPORT_FIXTURES[DebugLanguage.PYTHON]!;
    const context = {
      sendResponse: vi.fn(),
      createChildSession: vi.fn(async () => {}),
      activeChildren: new Map<string, unknown>(),
      // A program that is itself a pending target has been adopted already (js-debug): what
      // follows is a child of the tree.
      adoptedTargets: new Set<string>(policy.supportsReverseStartDebugging ? ['the-program'] : [])
    };
    const result = await policy.getDapClientBehavior().handleReverseRequest?.(fixture.request, context);
    if (policy.childAdoption === undefined) {
      expect(result?.childReport).toBeUndefined();
    } else {
      expect(result).toMatchObject({ handled: true, childReport: { targetId: fixture.targetId, name: fixture.name } });
      // The report is held by the worker, never answered by the policy.
      expect(context.sendResponse).not.toHaveBeenCalled();
      expect(context.createChildSession).not.toHaveBeenCalled();
    }
  });

  // ===== 3. Command queueing is all-or-nothing =====

  it('pairs command queueing with the handshake it implies', () => {
    // A policy that queues commands owns the whole DAP start sequence: the proxy worker's
    // built-in launch/attach flow does not run for it, so performHandshake is mandatory, and
    // the queue it built has to be drained by processQueuedCommands.
    expect(policy.requiresCommandQueueing()).toBe(pinned.requiresCommandQueueing);
    expect(Boolean(policy.performHandshake)).toBe(policy.requiresCommandQueueing());
    expect(Boolean(policy.processQueuedCommands)).toBe(policy.requiresCommandQueueing());
  });

  // ===== 4. Breakpoint capabilities =====

  // When a launch answers is the launcher's rule alone — the program's first
  // stop, its end, or a short hold (issues #823, #826). The hook a policy
  // used to answer that with is gone; js-debug's different answer is what
  // made the launch response mean something else for one language.
  it('has no say in when a launch is ready to be answered', () => {
    expect('isSessionReady' in policy).toBe(false);
  });

  it('declares the pinned breakpoint capabilities', () => {
    expect(policy.supportsFunctionBreakpoints).toBe(pinned.supportsFunctionBreakpoints);
    expect(policy.oneSourceBreakpointPerLine).toBe(pinned.oneSourceBreakpointPerLine);
    expect(policy.threadPlaceholders).toEqual(pinned.threadPlaceholders);
    expect(typeof policy.breakpointFileKey === 'function').toBe(pinned.breakpointFileKey);
  });

  it('pins logpoint delivery, wire format and synchronous refusals', () => {
    const actual = policy.logpoints;
    const expected = pinned.logpoints;
    expect(actual).toBeDefined();
    if (!expected.supported) {
      expect(actual).toEqual(expected);
      return;
    }
    const { wire, check, ...facts } = expected;
    expect(actual).toMatchObject(facts);
    expect(typeof actual?.toWire === 'function').toBe(wire !== 'native');
    const bp = { line: 3, condition: 'x > 1', logMessage: 'x={x}' };
    expect(toWireSourceBreakpoint({ ...bp }, policy)).toEqual(wire === 'condition'
      ? { line: 3, condition: expect.stringContaining('x > 1') }
      : bp);
    expect(typeof actual?.validate === 'function').toBe(check !== 'none');
    // Without a run checker or adapter-resolved backendVersion, only the JS
    // compiler can refuse synchronously; CodeLLDB's 1.12.3 guard declines to
    // assume an engine version until the adapter layer reports `'1.12.3'`.
    if (check === 'guard') {
      expect(actual?.validate?.(bp.logMessage)).toEqual({
        status: 'unchecked',
        note: expect.stringContaining('resolved CodeLLDB version is unknown')
      });
      const pinnedGate = { backendVersion: '1.12.3', runConfig: {} };
      expect(actual?.validate?.(bp.logMessage, undefined, undefined, pinnedGate)).toEqual({ status: 'runs' });
      expect(actual?.validate?.('x={x +}', undefined, undefined, pinnedGate)).toEqual(
        expect.objectContaining({ status: 'refused' })
      );
      expect(actual?.validate?.('{result:?}', undefined, undefined, pinnedGate)).toEqual(
        expect.objectContaining({ status: 'refused' })
      );
      expect(actual?.validateCondition?.('x > 1', undefined, pinnedGate)).toEqual({ status: 'runs' });
      expect(actual?.validateCondition?.('x.4294967296 == 1', undefined, pinnedGate)).toEqual(
        expect.objectContaining({ status: 'refused' })
      );
      expect(actual?.validate?.('{result:?}', undefined, undefined, { backendVersion: '1.13.0', runConfig: {} })).toEqual({
        status: 'unchecked',
        note: expect.stringContaining('1.13.0')
      });
      expect(typeof actual?.withholdFromWire).toBe('function');
      expect(actual?.withholdFromWire?.(bp, pinnedGate)).toBeUndefined();
      expect(actual?.withholdFromWire?.({ logMessage: '{result:?}' }, pinnedGate)).toMatch(
        /^Withheld \(not sent to CodeLLDB 1\.12\.3\):/
      );
      expect(actual?.withholdFromWire?.({ condition: 'x.4294967296 == 1' }, pinnedGate)).toMatch(
        /^Withheld \(not sent to CodeLLDB 1\.12\.3\):/
      );
      expect(actual?.withholdFromWire?.({ logMessage: '{result:?}' }, { backendVersion: '1.13.0', runConfig: {} })).toBeUndefined();
    } else if (check === 'condition-guard') {
      const pinnedGate = { backendVersion: '1.12.3', runConfig: {} };
      // COBOL's shim interpolates `logMessage` itself, so `logMessage` alone is never refused or withheld.
      expect(actual?.validate?.('{result:?}', undefined, undefined, pinnedGate)).toBeUndefined();
      expect(actual?.validate?.('LP {WS-TOTAL}', '/se x.4294967296 == 1', undefined, pinnedGate)).toEqual(
        expect.objectContaining({ status: 'refused' })
      );
      expect(actual?.validateCondition?.('WS-IDX == 0', undefined, pinnedGate)).toEqual({ status: 'runs' });
      expect(actual?.validateCondition?.('x.4294967296 == 1', undefined, pinnedGate)).toEqual(
        expect.objectContaining({ status: 'refused' })
      );
      expect(typeof actual?.withholdFromWire).toBe('function');
      expect(actual?.withholdFromWire?.({ logMessage: '{result:?}' }, pinnedGate)).toBeUndefined();
      expect(actual?.withholdFromWire?.({ condition: 'WS-IDX == 0' }, pinnedGate)).toBeUndefined();
      expect(actual?.withholdFromWire?.({ condition: 'x.4294967296 == 1' }, pinnedGate)).toMatch(
        /^Withheld \(not sent to CodeLLDB 1\.12\.3\):/
      );
      expect(
        actual?.withholdFromWire?.(
          { condition: 'x.4294967296 == 1' },
          { backendVersion: '1.12.3', runConfig: { expressions: 'native' } }
        )
      ).toBeUndefined();
      expect(
        actual?.withholdFromWire?.({ condition: 'x.4294967296 == 1' }, { backendVersion: '1.13.0', runConfig: {} })
      ).toContain('Unsupported COBOL breakpoint condition');
    } else {
      expect(actual?.withholdFromWire).toBeUndefined();
      expect(actual?.validate?.(bp.logMessage)).toEqual(check === 'compile' ? { status: 'runs' } : undefined);
      expect(actual?.validate?.('x={x +}')).toEqual(check === 'compile'
        ? expect.objectContaining({ status: 'refused' })
        : undefined);
    }
  });

  it('pins whether a noDebug launch turns the debugger off', () => {
    expect(policy.honoursNoDebug).toBe(pinned.honoursNoDebug);
    expect(policy.restartViaDapRequest).toBe(pinned.restartViaDapRequest);
  });

  it('pins whether shutdown sends DAP terminate ahead of the launch-mode disconnect (issue #885)', () => {
    expect(policy.terminateBeforeDisconnect).toBe(pinned.terminateBeforeDisconnect);
  });

  it('pins the launch key the adapter reads for an entry stop (issue #973)', () => {
    expect(policy.entryStopLaunchKey).toBe(pinned.entryStopLaunchKey);
  });

  it('pins the launch-config keys that name the launch target (issue #985)', () => {
    expect(policy.launchTargetKeys).toEqual(pinned.launchTargetKeys);
  });

  it('pins whether the exception filters depend on the launch config (issue #985)', () => {
    expect(typeof policy.exceptionFiltersForLaunch === 'function').toBe(pinned.exceptionFiltersForLaunch);
  });

  it('pins whether the policy undecorates the exception name its adapter reports (issue #985)', () => {
    expect(typeof policy.normalizeExceptionTypeName === 'function').toBe(pinned.normalizeExceptionTypeName);
  });

  it('pins whether the policy explains an attach-time unbound breakpoint message (issues #357, #1320)', () => {
    expect(typeof policy.describeUnboundBreakpoint === 'function').toBe(pinned.describeUnboundBreakpoint);
    if (!policy.describeUnboundBreakpoint) {
      return;
    }
    if ([DebugLanguage.CPP, DebugLanguage.RUST, DebugLanguage.COBOL].includes(language)) {
      const answer = { id: 7, line: 5, source: { path: '/fx/tick.cpp' }, verified: true, message: 'Resolved locations: 0' };
      expect(policy.normalizeBreakpointAnswer?.(answer)).toMatchObject({ ...answer, verified: false });
      expect(policy.describeUnboundBreakpoint({ outcome: 'syncFailed', message: answer.message, attachMode: true })).toBeUndefined();
      return;
    }
    const ownOutcome: UnboundBreakpointContext['outcome'] =
      language === DebugLanguage.PYTHON ? 'unverified' : 'syncFailed';
    const otherOutcome: UnboundBreakpointContext['outcome'] =
      language === DebugLanguage.PYTHON ? 'syncFailed' : 'unverified';
    const ownMessage =
      language === DebugLanguage.PYTHON
        ? 'Breakpoint in file that does not exist.'
        : '/host/app.rb is not available';
    const otherMessage =
      language === DebugLanguage.PYTHON
        ? '/host/app.rb is not available'
        : 'Breakpoint in file that does not exist.';

    const matchingContext: UnboundBreakpointContext = {
      outcome: ownOutcome,
      message: ownMessage,
      attachMode: true
    };
    const hint = policy.describeUnboundBreakpoint(matchingContext);
    expect(typeof hint).toBe('string');
    expect(hint!.length).toBeGreaterThan(0);
    expect(policy.describeUnboundBreakpoint({ outcome: otherOutcome, message: ownMessage, attachMode: true })).toBeUndefined();
    expect(policy.describeUnboundBreakpoint({ outcome: ownOutcome, message: ownMessage, attachMode: false })).toBeUndefined();
    expect(policy.describeUnboundBreakpoint({ outcome: ownOutcome, message: otherMessage, attachMode: true })).toBeUndefined();
    expect(policy.describeUnboundBreakpoint({ outcome: ownOutcome, message: 'Unbound breakpoint', attachMode: true })).toBeUndefined();
    expect(policy.describeUnboundBreakpoint({ outcome: ownOutcome, message: '', attachMode: true })).toBeUndefined();
  });

  it('pins whether step_over repeats a token-position step on the same line (issue #879)', () => {
    expect(policy.stepsByTokenPosition).toBe(pinned.stepsByTokenPosition);
  });

  it('pins how a pause on an idle program is made to land, and what waits for it (issue #1146)', () => {
    expect(typeof policy.pauseWakeExpression === 'string' && policy.pauseWakeExpression.length > 0).toBe(pinned.wakesBeforePause);
    expect(policy.holdsBreakpointsWhilePauseArmed).toBe(pinned.holdsBreakpointsWhilePauseArmed);
  });

  it('only claims a function-breakpoint delivery quirk when it supports them at all', () => {
    expect(policy.functionBreakpointsVia).toBe(pinned.functionBreakpointsVia);
    expect(policy.functionBreakpointsBindLate).toBe(pinned.functionBreakpointsBindLate);

    // 'cdp' delivery means our proxy arms them out of band, and bind-late means verified:false
    // at launch is expected — both are refinements of "supported", not substitutes for it.
    if (policy.functionBreakpointsVia === 'cdp') {
      expect(policy.supportsFunctionBreakpoints).toBe(true);
    }
    if (policy.functionBreakpointsBindLate) {
      expect(policy.supportsFunctionBreakpoints).toBe(true);
    }
  });

  // ===== 5. Initialization behavior =====

  it('returns a well-formed initialization behavior', () => {
    const behavior = policy.getInitializationBehavior();
    expect(behavior).toBeTypeOf('object');

    // Both modes must name a list. The list may legitimately be empty — cpp has no
    // uncaught-only LLDB filter — which the session layer reads as "mode unsupported here".
    const filters = behavior.exceptionFilters;
    expect(filters, 'every policy declares exception filters').toBeDefined();
    expect(Array.isArray(filters?.uncaught)).toBe(true);
    expect(Array.isArray(filters?.all)).toBe(true);

    // Pinned for every language, ruby's deliberate `undefined` included — guarding this on
    // "if defined" is how it would stop testing anything the day a policy dropped the field.
    expect(behavior.sendAttachBeforeInitialized).toBe(pinned.sendAttachBeforeInitialized);
    expect(behavior.defaultExceptionBreakMode).toBe(pinned.defaultExceptionBreakMode);

    if (behavior.defaultExceptionBreakMode !== undefined) {
      // Only launch sessions get a default, and 'uncaught' is the only sane one — 'all' would
      // pause on routine caught exceptions, 'none' is what omitting the field already means
      // (and names no filter list at all, which is why the mode has to be one of the two the
      // block above proved are arrays).
      expect(behavior.defaultExceptionBreakMode).toBe('uncaught');
      expect(Array.isArray(filters?.uncaught)).toBe(true);

      // Issue #1032: an 'uncaught' default over an empty table arms nothing, so the policy
      // has to say outright whether its engine stops at an uncaught exception anyway (cpp:
      // SIGABRT on POSIX, exit code 3 on Windows) — the launch answer promises a stop or
      // an exit from that word, and a policy that stays silent would promise the default.
      if (filters?.uncaught.length === 0) {
        expect(typeof behavior.stopsOnUncaughtWithoutFilter, 'an empty uncaught table under an uncaught default must pin stopsOnUncaughtWithoutFilter').toBe('boolean');
      }
    }
  });

  it('resolves every exception mode to an array of filter ids', () => {
    for (const mode of EXCEPTION_MODES) {
      const resolved = resolveExceptionFilters(policy, mode);
      expect(Array.isArray(resolved), mode).toBe(true);
      for (const filter of resolved) expect(typeof filter).toBe('string');
    }
    expect(resolveExceptionFilters(policy, 'none')).toEqual([]);
    expect(resolveExceptionFilters(policy, undefined)).toEqual([]);
  });

  // ===== 6. Local-variable extraction =====

  it('implements local-variable extraction and names its local scopes', () => {
    // The session layer's get_local_variables path calls both; a policy missing either
    // silently degrades to the generic scope scan.
    expect(policy.extractLocalVariables).toBeTypeOf('function');
    expect(policy.getLocalScopeName).toBeTypeOf('function');

    const names = normaliseScopeNames(policy);
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      expect(typeof name).toBe('string');
      expect(name.length).toBeGreaterThan(0);
    }
  });

  // ===== 7. Configuration surfaces =====

  it('returns usable configuration objects', () => {
    const dapConfig = policy.getDapAdapterConfiguration();
    expect(dapConfig.type).toBeTypeOf('string');
    expect(dapConfig.type.length).toBeGreaterThan(0);

    expect(policy.getDebuggerConfiguration()).toBeTypeOf('object');

    // A console-reported exit code (issue #753) is read from the adapter's own
    // console text only — never from debuggee stdout, never from arbitrary text.
    expect(policy.debuggeeExitCodeFromOutput?.('stdout', 'Process 1 has exited with status 7\n')).toBeUndefined();
    expect(policy.debuggeeExitCodeFromOutput?.('console', 'Hello, World!\n')).toBeUndefined();

    // Program-output contract for non-zero exit `outputTail` (issue #1277):
    // single optional `programOutput` object, with each member pinned to the
    // exact adapters whose engine/runtime requires it.
    const policiesWithProgramOutput = new Set<DebugLanguage>([
      DebugLanguage.JAVASCRIPT,
      DebugLanguage.JAVA,
      DebugLanguage.PYTHON,
      DebugLanguage.DART,
      DebugLanguage.COBOL,
      DebugLanguage.CPP,
      DebugLanguage.RUST
    ]);
    const policiesWithAdapterLine = new Set<DebugLanguage>([
      DebugLanguage.JAVASCRIPT,
      DebugLanguage.JAVA,
      DebugLanguage.COBOL,
      DebugLanguage.CPP,
      DebugLanguage.RUST
    ]);
    const policiesWithFatalErrorLine = new Set<DebugLanguage>([
      DebugLanguage.COBOL,
      DebugLanguage.CPP,
      DebugLanguage.RUST
    ]);

    expect(policy.programOutput !== undefined).toBe(policiesWithProgramOutput.has(language));
    expect(typeof policy.programOutput?.isAdapterLine === 'function').toBe(policiesWithAdapterLine.has(language));
    expect(policy.programOutput?.explicitConsoleIsProgram === true).toBe(language === DebugLanguage.DART);
    if (language !== DebugLanguage.DART) {
      expect(policy.programOutput?.explicitConsoleIsProgram).toBeUndefined();
    }
    expect(policy.programOutput?.causeLast === true).toBe(language === DebugLanguage.PYTHON);
    if (language !== DebugLanguage.PYTHON) {
      expect(policy.programOutput?.causeLast).toBeUndefined();
    }
    expect(typeof policy.programOutput?.isFatalErrorLine === 'function').toBe(policiesWithFatalErrorLine.has(language));

    // Ordinary program lines never false-match any hook.
    expect(policy.programOutput?.isAdapterLine?.('stdout', 'Hello, World!') ?? false).toBe(false);
    expect(policy.programOutput?.isAdapterLine?.('stderr', 'Error: uncaught on purpose') ?? false).toBe(false);
    expect(policy.programOutput?.isFatalErrorLine?.('Hello, World!') ?? false).toBe(false);

    const clientBehavior = policy.getDapClientBehavior();
    expect(clientBehavior).toBeTypeOf('object');
    if (clientBehavior.childInitTimeout !== undefined) {
      expect(clientBehavior.childInitTimeout).toBeGreaterThan(0);
    }

    const attachBehavior = policy.getAttachBehavior?.();
    if (attachBehavior !== undefined) {
      for (const [key, value] of Object.entries(attachBehavior)) {
        // The one non-boolean is the policy's own words for the resume-before-detach warning.
        expect(typeof value).toBe(key === 'resumeBeforeDetachReason' ? 'string' : 'boolean');
      }
    }
  });

  it('sends its launch as a DAP launch, except where the adapter only honours entry stops on attach (issue #798)', () => {
    // rdbg's `launch` handler goes nonstop unconditionally and only `attach`
    // reads `nonstop`; the rdbg process is spawned by us, so the "attach" is
    // to our own suspended child — and only when an entry stop was asked for,
    // since a debug gem older than 1.7.0 would hold the pause on attach.
    // Every other adapter launches as `launch`.
    const command = policy.getInitializationBehavior().launchRequestCommand;
    if (language === DebugLanguage.RUBY) {
      expect(typeof command).toBe('function');
      const choose = command as (launch: { stopOnEntry: boolean }) => 'launch' | 'attach';
      expect(choose({ stopOnEntry: true })).toBe('attach');
      expect(choose({ stopOnEntry: false })).toBe('launch');
    } else {
      expect(command).toBeUndefined();
    }
  });

  it('declares persistent local-attach child changes only for js-debug (#1288)', () => {
    const note = policy.childAdoption?.attachLeavesTargetChanged;
    if (language === DebugLanguage.JAVASCRIPT) {
      expect(note).toBe("Child debugging changed the target for the rest of its life: processes it starts later still load a file from this server's install through NODE_OPTIONS after detach; see the attach_to_process description.");
    } else {
      expect(note).toBeUndefined();
    }
  });

  it('asks for a resume before detach exactly where CodeLLDB on Windows needs one (issue #763)', () => {
    // ProcessWindows::DoDetach resumes every thread with the resume state its
    // last stop left behind; after a step that is "stepping", so the trap flag
    // is set for a thread no debugger watches and the process dies with
    // STATUS_SINGLE_STEP. The three CodeLLDB-backed policies declare the
    // pre-detach continue on win32 only; the worker applies it ahead of any
    // disconnect that leaves the target running, so rust — which has no
    // attach mode — reaches it through detach_from_process on a launch
    // session. No other policy declares it at all.
    const lldbEngines = new Set<DebugLanguage>([DebugLanguage.CPP, DebugLanguage.RUST, DebugLanguage.COBOL]);
    const attachBehavior = policy.getAttachBehavior?.();
    if (lldbEngines.has(language)) {
      expect(attachBehavior?.resumeBeforeDetach).toBe(process.platform === 'win32');
      if (process.platform === 'win32') {
        expect(attachBehavior?.resumeBeforeDetachReason).toContain('STATUS_SINGLE_STEP');
      }
      // The platform gate itself, independent of the host running the test.
      expect(getLldbAttachBehavior('win32')).toEqual({
        resumeBeforeDetach: true,
        resumeBeforeDetachReason: expect.stringContaining('STATUS_SINGLE_STEP')
      });
      expect(getLldbAttachBehavior('linux')).toEqual({ resumeBeforeDetach: false });
      expect(getLldbAttachBehavior('darwin')).toEqual({ resumeBeforeDetach: false });
    } else {
      expect(attachBehavior?.resumeBeforeDetach).toBeUndefined();
      expect(attachBehavior?.resumeBeforeDetachReason).toBeUndefined();
    }
  });

  it('declares where a source binds through a compiled file, and what links the two (issues #938/#950)', () => {
    // js-debug binds a .ts breakpoint through the generated .js, proved by its
    // map; the compiled languages bind through the artefact the transformed
    // launch names (the binary or DLL the engine runs, the .class on the
    // classpath), which is known only once a launch exists. Python, Ruby,
    // Dart and Mock run the file the breakpoint names and declare nothing.
    const expected = GENERATED_FILE_HOOKS[language];
    const hook = policy.generatedFileCandidates;
    if (!expected) {
      expect(hook).toBeUndefined();
      return;
    }
    expect(typeof hook).toBe('function');
    const bound = hook!.bind(policy);
    // No launch and a source nobody compiles: nothing, so no filesystem work follows.
    expect(bound({ sourcePath: '/p/a.py' })).toBeUndefined();
    // A launch, but a source this adapter does not compile: the extension gate.
    expect(bound({ ...expected.probe, sourcePath: '/p/a.py' })).toBeUndefined();
    const answer = bound(expected.probe);
    expect(answer, policy.name).toBeDefined();
    expect(answer!.length).toBeGreaterThan(0);
    expect(answer!.every(candidate => candidate.linkedBy === expected.linkedBy), JSON.stringify(answer)).toBe(true);
    expect(answer!.some(candidate => expected.candidate.test(candidate.path)), JSON.stringify(answer)).toBe(true);
  });

  it('pins step-in filter hints to the engines that filter step_into by default, worded conditionally (issues #1184, #1328)', () => {
    const launchOptOuts: Partial<Record<DebugLanguage, Record<string, unknown>>> = {
      [DebugLanguage.PYTHON]: { justMyCode: false },
      [DebugLanguage.JAVASCRIPT]: { justMyCode: false },
      [DebugLanguage.DOTNET]: { enableStepFiltering: false }
    };
    const policiesWithStepInFilter = new Set<DebugLanguage>([
      DebugLanguage.PYTHON,
      DebugLanguage.JAVASCRIPT,
      DebugLanguage.DOTNET,
      DebugLanguage.RUST
    ]);
    const hook = policy.describeStepInFilter;
    if (!policiesWithStepInFilter.has(language)) {
      expect(hook).toBeUndefined();
      return;
    }
    expect(typeof hook).toBe('function');
    const bound = hook!.bind(policy);
    const defaultHint = bound({ attachMode: false, launch: { dapLaunchArgs: { stopOnEntry: false, justMyCode: true } } });
    expect(defaultHint, policy.name).toBeTypeOf('string');
    expect(defaultHint!.length, policy.name).toBeGreaterThan(0);
    // Conditional wording so the hint stays true even when the stepped line had no call (#1281, #1328).
    expect(defaultHint).toMatch(/^If the line /);
    expect(defaultHint).toMatch(/\.$/);
    expect(defaultHint).not.toContain('No function was entered');

    const optOut = launchOptOuts[language];
    if (optOut) {
      expect(bound({ attachMode: false, launch: { dapLaunchArgs: optOut } }), policy.name).toBeUndefined();
      expect(
        bound({ attachMode: false, launch: { dapLaunchArgs: { justMyCode: true, enableStepFiltering: true }, adapterLaunchConfig: optOut } }),
        policy.name
      ).toBeUndefined();

      const adapterOptIn: Record<string, unknown> = Object.fromEntries(
        Object.keys(optOut).map((key) => [key, true])
      );
      expect(defaultHint, policy.name).toContain('dapLaunchArgs:');
      const overriddenByAdapter = bound({
        attachMode: false,
        launch: { dapLaunchArgs: optOut, adapterLaunchConfig: adapterOptIn }
      });
      expect(overriddenByAdapter, policy.name).toContain('adapterLaunchConfig:');
      expect(overriddenByAdapter, policy.name).not.toContain('dapLaunchArgs:');
    }

    const attachHint = bound({ attachMode: true });
    if (attachHint !== undefined) {
      expect(attachHint).toMatch(/^If the line /);
      expect(attachHint).not.toContain('dapLaunchArgs');
    }
  });

  // ===== 8. State lifecycle =====

  it('creates a fresh, uninitialized state on every call', () => {
    const first = policy.createInitialState();
    const second = policy.createInitialState();

    // Shared state would leak one session's progress into the next.
    expect(first).not.toBe(second);
    expect(first.initialized).toBe(false);
    expect(first.configurationDone).toBe(false);

    expect(policy.isInitialized(first)).toBe(false);
    expect(policy.isConnected(first)).toBe(false);
  });

  // ===== 9. Executable resolution =====

  it('honours an explicitly provided executable path', () => {
    expect(policy.resolveExecutablePath('/explicit/bin')).toBe('/explicit/bin');
  });

  // ===== 10. Adapter matching =====

  it('does not match an empty adapter command', () => {
    expect(policy.matchesAdapter({ command: '', args: [] })).toBe(false);
  });

  // ===== 11. Local-variable extraction: the edges =====

  it('returns the empty extraction when there is no scope to read', () => {
    const extract = policy.extractLocalVariables!;
    const frame: StackFrame = { id: 1, name: 'frame', file: 'file.src', line: 1 };

    // No frames at all, a frame whose scopes were never fetched, and a frame
    // whose scope list came back empty. None of the three can name a scope, so
    // none may report one either — `scopeRefs` is what the session layer
    // attributes truncation to, and a ref for a scope that supplied nothing
    // would report another scope's cuts as cuts in this response (issue #438).
    expect(extract([], {}, {})).toEqual(EMPTY_EXTRACTION);
    expect(extract([frame], {}, {})).toEqual(EMPTY_EXTRACTION);
    expect(extract([frame], { [frame.id]: [] }, {})).toEqual(EMPTY_EXTRACTION);
  });

  // ===== 12. Local-variable extraction: the data contract =====

  describe('local-variable extraction', () => {
    const ANCHOR_SCOPE_REF = 500;
    const CALLER_SCOPE_REF = 600;
    const anchor: StackFrame = { id: 1, name: 'anchor', file: 'anchor.src', line: 10 };
    const caller: StackFrame = { id: 2, name: 'caller', file: 'caller.src', line: 20 };

    // The policy's own first choice of local-scope name, so this fixture is
    // one every adapter recognises without the test knowing which.
    const localScopeName = normaliseScopeNames(policy)[0];
    const scopes: Record<number, DebugProtocol.Scope[]> = {
      [anchor.id]: [
        { name: localScopeName, variablesReference: ANCHOR_SCOPE_REF, expensive: false }
      ],
      [caller.id]: [
        { name: localScopeName, variablesReference: CALLER_SCOPE_REF, expensive: false }
      ]
    };

    // 'alpha' survives every policy's filter. The dunder is filtered by some
    // (python, go, LLDB) and kept by others, which is what makes it a usable
    // probe for the includeSpecial rule below without hard-coding a verdict.
    const plain: Variable = { name: 'alpha', value: '1', type: 'int', expandable: false };
    const specialish: Variable = { name: '__probe__', value: '2', type: 'int', expandable: false };
    const variables: Record<number, Variable[]> = {
      [ANCHOR_SCOPE_REF]: [plain, specialish],
      [CALLER_SCOPE_REF]: [{ name: 'callerOnly', value: '3', type: 'int', expandable: false }]
    };

    const extract = (frames: StackFrame[], includeSpecial?: boolean): LocalVariableExtraction =>
      policy.extractLocalVariables!(frames, scopes, variables, includeSpecial);

    it('returns the input variable objects and names the scope they came from', () => {
      const result = extract([anchor]);

      expect(result.variables.length).toBeGreaterThan(0);
      // Identity, not a copy: `toContain` compares by reference. The session
      // layer no longer relies on this, but a policy that rebuilt variables
      // would be silently dropping fields it does not know about.
      for (const variable of result.variables) {
        expect(variables[ANCHOR_SCOPE_REF]).toContain(variable);
      }

      expect(result.scopeRefs).toEqual([ANCHOR_SCOPE_REF]);
      const anchorRefs = scopes[anchor.id].map((scope) => scope.variablesReference);
      for (const ref of result.scopeRefs) {
        expect(anchorRefs).toContain(ref);
      }
    });

    it('anchors on the first frame and ignores the frames below it', () => {
      // The session layer re-anchors by slicing the frame list (issue #468);
      // that only works while a policy reads frames[0] and nothing else.
      expect(extract([anchor, caller])).toEqual(extract([anchor]));
    });

    it('only widens the names it returns when includeSpecial does not change the scope', () => {
      const plainResult = extract([anchor], false);
      const specialResult = extract([anchor], true);

      // `includeSpecial` governs which NAMES survive from the scopes a policy
      // selects - not which scopes it selects. A policy may legitimately land
      // on a different scope when its anchor scope is empty after filtering
      // (js-debug falls through an all-`this` Local to Closure, issue #548),
      // and then the two calls answer about different scopes and are not
      // comparable. Where the selected scopes ARE the same, the special result
      // has to be a superset.
      if (specialResult.scopeRefs.join() === plainResult.scopeRefs.join()) {
        for (const variable of plainResult.variables) {
          expect(specialResult.variables).toContain(variable);
        }
        expect(specialResult.variables.length).toBeGreaterThanOrEqual(plainResult.variables.length);
      } else {
        // The escape hatch is only available to a policy that actually moved
        // scope, never to one that just dropped variables on the floor.
        expect(specialResult.scopeRefs.length).toBeGreaterThan(0);
      }
    });

    it('reports no scope when the scope held no variables', () => {
      expect(policy.extractLocalVariables!([anchor], scopes, {})).toEqual(EMPTY_EXTRACTION);
    });
  });
});
