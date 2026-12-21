import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';
import * as path from 'path';
import { JsDebugAdapterPolicy, JS_PAUSE_WAKE_DELAY_MS } from '../../../packages/shared/src/interfaces/adapter-policy-js.js';
import type { AdapterPolicy, StopReasonContext } from '../../../packages/shared/src/interfaces/adapter-policy.js';

describe('JsDebugAdapterPolicy', () => {
  it('normalizes a requested attach pause while preserving real unrequested steps (#597)', () => {
    const normalize = JsDebugAdapterPolicy.normalizeStopReason!;
    const context = (pausePending: boolean, pauseSource?: 'user' | 'attach'): StopReasonContext => ({
      pausePending,
      ...(pauseSource ? { pauseSource } : {}),
      lineBreakpointCount: 0,
      functionBreakpointCount: 0
    });

    expect(normalize('step', { reason: 'step' }, context(true, 'attach'))).toBe('pause');
    expect(normalize('step', { reason: 'step' }, context(false))).toBeUndefined();
  });

  it('declares late-binding function breakpoints (issue #308)', () => {
    // CDP re-resolve at pauses for late-loaded modules: unverified at
    // launch is by design, so the launch-time unbound warning must skip js.
    expect(JsDebugAdapterPolicy.functionBreakpointsBindLate).toBe(true);
  });

  it('builds child start args with pending target id and defaults', () => {
    const result = JsDebugAdapterPolicy.buildChildStartArgs('pending-123', {});
    expect(result.command).toBe('attach');
    expect(result.args).toEqual(
      expect.objectContaining({
        __pendingTargetId: 'pending-123',
        type: 'pwa-node',
        continueOnAttach: true
      })
    );
  });

  it('marks pause child-required but leaves threads parent-fallbackable (issue #513)', () => {
    const behavior = JsDebugAdapterPolicy.getDapClientBehavior();
    // js-debug's root session acks 'pause' as a silent no-op, so a pause
    // falling back to the parent "succeeds" but no stop can ever land
    expect(behavior.childRequiredCommands?.has('pause')).toBe(true);
    // the parent's empty threads response is load-bearing for attach verify
    expect(behavior.childRequiredCommands?.has('threads')).toBe(false);
    // sanity: child-required commands must also be child-routed
    for (const cmd of behavior.childRequiredCommands ?? []) {
      expect(behavior.childRoutedCommands?.has(cmd)).toBe(true);
    }
  });

  it('identifies child readiness events', () => {
    expect(JsDebugAdapterPolicy.isChildReadyEvent({ event: 'thread' } as any)).toBe(true);
    expect(JsDebugAdapterPolicy.isChildReadyEvent({ event: 'stopped' } as any)).toBe(true);
    expect(JsDebugAdapterPolicy.isChildReadyEvent({ event: 'continued' } as any)).toBe(false);
  });

  it('filters internal stack frames when requested', () => {
    const frames = [
      { id: 1, file: '/app/index.js' },
      { id: 2, file: '/app/node_modules/module.js' },
      { id: 3, file: '<node_internals>/inspector' }
    ];

    // Issue #655: node_modules dependency frames are internal too.
    const filtered = JsDebugAdapterPolicy.filterStackFrames(frames as any, false);
    expect(filtered).toHaveLength(1);
    expect(filtered[0].file).toBe('/app/index.js');

    const includeAll = JsDebugAdapterPolicy.filterStackFrames(frames as any, true);
    expect(includeAll).toHaveLength(3);

    // No local fallback: an all-internal stack filters to [] and the
    // session-layer resolver restores the top frame (issue #346).
    expect(JsDebugAdapterPolicy.filterStackFrames!(frames.slice(1) as any, false)).toEqual([]);
  });

  it('normalizes a debugger statement, which js-debug reports as a pause, to a breakpoint stop (#672)', () => {
    const ctx = { pausePending: false, lineBreakpointCount: 0, functionBreakpointCount: 0 };
    expect(
      JsDebugAdapterPolicy.normalizeStopReason!('pause', { reason: 'pause', description: 'Paused on debugger statement' }, ctx)
    ).toBe('breakpoint');
    // An explicit pause keeps its reason.
    expect(JsDebugAdapterPolicy.normalizeStopReason!('pause', { reason: 'pause', description: 'Paused' }, ctx)).toBeUndefined();
    expect(JsDebugAdapterPolicy.normalizeStopReason!('pause', { reason: 'pause' }, ctx)).toBeUndefined();
  });

  describe("a first-stop 'debugger statement' pause is verified against the source line (issue #1097)", () => {
    // The body js-debug sends for a real `debugger;` AND for its leaked
    // module-entry break: identical, so only the line under the frame decides.
    const DEBUGGER_PAUSE = { reason: 'pause', description: 'Paused on debugger statement' };
    const firstLaunchStop: StopReasonContext = {
      pausePending: false,
      lineBreakpointCount: 1,
      functionBreakpointCount: 0,
      sessionMode: 'launch',
      firstStop: true,
      stopOnEntry: false
    };
    const needsLine = JsDebugAdapterPolicy.stopNeedsSourceLine!;

    it('asks for the line only for that shape, on the first stop of a launch that did not ask to stop on entry', () => {
      expect(needsLine('pause', DEBUGGER_PAUSE, firstLaunchStop)).toBe(true);
      expect(needsLine('pause', DEBUGGER_PAUSE, { ...firstLaunchStop, firstStop: false })).toBe(false);
      expect(needsLine('pause', DEBUGGER_PAUSE, { ...firstLaunchStop, stopOnEntry: true })).toBe(false);
      expect(needsLine('pause', DEBUGGER_PAUSE, { ...firstLaunchStop, sessionMode: 'attach' })).toBe(false);
      expect(needsLine('pause', DEBUGGER_PAUSE, { ...firstLaunchStop, pausePending: true, pauseSource: 'user' })).toBe(false);
      expect(needsLine('pause', { ...DEBUGGER_PAUSE, hitBreakpointIds: [7] }, firstLaunchStop)).toBe(false);
      // Other shapes are never ambiguous: a plain pause, a breakpoint hit, a step.
      expect(needsLine('pause', { reason: 'pause', description: 'Paused' }, firstLaunchStop)).toBe(false);
      expect(needsLine('breakpoint', { reason: 'breakpoint', hitBreakpointIds: [] }, firstLaunchStop)).toBe(false);
      expect(needsLine('step', { reason: 'step' }, firstLaunchStop)).toBe(false);
    });

    it("names a line without a debugger statement js-debug's module entry, and one with it a breakpoint", () => {
      const normalize = JsDebugAdapterPolicy.normalizeStopReason!;
      const at = (text: string): StopReasonContext => ({
        ...firstLaunchStop,
        topFrameLine: { path: '/w/cluster_parent.js', line: 9, text }
      });
      expect(normalize('pause', DEBUGGER_PAUSE, at('const WORKERS = 4;'))).toBe('entry');
      expect(normalize('pause', { ...DEBUGGER_PAUSE, hitBreakpointIds: [7] }, at('const WORKERS = 4;'))).toBe('breakpoint');
      expect(normalize('pause', DEBUGGER_PAUSE, at('debugger;'))).toBe('breakpoint');
      expect(normalize('pause', DEBUGGER_PAUSE, at('  debugger'))).toBe('breakpoint');
      expect(normalize('pause', DEBUGGER_PAUSE, at('if (x) { debugger; }'))).toBe('breakpoint');
      // The token anywhere on the line keeps the stop, a comment included:
      // the check only ever resumes on a line that cannot be a debugger statement.
      expect(normalize('pause', DEBUGGER_PAUSE, at('// debugger'))).toBe('breakpoint');
      // Nothing to go on (the policy did not ask, the read failed, the frame
      // had no path): the answer it always gave.
      expect(normalize('pause', DEBUGGER_PAUSE, firstLaunchStop)).toBe('breakpoint');
    });
  });

  it('recognizes async boundary frames (the sourceless line-0 separators) (#672)', () => {
    expect(JsDebugAdapterPolicy.isAsyncBoundaryFrame!({ id: 1, name: 'await', file: '<unknown_source>', line: 0 })).toBe(true);
    expect(JsDebugAdapterPolicy.isAsyncBoundaryFrame!({ id: 2, name: 'HTTPINCOMINGMESSAGE', file: '', line: 0 })).toBe(true);
    expect(JsDebugAdapterPolicy.isAsyncBoundaryFrame!({ id: 3, name: 'handle', file: '/app/x.js', line: 0 })).toBe(false);
    expect(JsDebugAdapterPolicy.isAsyncBoundaryFrame!({ id: 4, name: 'VM123', file: '<unknown_source>', line: 3 })).toBe(false);
  });

  describe('describeUnresolvedSource (issue #816)', () => {
    const hook = JsDebugAdapterPolicy.describeUnresolvedSource!;

    it('names the source map and the attach-side switch for an attach session', () => {
      const text = hook({ count: 2, files: ['../src/a.ts', '../src/b.ts'], attachMode: true });
      expect(text).toMatch(/They are source-mapped/);
      expect(text).toContain('adapterConfig.sourceMaps: false');
      expect(text).not.toContain('adapterLaunchConfig');
    });

    it('names the launch-side switch for a launch session', () => {
      const text = hook({ count: 1, files: ['../src/a.ts'], attachMode: false });
      expect(text).toMatch(/It is source-mapped/);
      expect(text).toContain('adapterLaunchConfig.sourceMaps: false');
      expect(text).not.toContain('adapterConfig.sourceMaps');
    });
  });

  describe('describePendingStop (issues #678, #1130)', () => {
    const hook = JsDebugAdapterPolicy.describePendingStop!;
    const depFrame = { id: 1, name: 'handle', file: 'C:\\app\\node_modules\\router\\index.js', line: 160 };
    const internalFrame = { id: 2, name: 'processTicksAndRejections', file: '<node_internals>/internal/process/task_queues', line: 95 };
    const userFrame = { id: 3, name: 'main', file: '/app/src/index.js', line: 12 };
    const launch = (dapLaunchArgs?: Record<string, unknown>, adapterLaunchConfig?: Record<string, unknown>) =>
      ({ ...(dapLaunchArgs ? { dapLaunchArgs } : {}), ...(adapterLaunchConfig ? { adapterLaunchConfig } : {}) });

    it('says nothing for attach sessions without a record of the stepper\'s (neither key is defaulted there)', () => {
      expect(hook({ operation: 'pause', attachMode: true })).toBeUndefined();
      expect(hook({ operation: 'step', attachMode: true, fromFrame: depFrame })).toBeUndefined();
      expect(hook({ operation: 'step', attachMode: true, fromFrame: userFrame, stepLeftStack: false })).toBeUndefined();
    });

    // A record exists only for a step the proxy's stepper served, which it
    // does for an attach whose smartStep is true as for a launch (review 8).
    it('gives an attach session the sentences the stepper\'s records carry, as a launch gets them', () => {
      const left = hook({ operation: 'step', attachMode: true, fromFrame: userFrame, stepLeftStack: true });
      expect(left).toBe(hook({ operation: 'step', attachMode: false, launch: {}, fromFrame: userFrame, stepLeftStack: true }));
      expect(left).toMatch(/left the frame it started in/);
      const walking = hook({ operation: 'step', attachMode: true, fromFrame: userFrame, stepWalking: { stepLimit: 512 } });
      expect(walking).toBe(hook({ operation: 'step', attachMode: false, launch: {}, fromFrame: userFrame, stepWalking: { stepLimit: 512 } }));
      expect(walking).toMatch(/walking through skipped code/);
      // A launch remedy is not offered to an attach: its skip configuration is the target's.
      expect(hook({ operation: 'step', attachMode: true, fromFrame: depFrame, stepLeftStack: true })).not.toMatch(/Relaunch/);
    });

    // js-debug's own stepper used to step away from a pause that landed in
    // skipped code, which is where an idle server always is (#678). It is
    // off for every session now, so a pause lands where the program is and
    // there is nothing of that kind to explain.
    describe('pause', () => {
      it.each([
        ['the default launch', {}],
        ['justMyCode off', launch({ justMyCode: false })],
        ['the stepper off', launch(undefined, { smartStep: false })],
        ['the stepper forced on', launch({ justMyCode: false }, { smartStep: true })],
        ['a caller skip list', launch(undefined, { skipFiles: ['**/node_modules/**'] })]
      ])('says nothing about a pending pause on %s: no stepper steps away from a pause any more', (_label, start) => {
        expect(hook({ operation: 'pause', attachMode: false, launch: start })).toBeUndefined();
      });
    });

    // The proxy's stepper never stops in skipped code: it steps out toward
    // the nearest frame of the program below, and with none it resumes the
    // program. A step still pending has run off the program's stack, or is
    // waiting on work in flight.
    describe('step', () => {
      it('explains a pending step issued from a skipped dependency frame, naming the frame and the remedy', () => {
        const text = hook({ operation: 'step', attachMode: false, launch: {}, fromFrame: depFrame });
        expect(text).toMatch(/issued from skipped code/);
        expect(text).toMatch(/router[\\/]index\.js:160/);
        expect(text).toMatch(/does not stop in skipped code/);
        expect(text).toMatch(/justMyCode: false/);
        // The old wording blamed js-debug's stepper, which is off.
        expect(text).not.toMatch(/smart-stepper/);
        expect(text).not.toMatch(/may never land/);
      });

      it('explains a pending step issued from a skipped Node-internals frame the same way', () => {
        const text = hook({ operation: 'step', attachMode: false, launch: {}, fromFrame: internalFrame });
        expect(text).toMatch(/issued from skipped code \(<node_internals>\/internal\/process\/task_queues:95\)/);
        expect(text).toMatch(/smartStep: false/);
        expect(text).not.toMatch(/smart-stepper/);
      });

      it('reads a bare node: frame as Node\'s own code too: the form js-debug has not rewritten to <node_internals>', () => {
        const bareInternalFrame = { id: 4, name: 'processTicksAndRejections', file: 'node:internal/process/task_queues', line: 95 };
        const text = hook({ operation: 'step', attachMode: false, launch: {}, fromFrame: bareInternalFrame });
        expect(text).toMatch(/issued from skipped code \(node:internal\/process\/task_queues:95\)/);
        expect(text).not.toMatch(/left the frame it started in/);
        // Under the same rule as the rewritten form: only while this launch skips Node's own code.
        expect(hook({ operation: 'step', attachMode: false, launch: launch(undefined, { skipFiles: ['**/node_modules/**'] }), fromFrame: bareInternalFrame, stepLeftStack: true }))
          .toMatch(/left the frame it started in/);
      });

      it('says of a pending step that the stepper ended by leaving the stack that it left its frame (I3)', () => {
        for (const fromFrame of [userFrame, undefined]) {
          const text = hook({ operation: 'step', attachMode: false, launch: {}, stepLeftStack: true, ...(fromFrame ? { fromFrame } : {}) });
          expect(text).toMatch(/left the frame it started in/);
          expect(text).toMatch(/event loop/);
          expect(text).toMatch(/wait_for_stop/);
          expect(text).not.toMatch(/issued from skipped code/);
          // The stepper resumed the program: the answer promises no landing.
          expect(text).toMatch(/this step will not land/);
          expect(text).not.toMatch(/when the step lands/);
        }
      });

      it('says nothing of a pending step still executing: a step_over of a long call in its own frame never left it (I3)', () => {
        for (const fromFrame of [userFrame, undefined]) {
          expect(hook({ operation: 'step', attachMode: false, launch: {}, ...(fromFrame ? { fromFrame } : {}) })).toBeUndefined();
          expect(hook({ operation: 'step', attachMode: false, launch: {}, stepLeftStack: false, ...(fromFrame ? { fromFrame } : {}) })).toBeUndefined();
        }
      });

      it('treats a frame as skipped only when this launch skips it', () => {
        // node_modules is not skipped without justMyCode, or on an internals-only list.
        expect(hook({ operation: 'step', attachMode: false, launch: launch(undefined, { skipFiles: ['<node_internals>/**'] }), fromFrame: depFrame, stepLeftStack: true }))
          .toMatch(/left the frame it started in/);
        // Internals are not skipped on a list that does not name them.
        expect(hook({ operation: 'step', attachMode: false, launch: launch(undefined, { skipFiles: ['**/node_modules/**'] }), fromFrame: internalFrame, stepLeftStack: true }))
          .toMatch(/left the frame it started in/);
      });

      it('says nothing when the session chose plain steps: the step lands where V8 lands', () => {
        expect(hook({ operation: 'step', attachMode: false, launch: launch({ justMyCode: false }), fromFrame: depFrame })).toBeUndefined();
        expect(hook({ operation: 'step', attachMode: false, launch: launch(undefined, { smartStep: false }), fromFrame: internalFrame })).toBeUndefined();
        // With a record that would otherwise carry a sentence: the gate is what silences it (review 8).
        expect(hook({ operation: 'step', attachMode: false, launch: launch(undefined, { smartStep: false }), fromFrame: userFrame, stepLeftStack: true })).toBeUndefined();
        expect(hook({ operation: 'step', attachMode: false, launch: launch({ justMyCode: false }), fromFrame: userFrame, stepWalking: { stepLimit: 512 } })).toBeUndefined();
      });

      it('lets adapterLaunchConfig win over dapLaunchArgs, as the launcher merge does', () => {
        // The same record either way: only the merge decides (review 8).
        expect(hook({ operation: 'step', attachMode: false, launch: launch({ justMyCode: true }, { smartStep: false }), fromFrame: userFrame, stepLeftStack: true })).toBeUndefined();
        expect(hook({ operation: 'step', attachMode: false, launch: launch({ justMyCode: false }, { smartStep: true }), fromFrame: userFrame, stepLeftStack: true })).toBeDefined();
      });

      // Round 3, decision 2: issue #1130 complained of a pending step_into
      // that blamed "a long-running call". A walk through skipped code that
      // outlasts the grace window (an engine step costs about 44 ms on Linux)
      // says what it is doing, and nothing it cannot know.
      describe('a step_into walking through skipped code', () => {
        const walking = (extra: Record<string, unknown> = {}) =>
          hook({ operation: 'step', attachMode: false, launch: {}, fromFrame: userFrame, stepWalking: { stepLimit: 512 }, ...extra });

        it('says the step is walking through skipped code toward the program\'s code, and what ends the walk', () => {
          const text = walking();
          expect(text).toMatch(/walking through skipped code/);
          expect(text).toMatch(/Node internals, node_modules, or files on skipFiles/);
          // It lands when the program's code is next on top, or steps out at its limit.
          expect(text).toMatch(/your program's code is next on top/);
          expect(text).toMatch(/512 engine steps/);
          expect(text).toMatch(/steps out/);
          // How to wait for the step is the lead's to say (ErrorMessages.stepNotLanded), once.
          expect(text).not.toMatch(/wait_for_stop/);
        });

        it('promises no landing: the walk can end with the program resumed, or the engine can lose the step', () => {
          const text = walking() ?? '';
          expect(text).toMatch(/resumed/);
          expect(text).not.toMatch(/will land|lands there|will stop/);
          // Worded as the stepper's last record, not as what it cannot see now.
          expect(text).toMatch(/last record/);
        });

        it('names the step limit only when the stepper sent one', () => {
          const text = hook({ operation: 'step', attachMode: false, launch: {}, fromFrame: userFrame, stepWalking: {} });
          expect(text).toMatch(/walking through skipped code/);
          expect(text).not.toMatch(/undefined/);
          expect(text).toMatch(/its step limit/);
        });

        it('wins over the sentence for a step issued from skipped code: the record says what the step is doing', () => {
          const text = hook({ operation: 'step', attachMode: false, launch: {}, fromFrame: depFrame, stepWalking: { stepLimit: 512 } });
          expect(text).toMatch(/walking through skipped code/);
          expect(text).not.toMatch(/issued from skipped code/);
        });

        it('says nothing of a walk once the latest record is another one', () => {
          expect(walking({ stepWalking: undefined })).toBeUndefined();
          expect(walking({ stepWalking: undefined, stepLeftStack: true })).toMatch(/left the frame it started in/);
        });
      });
    });
  });

  it('extracts local variables while excluding special entries', () => {
    const frames = [{ id: 1 }];
    const scopes = {
      1: [
        { name: 'Locals', variablesReference: 1 },
        { name: 'Global', variablesReference: 2 }
      ]
    };
    const variables = {
      1: [
        { name: 'foo', value: '1' },
        { name: 'this', value: '{}' },
        { name: '__proto__', value: '{}' },
        { name: '$internal', value: 'debug' }
      ]
    };

    const locals = JsDebugAdapterPolicy.extractLocalVariables(
      frames as any,
      scopes as any,
      variables as any
    );

    expect(locals.variables).toEqual([{ name: 'foo', value: '1' }]);
    // Global is on the frame but contributed nothing.
    expect(locals.scopeRefs).toEqual([1]);

    const withSpecial = JsDebugAdapterPolicy.extractLocalVariables(
      frames as any,
      scopes as any,
      variables as any,
      true
    );
    expect(withSpecial.variables.map(variable => variable.name)).toContain('this');
  });

  it("leaves a module transform's bindings out of the locals: Vite's SSR runner under vitest (issue #1215)", () => {
    const frames = [{ id: 1 }];
    const scopes = {
      1: [
        { name: 'Block', variablesReference: 2 },
        { name: 'Local', variablesReference: 1 },
        { name: 'Global', variablesReference: 3 }
      ]
    };
    const variables = {
      1: [
        { name: 'steps', value: '3' },
        { name: '__vite_ssr_import_0__', value: 'Module {McpErrorCode: <accessor>}' },
        { name: '__vite_ssr_import_12__', value: 'Module {fileLabel: <accessor>}' },
        { name: '__vite_ssr_exports__', value: '{}' },
        { name: '__vite_ssr_import_meta__', value: '{}' },
        { name: '__vite_ssr_dynamic_import__', value: 'f' },
        // A program's own name that merely looks alike stays.
        { name: '__vite_config', value: '{}' }
      ],
      // An inner block scope that holds nothing but the transform's bindings supplies nothing.
      2: [{ name: '__vite_ssr_import_3__', value: 'Module {ErrorMessages: <accessor>}' }]
    };

    const locals = JsDebugAdapterPolicy.extractLocalVariables(frames as any, scopes as any, variables as any);

    expect(locals.variables.map((variable) => variable.name)).toEqual(['steps', '__vite_config']);
    // The emptied scope is not a contributing scope: its truncation would be misattributed (#438).
    expect(locals.scopeRefs).toEqual([1]);

    const withSpecial = JsDebugAdapterPolicy.extractLocalVariables(frames as any, scopes as any, variables as any, true);
    expect(withSpecial.variables.map((variable) => variable.name)).toEqual(
      expect.arrayContaining(['__vite_ssr_import_0__', '__vite_ssr_exports__', '__vite_ssr_import_3__'])
    );
  });

  it('omits outer Block scopes listed after Local when Local has bindings, while falling back when Local is empty (issue #1252)', () => {
    const frames = [{ id: 1 }];
    const scopes = {
      1: [
        { name: 'Local', variablesReference: 1 },
        { name: 'Block', variablesReference: 2 },
        { name: 'Global', variablesReference: 3 }
      ]
    };
    const nonEmptyLocal = JsDebugAdapterPolicy.extractLocalVariables(
      frames as any,
      scopes as any,
      {
        1: [{ name: 'sessionId', value: "'s1'" }],
        2: [{ name: 'DEFAULT_HOLD_MS', value: '2000' }, { name: 'DebugLauncher', value: 'class DebugLauncher' }]
      } as any
    );
    expect(nonEmptyLocal.variables.map((variable) => variable.name)).toEqual(['sessionId']);
    expect(nonEmptyLocal.scopeRefs).toEqual([1]);

    const emptyLocal = JsDebugAdapterPolicy.extractLocalVariables(
      frames as any,
      scopes as any,
      {
        1: [{ name: 'this', value: 'undefined' }],
        2: [{ name: 'capturedConfig', value: '{ port: 3000 }' }]
      } as any
    );
    expect(emptyLocal.variables.map((variable) => variable.name)).toEqual(['capturedConfig']);
    expect(emptyLocal.scopeRefs).toEqual([2]);
  });

  it('does not relabel Global as locals when no Local or block scope exists (#595)', () => {
    const result = JsDebugAdapterPolicy.extractLocalVariables!(
      [{ id: 9 }] as any,
      { 9: [{ name: 'Global', variablesReference: 90, expensive: true }] } as any,
      { 90: [{ name: 'process', value: 'Process', variablesReference: 1 }] } as any
    );

    expect(result.variables).toEqual([]);
    expect(result.scopeRefs).toEqual([]);
    expect(result.note).toMatch(/get_scopes/);
    expect(result.note).toMatch(/get_variables/);
  });

  it('determines command queueing based on initialization state', () => {
    const state = JsDebugAdapterPolicy.createInitialState() as any;

    const beforeInit = JsDebugAdapterPolicy.shouldQueueCommand('launch', state);
    expect(beforeInit.shouldQueue).toBe(true);

    state.initializeResponded = true;
    const beforeConfig = JsDebugAdapterPolicy.shouldQueueCommand('setBreakpoints', state);
    expect(beforeConfig.shouldQueue).toBe(true);

    state.initialized = true;
    state.configurationDone = true;
    const afterConfig = JsDebugAdapterPolicy.shouldQueueCommand('threads', state);
    expect(afterConfig.shouldQueue).toBe(false);
  });

  it('orders queued commands in JS-specific order', () => {
    const commands = [
      { requestId: '1', dapCommand: 'launch' },
      { requestId: '2', dapCommand: 'configurationDone' },
      { requestId: '3', dapCommand: 'setBreakpoints' },
      { requestId: '4', dapCommand: 'evaluate' }
    ];

    const ordered = JsDebugAdapterPolicy.processQueuedCommands(commands);
    expect(ordered.map(cmd => cmd.dapCommand)).toEqual([
      'setBreakpoints',
      'configurationDone',
      'launch',
      'evaluate'
    ]);
  });

  it('tracks initialization state and connectivity', () => {
    const state = JsDebugAdapterPolicy.createInitialState() as any;
    expect(JsDebugAdapterPolicy.isConnected(state)).toBe(false);
    expect(JsDebugAdapterPolicy.isInitialized(state)).toBe(false);

    state.initializeResponded = true;
    JsDebugAdapterPolicy.updateStateOnEvent('initialized', {}, state);
    expect(JsDebugAdapterPolicy.isConnected(state)).toBe(true);
    expect(JsDebugAdapterPolicy.isInitialized(state)).toBe(true);
  });

  it('marks initialize response when updateStateOnResponse is invoked', () => {
    const state = JsDebugAdapterPolicy.createInitialState() as any;
    expect(state.initializeResponded).toBe(false);

    JsDebugAdapterPolicy.updateStateOnResponse?.('initialize', {}, state);
    expect(state.initializeResponded).toBe(true);
  });

  it('matches js-debug adapter commands and args', () => {
    expect(
      JsDebugAdapterPolicy.matchesAdapter({ command: 'node', args: ['--inspect', 'js-debug'] })
    ).toBe(true);
    expect(
      JsDebugAdapterPolicy.matchesAdapter({ command: 'python', args: ['-m', 'debugpy.adapter'] })
    ).toBe(false);
  });

  it('provides initialization behavior and defaults', () => {
    const behavior = JsDebugAdapterPolicy.getInitializationBehavior();
    expect(behavior.deferConfigDone).toBe(true);
    expect(behavior.addRuntimeExecutable).toBe(true);

    expect(JsDebugAdapterPolicy.requiresCommandQueueing()).toBe(true);
    expect(JsDebugAdapterPolicy.resolveExecutablePath()).toBe('node');
    expect(JsDebugAdapterPolicy.resolveExecutablePath('/custom/node')).toBe('/custom/node');
  });

  describe('performHandshake', () => {
    it('executes launch flow when proxy is running', async () => {
      vi.useFakeTimers();
      const events = new EventEmitter();
      const sendDapRequest = vi.fn().mockResolvedValue({});

      const proxyManager = Object.assign(events, {
        isRunning: () => true,
        sendDapRequest,
        removeListener: events.removeListener.bind(events)
      });

      const context = {
        proxyManager,
        sessionId: 'session-1',
        dapLaunchArgs: { stopOnEntry: true },
        scriptPath: '/workspace/app.js',
        scriptArgs: ['--flag'],
        breakpoints: new Map([
          ['bp1', { file: '/workspace/app.js', line: 12 }]
        ])
      };

      const handshakePromise = JsDebugAdapterPolicy.performHandshake(context as any);
      await Promise.resolve();
      events.emit('dap-event', 'initialized', {});
      await vi.advanceTimersByTimeAsync(0);
      await handshakePromise;
      vi.useRealTimers();

      expect(sendDapRequest).toHaveBeenCalledWith('initialize', expect.any(Object));
      expect(sendDapRequest).toHaveBeenCalledWith('setExceptionBreakpoints', { filters: [] });
      expect(sendDapRequest).toHaveBeenCalledWith(
        'setBreakpoints',
        expect.objectContaining({
          source: { path: '/workspace/app.js' },
          breakpoints: [{ line: 12 }]
        })
      );
      expect(sendDapRequest).toHaveBeenCalledWith('configurationDone', {});
      expect(sendDapRequest.mock.calls.some(([cmd]) => cmd === 'launch')).toBe(true);
    });

    it('sends handshake logpoints as compiled conditions, never as a logMessage (issues #235, #850)', async () => {
      vi.useFakeTimers();
      const events = new EventEmitter();
      const sendDapRequest = vi.fn().mockResolvedValue({});

      const proxyManager = Object.assign(events, {
        isRunning: () => true,
        sendDapRequest,
        removeListener: events.removeListener.bind(events)
      });

      const context = {
        proxyManager,
        sessionId: 'session-1',
        dapLaunchArgs: { stopOnEntry: false },
        scriptPath: '/workspace/app.js',
        breakpoints: new Map([
          ['bp1', { file: '/workspace/app.js', line: 12, logMessage: 'x is {x}' }]
        ])
      };

      const handshakePromise = JsDebugAdapterPolicy.performHandshake(context as any);
      await Promise.resolve();
      events.emit('dap-event', 'initialized', {});
      await vi.advanceTimersByTimeAsync(0);
      await handshakePromise;
      vi.useRealTimers();

      const call = sendDapRequest.mock.calls.find(([cmd]) => cmd === 'setBreakpoints');
      expect(call).toBeDefined();
      const sent = (call![1] as { breakpoints: Array<Record<string, unknown>> }).breakpoints;
      expect(sent).toHaveLength(1);
      expect(sent[0].line).toBe(12);
      expect(sent[0].logMessage).toBeUndefined();
      expect(sent[0].condition).toContain('__mcpDebuggerLogpoint');
      expect(sent[0].condition).toContain('"x is "');
    });

    describe('the attach branch is keyed on the request (issue #896)', () => {
      // The MCP path reaches the policy with the transformed config as
      // launchConfig (websocketAddress beside `port: undefined`); an embedder
      // may pass the same keys in dapLaunchArgs.
      const runHandshake = async (
        dapLaunchArgs: Record<string, unknown>,
        launchConfig: Record<string, unknown> | undefined,
        sendDapRequest = vi.fn().mockResolvedValue({})
      ) => {
        vi.useFakeTimers();
        const events = new EventEmitter();
        const proxyManager = Object.assign(events, {
          isRunning: () => true,
          sendDapRequest,
          removeListener: events.removeListener.bind(events)
        });
        const context = {
          proxyManager,
          sessionId: 'session-896',
          dapLaunchArgs,
          scriptPath: 'attach://remote',
          scriptArgs: [],
          breakpoints: new Map(),
          launchConfig
        };
        const outcome = JsDebugAdapterPolicy.performHandshake(context as any).then(
          () => 'resolved' as const,
          (error: unknown) => error
        );
        await Promise.resolve();
        events.emit('dap-event', 'initialized');
        await vi.advanceTimersByTimeAsync(0);
        const result = await outcome;
        vi.useRealTimers();
        return { result, sendDapRequest, events };
      };

      it('takes the attach flow for request: attach with a websocketAddress and no port', async () => {
        const { result, sendDapRequest } = await runHandshake(
          { request: 'attach', type: 'pwa-node' },
          { request: 'attach', host: '127.0.0.1', port: undefined, websocketAddress: 'ws://127.0.0.1:9229/abc-def' }
        );

        expect(result).toBe('resolved');
        const attach = sendDapRequest.mock.calls.find(([cmd]) => cmd === 'attach');
        expect(attach).toBeDefined();
        expect(attach![1]).toEqual(expect.objectContaining({
          request: 'attach',
          websocketAddress: 'ws://127.0.0.1:9229/abc-def',
          continueOnAttach: true,
          attachExistingChildren: false
        }));
        expect(attach![1]).not.toHaveProperty('port');
        expect(attach![1]).not.toHaveProperty('address');
        expect(attach![1]).not.toHaveProperty('program');
        expect(sendDapRequest.mock.calls.some(([cmd]) => cmd === 'launch')).toBe(false);
      });

      it.each([
        { port: 9229 },
        { websocketAddress: 'ws://127.0.0.1:9229/abc-def' }
      ].flatMap(target => [false, true].flatMap(autoAttachChildProcesses =>
        [false, true].map(transformed => ({ target, autoAttachChildProcesses, transformed }))
      )))('pins the existing-child scan off with $target, auto-attach $autoAttachChildProcesses, transformed $transformed', async ({ target, autoAttachChildProcesses, transformed }) => {
        const args = { request: 'attach', type: 'pwa-node', ...target, autoAttachChildProcesses, attachExistingChildren: true };
        const { result, sendDapRequest } = await runHandshake(args, transformed ? args : undefined);
        expect(result).toBe('resolved');
        expect(sendDapRequest).toHaveBeenCalledWith('attach', expect.objectContaining({
          attachExistingChildren: false,
          autoAttachChildProcesses
        }));
      });

      it('refuses a port-less attach without a websocketAddress instead of launching', async () => {
        const { result, sendDapRequest, events } = await runHandshake(
          { request: 'attach', type: 'pwa-node' },
          { request: 'attach' }
        );

        expect(result).toBeInstanceOf(Error);
        expect((result as Error).message).toMatch(/needs a port .* or a websocketAddress/);
        expect(sendDapRequest.mock.calls.some(([cmd]) => cmd === 'attach' || cmd === 'launch')).toBe(false);
        expect(events.listenerCount('dap-event')).toBe(0);
      });

      it('keeps address and port beside a websocketAddress when both are given: js-debug dials the URL', async () => {
        const { sendDapRequest } = await runHandshake(
          { request: 'attach', type: 'pwa-node' },
          { request: 'attach', host: '127.0.0.1', port: 9229, websocketAddress: 'ws://127.0.0.1:9229/abc-def' }
        );

        expect(sendDapRequest).toHaveBeenCalledWith('attach', expect.objectContaining({
          websocketAddress: 'ws://127.0.0.1:9229/abc-def',
          address: '127.0.0.1',
          port: 9229
        }));
      });

      it('accepts a numeric-string port from an embedder', async () => {
        const { result, sendDapRequest } = await runHandshake({ request: 'attach', port: '9229', type: 'pwa-node' }, undefined);

        expect(result).toBe('resolved');
        expect(sendDapRequest).toHaveBeenCalledWith('attach', expect.objectContaining({ port: 9229, address: '127.0.0.1' }));
      });

      it('rethrows the attach request rejection instead of swallowing it', async () => {
        const rejection = Object.assign(new Error('Could not connect to debug target at http://localhost:9229'), { name: 'DapResponseError' });
        const sendDapRequest = vi.fn().mockImplementation(async (cmd: string) => {
          if (cmd === 'attach') throw rejection;
          return {};
        });

        const { result } = await runHandshake({ request: 'attach', attachSimplePort: 9229, type: 'pwa-node' }, undefined, sendDapRequest);

        expect(result).toBe(rejection);
      });

      it('rethrows the launch request rejection instead of swallowing it', async () => {
        const rejection = new Error('launch refused');
        const sendDapRequest = vi.fn().mockImplementation(async (cmd: string) => {
          if (cmd === 'launch') throw rejection;
          return {};
        });

        const { result } = await runHandshake({ request: 'launch', type: 'pwa-node' }, undefined, sendDapRequest);

        expect(result).toBe(rejection);
      });
    });
  });

  describe('logpoints.toWire (issues #850, #861)', () => {
    it('compiles a logpoint into a condition and keeps the user condition inside it', () => {
      const wire = JsDebugAdapterPolicy.logpoints.toWire!({ line: 3, logMessage: 'n={n}', condition: 'n > 1' });
      expect(wire.line).toBe(3);
      expect(wire.logMessage).toBeUndefined();
      expect(wire.condition).toContain('__mcpDebuggerLogpoint');
      expect(wire.condition).toContain('\nn > 1\n');
    });

    it('passes plain breakpoints through unchanged, suspendPolicy included', () => {
      expect(JsDebugAdapterPolicy.logpoints.toWire!({ line: 3 })).toEqual({ line: 3 });
      expect(JsDebugAdapterPolicy.logpoints.toWire!({ line: 3, condition: 'x', suspendPolicy: 'thread' }))
        .toEqual({ line: 3, condition: 'x', suspendPolicy: 'thread' });
    });

    it('falls back to the plain wire form when the logpoint does not compile, so the adapter reports it', () => {
      expect(JsDebugAdapterPolicy.logpoints.toWire!({ line: 3, logMessage: 'n={n +}' }))
        .toEqual({ line: 3, logMessage: 'n={n +}' });
    });

    it('validates a logMessage and condition up front (issue #853), in the verdict shape (issue #1334)', () => {
      expect(JsDebugAdapterPolicy.logpoints.validate!('n={n}', 'n > 1')).toEqual({ status: 'runs' });
      expect(JsDebugAdapterPolicy.logpoints.validate!('n={n +}')).toEqual({ status: 'refused', reason: expect.stringMatching(/Unexpected token/) });
      expect(JsDebugAdapterPolicy.logpoints.validate!('n={n}', 'n >=')).toEqual({ status: 'refused', reason: expect.stringMatching(/condition/) });
    });

    it('answers synchronously and never asks a checker: its compile is its own (issue #1334)', () => {
      const ask = vi.fn();
      const policy: AdapterPolicy = JsDebugAdapterPolicy;
      const verdict = policy.logpoints!.validate!('n={n +}', undefined, { ask });
      expect(verdict).not.toBeInstanceOf(Promise);
      expect(ask).not.toHaveBeenCalled();
    });

    it('does not miss an initialized event emitted before the initialize response settles (issue #242)', async () => {
      vi.useFakeTimers();
      try {
        const events = new EventEmitter();
        // js-debug can emit 'initialized' before the initialize response is
        // processed; the handshake must not burn its 10s window when that happens.
        const sendDapRequest = vi.fn().mockImplementation((cmd: string) => {
          if (cmd === 'initialize') {
            events.emit('dap-event', 'initialized', {});
          }
          return Promise.resolve({});
        });

        const proxyManager = Object.assign(events, {
          isRunning: () => true,
          sendDapRequest,
          removeListener: events.removeListener.bind(events)
        });

        const context = {
          proxyManager,
          sessionId: 'session-3',
          dapLaunchArgs: { stopOnEntry: false },
          scriptPath: '/workspace/app.js',
          scriptArgs: [],
          breakpoints: new Map()
        };

        const handshakePromise = JsDebugAdapterPolicy.performHandshake(context as any);
        let done = false;
        handshakePromise.then(() => { done = true; });
        await vi.advanceTimersByTimeAsync(0);

        expect(done).toBe(true);
        expect(events.listenerCount('dap-event')).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('removes the initialized listener when the wait times out (issue #242)', async () => {
      vi.useFakeTimers();
      try {
        const events = new EventEmitter();
        const sendDapRequest = vi.fn().mockResolvedValue({});

        const proxyManager = Object.assign(events, {
          isRunning: () => true,
          sendDapRequest,
          removeListener: events.removeListener.bind(events)
        });

        const context = {
          proxyManager,
          sessionId: 'session-4',
          dapLaunchArgs: { stopOnEntry: false },
          scriptPath: '/workspace/app.js',
          scriptArgs: [],
          breakpoints: new Map()
        };

        const handshakePromise = JsDebugAdapterPolicy.performHandshake(context as any);
        let done = false;
        handshakePromise.then(() => { done = true; });
        // Never emit 'initialized' — the 10s timeout path must still complete
        // the handshake and must not leak the dap-event listener.
        await vi.advanceTimersByTimeAsync(10000);

        expect(done).toBe(true);
        expect(events.listenerCount('dap-event')).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('uses attach flow when attach port provided', async () => {
      vi.useFakeTimers();
      const events = new EventEmitter();
      const sendDapRequest = vi.fn().mockResolvedValue({});

      const proxyManager = Object.assign(events, {
        isRunning: () => true,
        sendDapRequest,
        removeListener: events.removeListener.bind(events)
      });

      const context = {
        proxyManager,
        sessionId: 'session-2',
        dapLaunchArgs: { request: 'attach', attachSimplePort: 9229, type: 'pwa-node' },
        scriptPath: '/workspace/app.js',
        scriptArgs: [],
        breakpoints: new Map()
      };

      const handshakePromise = JsDebugAdapterPolicy.performHandshake(context as any);
      await Promise.resolve();
      events.emit('dap-event', 'initialized');
      await vi.advanceTimersByTimeAsync(0);
      await handshakePromise;
      vi.useRealTimers();

      expect(sendDapRequest).toHaveBeenCalledWith(
        'attach',
        expect.objectContaining({ request: 'attach', port: 9229 })
      );
      expect(sendDapRequest.mock.calls.some(([cmd]) => cmd === 'launch')).toBe(false);
    });

    it('defaults an untransformed attach to no bootloader for future children and preserves explicit intent', async () => {
      const runAttachHandshake = async (dapLaunchArgs: Record<string, unknown>, launchConfig?: Record<string, unknown>) => {
        vi.useFakeTimers();
        try {
          const events = new EventEmitter();
          const sendDapRequest = vi.fn().mockResolvedValue({});
          const proxyManager = Object.assign(events, {
            isRunning: () => true,
            sendDapRequest,
            removeListener: events.removeListener.bind(events)
          });
          const context = {
            proxyManager,
            sessionId: 'session-501',
            dapLaunchArgs,
            launchConfig,
            scriptPath: '/workspace/app.js',
            scriptArgs: [],
            breakpoints: new Map()
          };

          const handshakePromise = JsDebugAdapterPolicy.performHandshake(context as any);
          await Promise.resolve();
          events.emit('dap-event', 'initialized');
          await vi.advanceTimersByTimeAsync(0);
          await handshakePromise;

          const attachCall = sendDapRequest.mock.calls.find(([cmd]) => cmd === 'attach');
          return attachCall?.[1] as Record<string, unknown>;
        } finally {
          vi.useRealTimers();
        }
      };

      const defaulted = await runAttachHandshake({
        request: 'attach', attachSimplePort: 9229, type: 'pwa-node'
      });
      // Embedders bypassing the transform use the same default as the adapter:
      // do not inject a bootloader for future children unless explicitly enabled.
      expect(defaulted.autoAttachChildProcesses).toBe(false);

      const transformed = await runAttachHandshake({ request: 'attach', port: 9229 }, {
        request: 'attach', port: 9229, autoAttachChildProcesses: true
      });
      expect(transformed.autoAttachChildProcesses).toBe(true);

      const optedIn = await runAttachHandshake({ request: 'attach', port: 9229, autoAttachChildProcesses: true });
      expect(optedIn.autoAttachChildProcesses).toBe(true);

      const optedOut = await runAttachHandshake({
        request: 'attach', attachSimplePort: 9229, type: 'pwa-node',
        autoAttachChildProcesses: false
      });
      expect(optedOut.autoAttachChildProcesses).toBe(false);

      // Issue #655: the same self-containment for resolveSourceMapLocations.
      expect(defaulted.resolveSourceMapLocations).toEqual(['**', '!**/node_modules/**']);
      const callerList = await runAttachHandshake({
        request: 'attach', attachSimplePort: 9229, type: 'pwa-node',
        resolveSourceMapLocations: ['/app/**']
      });
      expect(callerList.resolveSourceMapLocations).toEqual(['/app/**']);
      const callerNull = await runAttachHandshake({
        request: 'attach', attachSimplePort: 9229, type: 'pwa-node',
        resolveSourceMapLocations: null
      });
      expect(callerNull.resolveSourceMapLocations).toBeNull();
    });
  });
});

describe('JsDebugAdapterPolicy and a pause on an idle program (issue #1146)', () => {
    /** Evaluate the wake expression against a stand-in `setTimeout`, the way the target would. */
    const runWake = (setTimeoutStub: (...args: unknown[]) => unknown): unknown =>
      new Function('setTimeout', `return ${JsDebugAdapterPolicy.pauseWakeExpression}`)(setTimeoutStub);

    it('wakes with exactly one no-op timer, sized by the exported delay, and unrefs it', () => {
      const unref = vi.fn();
      const setTimeoutStub = vi.fn(() => ({ unref }));

      const value = runWake(setTimeoutStub);

      expect(setTimeoutStub).toHaveBeenCalledTimes(1);
      const [callback, delay] = setTimeoutStub.mock.calls[0] as unknown as [() => unknown, number];
      expect(delay).toBe(JS_PAUSE_WAKE_DELAY_MS);
      expect(callback()).toBeUndefined();
      expect(unref).toHaveBeenCalledTimes(1);
      // Nothing for the adapter to render or keep alive.
      expect(value).toBeUndefined();
    });

    it('does not throw where a timer handle has no unref (a number, or nothing)', () => {
      expect(() => runWake(() => 42)).not.toThrow();
      expect(() => runWake(() => undefined)).not.toThrow();
    });

    it('swallows what a replaced setTimeout throws, so the debugger never stops on its own expression', () => {
      // Launches break on uncaught exceptions by default; an uncaught throw
      // from this expression would itself be reported as a stop.
      expect(() => runWake(() => { throw new Error('timers are not available here'); })).not.toThrow();
      expect(() => runWake(() => ({ unref() { throw new Error('no unref'); } }))).not.toThrow();
    });

    it('contains no debugger statement and nothing but the one timer call', () => {
      const expression = JsDebugAdapterPolicy.pauseWakeExpression!;
      expect(expression).not.toMatch(/\bdebugger\b/);
      expect(expression.match(/setTimeout\(/g)).toHaveLength(1);
      expect(expression).not.toMatch(/setInterval|setImmediate|require\(|import\(/);
    });

    it('leaves no name behind in the target: the expression declares nothing global', () => {
      const expression = JsDebugAdapterPolicy.pauseWakeExpression!;
      expect(expression.startsWith('(function(){')).toBe(true);
      expect(expression.endsWith('})()')).toBe(true);
      expect(expression).not.toMatch(/globalThis|window\.|global\./);
    });

    it('sizes the delay to outlast the round trip that arms the pause, without making an idle pause slow', () => {
      expect(JS_PAUSE_WAKE_DELAY_MS).toBeGreaterThanOrEqual(100);
      expect(JS_PAUSE_WAKE_DELAY_MS).toBeLessThanOrEqual(500);
    });

    it('holds breakpoint requests while a pause is armed', () => {
      expect(JsDebugAdapterPolicy.holdsBreakpointsWhilePauseArmed).toBe(true);
    });
});

describe('JsDebugAdapterPolicy.performHandshake workspace root and pauseForSourceMap (issue #699)', () => {
  async function launchArgsFor(context: Record<string, unknown>): Promise<Record<string, unknown>> {
    vi.useFakeTimers();
    try {
      const events = new EventEmitter();
      const sendDapRequest = vi.fn().mockResolvedValue({});
      const proxyManager = Object.assign(events, {
        isRunning: () => true,
        sendDapRequest,
        removeListener: events.removeListener.bind(events)
      });
      const handshakePromise = JsDebugAdapterPolicy.performHandshake({
        proxyManager,
        sessionId: 'session-699',
        breakpoints: new Map(),
        ...context
      } as any);
      await Promise.resolve();
      events.emit('dap-event', 'initialized', {});
      await vi.advanceTimersByTimeAsync(0);
      await handshakePromise;
      const launch = sendDapRequest.mock.calls.find(([cmd]) => cmd === 'launch');
      expect(launch, 'launch was sent').toBeDefined();
      return launch![1] as Record<string, unknown>;
    } finally {
      vi.useRealTimers();
    }
  }

  it('derives a workspace root for the program and leaves pauseForSourceMap off for a .js program', async () => {
    const args = await launchArgsFor({ dapLaunchArgs: { stopOnEntry: false }, scriptPath: '/workspace/app.js', scriptArgs: [] });
    // no package.json under a path that does not exist: the program directory
    expect(args.__workspaceFolder).toBe('/workspace');
    expect(args.pauseForSourceMap).toBe(false);
  });

  it('keeps pauseForSourceMap on for a TypeScript program run through a transpiler', async () => {
    const args = await launchArgsFor({ dapLaunchArgs: { stopOnEntry: false }, scriptPath: '/workspace/app.ts', scriptArgs: [] });
    expect(args.pauseForSourceMap).toBe(true);
  });

  it('leaves an explicit __workspaceFolder and pauseForSourceMap from the launch config untouched', async () => {
    const args = await launchArgsFor({
      dapLaunchArgs: { stopOnEntry: false },
      scriptPath: '/workspace/app.js',
      scriptArgs: [],
      launchConfig: { program: '/workspace/app.js', cwd: '/workspace', __workspaceFolder: '/root', pauseForSourceMap: true }
    });
    expect(args.__workspaceFolder).toBe('/root');
    expect(args.pauseForSourceMap).toBe(true);
  });

  it('honours the same two keys from dapLaunchArgs when the launch config lacks them (embedder path)', async () => {
    const args = await launchArgsFor({
      dapLaunchArgs: { stopOnEntry: false, __workspaceFolder: '/from-args', pauseForSourceMap: true },
      scriptPath: '/workspace/app.js',
      scriptArgs: []
    });
    expect(args.__workspaceFolder).toBe('/from-args');
    expect(args.pauseForSourceMap).toBe(true);
  });
});

describe('JsDebugAdapterPolicy.generatedFileCandidates (issue #938)', () => {
  const hook = JsDebugAdapterPolicy.generatedFileCandidates!;
  // An absolute project root on either platform (C:\proj or /proj).
  const P = path.resolve(path.sep, 'proj');
  const at = (...parts: string[]) => path.join(P, ...parts);
  /** A candidate the core may trust only once its `.map` names the source. */
  const gen = (...parts: string[]) => ({ path: at(...parts), linkedBy: 'sourceMap' as const });

  it('declines every source js-debug does not bind through a source map', () => {
    for (const name of ['a.js', 'a.mjs', 'a.cjs', 'a.jsx', 'a.py', 'a.d.ts', 'a.d.mts', 'a.d.cts']) {
      expect(hook({ sourcePath: at('src', name) }), name).toBeUndefined();
    }
  });

  it('answers the sibling .js for a TypeScript source asked for with the path alone (the applicability probe)', () => {
    expect(hook({ sourcePath: at('src', 'a.ts') })).toEqual([gen('src', 'a.js')]);
    expect(hook({ sourcePath: at('src', 'B.TS') })).toEqual([gen('src', 'B.js')]);
  });

  it('declines when the launched program is itself a TypeScript source: tsx, ts-node and type stripping build nothing to be stale (issue #950)', () => {
    for (const program of [at('src', 'main.ts'), at('src', 'main.mts'), at('src', 'main.cts'), at('src', 'main.tsx')]) {
      expect(hook({ sourcePath: at('src', 'a.ts'), program, launchConfig: { program } }), program).toBeUndefined();
    }
  });

  it('declines when the launched program is a runner under node_modules: vitest, jest and mocha transform sources in memory (issue #950)', () => {
    const program = at('node_modules', 'vitest', 'vitest.mjs');
    expect(hook({ sourcePath: at('src', 'a.ts'), program, launchConfig: { program } })).toBeUndefined();
  });

  it('keeps answering under a launched .js program: that is the build the source binds through', () => {
    const program = at('dist', 'main.js');
    expect(hook({ sourcePath: at('src', 'a.ts'), program, launchConfig: { program } })).toEqual([gen('src', 'a.js')]);
  });

  it('places the tsconfig outDir candidates first: rootDir-relative, config-dir-relative, then the sibling, deduplicated', () => {
    const candidates = hook({
      sourcePath: at('src', 'a', 'b.ts'),
      tsconfig: { dir: P, outDir: 'dist', rootDir: 'src' }
    });
    expect(candidates).toEqual([
      gen('dist', 'a', 'b.js'),        // outDir/<rel from rootDir>; the src/-stripped form coincides and is deduped
      gen('dist', 'src', 'a', 'b.js'), // outDir/<rel from the tsconfig dir>
      gen('src', 'a', 'b.js')          // sibling
    ]);
  });

  it('strips a leading src/ ahead of the config-dir-relative form when the tsconfig names no rootDir', () => {
    const candidates = hook({ sourcePath: at('src', 'a.ts'), tsconfig: { dir: P, outDir: 'dist' } });
    expect(candidates).toEqual([gen('dist', 'a.js'), gen('dist', 'src', 'a.js'), gen('src', 'a.js')]);
  });

  it('leaves out the rootDir candidate for a source outside rootDir', () => {
    const candidates = hook({ sourcePath: at('tests', 'a.ts'), tsconfig: { dir: P, outDir: 'dist', rootDir: 'src' } });
    expect(candidates).toEqual([gen('dist', 'tests', 'a.js'), gen('tests', 'a.js')]);
  });

  it('resolves outDir and rootDir against the tsconfig directory and accepts absolute ones', () => {
    const candidates = hook({
      sourcePath: at('pkg', 'src', 'a.ts'),
      tsconfig: { dir: at('pkg'), outDir: at('out-abs'), rootDir: 'src' }
    });
    expect(candidates?.[0]?.path).toBe(at('out-abs', 'a.js'));
  });

  it('tries the conventional out dirs under the package when no tsconfig names an outDir', () => {
    const candidates = hook({ sourcePath: at('src', 'a.ts'), packageDir: P });
    expect(candidates).toEqual([
      gen('dist', 'a.js'), gen('dist', 'src', 'a.js'),
      gen('build', 'a.js'), gen('build', 'src', 'a.js'),
      gen('out', 'a.js'), gen('out', 'src', 'a.js'),
      gen('lib', 'a.js'), gen('lib', 'src', 'a.js'),
      gen('src', 'a.js')
    ]);
  });

  it('ignores the conventional out dirs once a tsconfig names an outDir', () => {
    const candidates = hook({ sourcePath: at('src', 'a.ts'), tsconfig: { dir: P, outDir: 'dist' }, packageDir: P })!;
    expect(candidates.some(candidate => candidate.path.includes(`${path.sep}build${path.sep}`))).toBe(false);
    expect(candidates[0].path).toBe(at('dist', 'a.js'));
  });

  it('maps .mts to .mjs, .cts to .cjs and .tsx to .js', () => {
    expect(hook({ sourcePath: at('a.mts') })).toEqual([gen('a.mjs')]);
    expect(hook({ sourcePath: at('a.cts') })).toEqual([gen('a.cjs')]);
    expect(hook({ sourcePath: at('a.tsx') })).toEqual([gen('a.js')]);
  });
});

describe('JsDebugAdapterPolicy and the session tree (issue #1082)', () => {
  const contract = JsDebugAdapterPolicy.childAdoption;
  const pendingId = 'a1b2c3d4e5f60718293a4b5c';
  const configuration = { type: 'pwa-node', name: 'child.js [4242]', __pendingTargetId: pendingId };
  const report = (seq: number, cfg: Record<string, unknown> = configuration) =>
    ({ seq, type: 'request', command: 'startDebugging', arguments: { request: 'launch', configuration: cfg } }) as never;
  const context = (adopted: string[] = []) => ({
    sendResponse: vi.fn(),
    createChildSession: vi.fn(async () => {}),
    activeChildren: new Map<string, unknown>(),
    adoptedTargets: new Set<string>(adopted)
  });

  it('pins the measured facts: throwaway release, output on the launch session, close releases', () => {
    expect(contract).toMatchObject({
      advertiseStartDebugging: true,
      releaseLever: 'throwaway-attach',
      childOutput: 'launch-session',
      closeChild: 'release'
    });
  });

  it('reads a report off a startDebugging with a pending target id, and nothing else', () => {
    expect(contract.readChildReport(report(1))).toEqual({ targetId: pendingId, name: 'child.js [4242]', configuration });
    // A report with no usable name is labelled by its target.
    expect(contract.readChildReport(report(2, { type: 'pwa-node', __pendingTargetId: pendingId }))?.name).toBe(`target ${pendingId.slice(0, 8)}`);
    expect(contract.readChildReport(report(3, { type: 'pwa-node', name: 'x' }))).toBeUndefined();
    expect(contract.readChildReport({ seq: 4, type: 'request', command: 'runInTerminal', arguments: {} } as never)).toBeUndefined();
    expect(contract.readChildReport({ seq: 5, type: 'request', command: 'startDebugging' } as never)).toBeUndefined();
  });

  it('attaches a child with the measured second-connection body, forwarding an attach root’s extras only', () => {
    const child = contract.readChildReport(report(1))!;
    expect(contract.buildChildAttachArguments(child)).toEqual({
      type: 'pwa-node',
      request: 'attach',
      __pendingTargetId: pendingId,
      continueOnAttach: true
    });
    // A launch root's keys (program, cwd, …) never ride into the child.
    expect(contract.buildChildAttachArguments(child, { request: 'launch', program: '/w/parent.js', skipFiles: ['<node_internals>/**'] })).toEqual({
      type: 'pwa-node',
      request: 'attach',
      __pendingTargetId: pendingId,
      continueOnAttach: true
    });
    // An attach root's forwardable extras do (issue #466); its connection keys do not.
    expect(contract.buildChildAttachArguments(child, { request: 'attach', port: 9229, address: 'localhost', localRoot: '/l', remoteRoot: '/r', sourceMaps: true })).toEqual({
      localRoot: '/l',
      remoteRoot: '/r',
      sourceMaps: true,
      request: 'attach',
      type: 'pwa-node',
      __pendingTargetId: pendingId,
      continueOnAttach: true
    });
  });

  it('adopts the first pending target in-session (the program) and hands every later one up as a child report, unanswered', async () => {
    const behavior = JsDebugAdapterPolicy.getDapClientBehavior();

    const first = context();
    const program = await behavior.handleReverseRequest!(report(1, { ...configuration, __pendingTargetId: 'the-program' }), first);
    expect(program).toMatchObject({ handled: true, createChildSession: true, childConfig: { pendingId: 'the-program' } });
    expect(program.childReport).toBeUndefined();
    expect(first.sendResponse).toHaveBeenCalledTimes(1);
    expect(first.adoptedTargets.has('the-program')).toBe(true);

    const later = await behavior.handleReverseRequest!(report(2), first);
    expect(later).toEqual({ handled: true, childReport: { targetId: pendingId, name: 'child.js [4242]', configuration } });
    expect(first.sendResponse).toHaveBeenCalledTimes(1);
    expect(first.adoptedTargets.has(pendingId)).toBe(false);

    // A re-sent request for the program itself is still acked and not a child.
    const resent = await behavior.handleReverseRequest!(report(3, { ...configuration, __pendingTargetId: 'the-program' }), first);
    expect(resent).toEqual({ handled: true });
    expect(first.sendResponse).toHaveBeenCalledTimes(2);
  });
});

describe('JsDebugAdapterPolicy.describeStepInFilter (issue #1328)', () => {
  const hook = JsDebugAdapterPolicy.describeStepInFilter;
  const launch = (dapLaunchArgs?: Record<string, unknown>, adapterLaunchConfig?: Record<string, unknown>) => ({
    dapLaunchArgs,
    adapterLaunchConfig
  });

  it('conditionally explains Node internals and node_modules skipping on the default launch', () => {
    const text = hook({ attachMode: false });
    expect(text).toBe(
      'If the line called into Node internals or node_modules, the debugger ran through that skipped code without stopping; ' +
        'pass dapLaunchArgs: { justMyCode: false } to step into it.'
    );
    expect(hook({ attachMode: false, launch: launch({ justMyCode: true }) })).toBe(text);
  });

  it('returns undefined when stepping through skipped code is off or skipFiles is empty, and on attach', () => {
    expect(hook({ attachMode: false, launch: launch({ justMyCode: false }) })).toBeUndefined();
    expect(hook({ attachMode: false, launch: launch({ justMyCode: true }, { smartStep: false }) })).toBeUndefined();
    expect(hook({ attachMode: false, launch: launch({ skipFiles: [] }) })).toBeUndefined();
    expect(hook({ attachMode: true })).toBeUndefined();
    expect(hook({ attachMode: true, launch: launch({ justMyCode: true }) })).toBeUndefined();
  });

  it('names adapterLaunchConfig in the remedy when adapterLaunchConfig decides justMyCode', () => {
    const fromAdapter = hook({
      attachMode: false,
      launch: launch({ justMyCode: false }, { justMyCode: true })
    });
    expect(fromAdapter).toBe(
      'If the line called into Node internals or node_modules, the debugger ran through that skipped code without stopping; ' +
        'pass adapterLaunchConfig: { justMyCode: false } to step into it.'
    );
    expect(hook({ attachMode: false, launch: launch(undefined, { justMyCode: true }) })).toBe(fromAdapter);
    expect(hook({ attachMode: false, launch: launch({ justMyCode: true }, { sourceMaps: true }) })).toContain(
      'pass dapLaunchArgs: { justMyCode: false }'
    );
  });

  it('tailors the skipped target and remedy when smartStep or skipFiles was overridden explicitly', () => {
    const forcedSmartStep = hook({ attachMode: false, launch: launch({ justMyCode: false }, { smartStep: true }) });
    expect(forcedSmartStep).toContain('Node internals');
    expect(forcedSmartStep).not.toContain('node_modules');
    expect(forcedSmartStep).toContain('pass adapterLaunchConfig: { smartStep: false } (with dapLaunchArgs: { justMyCode: false })');

    const bothFromAdapter = hook({ attachMode: false, launch: launch({ justMyCode: false }, { justMyCode: true, smartStep: true }) });
    expect(bothFromAdapter).toContain('pass adapterLaunchConfig: { smartStep: false, justMyCode: false }');

    const bothFromDap = hook({ attachMode: false, launch: launch({ smartStep: true }) });
    expect(bothFromDap).toContain('pass dapLaunchArgs: { smartStep: false, justMyCode: false }');

    const onlyNodeModules = hook({ attachMode: false, launch: launch({ skipFiles: ['**/node_modules/**'] }) });
    expect(onlyNodeModules).toContain('node_modules');
    expect(onlyNodeModules).not.toContain('Node internals');
    expect(onlyNodeModules).toContain('pass dapLaunchArgs: { justMyCode: false } (and remove the pattern from skipFiles)');

    const skipFilesFromAdapter = hook({
      attachMode: false,
      launch: launch({ justMyCode: false }, { justMyCode: true, skipFiles: ['**/node_modules/**'] })
    });
    expect(skipFilesFromAdapter).toContain(
      'pass adapterLaunchConfig: { justMyCode: false } (and remove the pattern from adapterLaunchConfig.skipFiles)'
    );

    const customGlobs = hook({ attachMode: false, launch: launch({ skipFiles: ['**/vendor/**'], smartStep: true }) });
    expect(customGlobs).toContain('files matching skipFiles');
    expect(customGlobs).toContain('remove the pattern from skipFiles and set smartStep: false');

    const customGlobsFromAdapter = hook({
      attachMode: false,
      launch: launch(undefined, { skipFiles: ['**/vendor/**'], smartStep: true })
    });
    expect(customGlobsFromAdapter).toContain(
      'remove the pattern from adapterLaunchConfig.skipFiles and set adapterLaunchConfig.smartStep: false'
    );
  });
});
