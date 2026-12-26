import { describe, expectTypeOf, it } from 'vitest';
import type { DebugResultData, LaunchResultData } from '../../../../src/session/session-manager-core.js';

describe('DebugResultData type contract (issue #590)', () => {
  it('stays closed over the result keys written by the session layer', () => {
    expectTypeOf<keyof DebugResultData>().toEqualTypeOf<
      | 'initProgress'
      | 'proxyLogPath'
      | 'proxyLogResource'
      | 'message'
      | 'warning'
      | 'pending'
      | 'dryRun'
      | 'command'
      | 'script'
      | 'reason'
      | 'stopOnEntrySuccessful'
      | 'toolchainValidation'
      | 'exitCode'
      | 'processEnded'
      | 'released'
      | 'connectionClosedBy'
      | 'detail'
      | 'unhitBreakpoints'
      | 'outputTail'
      | 'breakpointsReapplied'
      | 'outputReset'
      | 'hotRestart'
      | 'anchorResolution'
      | 'resumedBeforeDetach'
      | 'logMessageChecks'
    >();
  });

  it('the launch answer adds only the stop-answer fields — the landing plus the snapshot (issues #951/#982) — and the tree fields (issues #1081/#1150)', () => {
    expectTypeOf<keyof LaunchResultData>().toEqualTypeOf<
      keyof DebugResultData | 'location' | 'threadId' | 'note' | 'snapshot' | 'children' | 'childrenReleased' | 'childrenClosed' | 'pausedChild'
    >();
  });
});
