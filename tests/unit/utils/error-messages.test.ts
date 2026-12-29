import { stepEnding } from '../../../src/session/endings/composer.js';
import { describe, it, expect } from 'vitest';
import { ErrorMessages } from '../../../src/utils/error-messages.js';
import { getErrorMessage } from '../../../src/errors/debug-errors.js';

describe('ErrorMessages', () => {
  it('builds dap request timeout message with command and timeout', () => {
    const message = ErrorMessages.dapRequestTimeout('stackTrace', 10);
    expect(message).toContain('stackTrace');
    expect(message).toContain('10s');
    expect(message).toContain('The operation may still take effect.');
    expect(ErrorMessages.dapRequestNoAnswerWithin('next', 400, 250)).toContain('The operation may still take effect.');
  });

  it('names the way back for every kind of session, not restart_debugging for all of them (issue #1213)', () => {
    // restart_debugging replays a launch: it refuses an attach session and a child session.
    const message = ErrorMessages.dapRequestTimeout('threads', 25);
    expect(message).toContain("did not respond to 'threads' request within 25s");
    expect(message).not.toContain('Try restart_debugging');
    expect(message).toContain('restart_debugging if this session was started with start_debugging');
    expect(message).toContain('attach_to_process if it was attached (restart_debugging refuses an attach session)');
    expect(message).toContain('a child session comes back with its parent');
  });

  it('builds dap request timeout hint naming the timeout tool arg', () => {
    const message = ErrorMessages.dapRequestTimeoutHint();
    expect(message).toContain("'timeout'");
    expect(message).toContain('ms');
  });

  it('builds proxy initialization timeout message', () => {
    const message = ErrorMessages.proxyInitTimeout(30);
    expect(message).toContain('30s');
    expect(message).toMatch(/debug proxy/i);
  });

  describe('stage-aware proxy initialization timeout (issue #493)', () => {
    const invariantPrefix = 'Debug proxy initialization did not complete within 30s.';

    it('keeps the install hint only for the no-progress case', () => {
      const message = ErrorMessages.proxyInitTimeout(30, { transportConnected: false });
      expect(message).toContain(invariantPrefix);
      expect(message).toContain('installed and accessible');
    });

    it('names the outstanding request and adapter PID after a connected handshake stalls', () => {
      const message = ErrorMessages.proxyInitTimeout(30, {
        transportConnected: true,
        pendingCommand: 'initialize',
        adapterPid: 52875
      });
      expect(message).toContain(invariantPrefix);
      expect(message).toContain('"initialize" request never received a response');
      expect(message).toContain('PID 52875');
      expect(message).toContain('not a missing install');
      expect(message).not.toContain('installed and accessible');
    });

    it('omits the PID note in connect mode (no adapter process)', () => {
      const message = ErrorMessages.proxyInitTimeout(30, {
        transportConnected: true,
        pendingCommand: 'attach'
      });
      expect(message).toContain('"attach" request never received a response');
      expect(message).not.toContain('PID');
    });

    it('reports a connected handshake with no outstanding request as a stall, not a bad install', () => {
      const message = ErrorMessages.proxyInitTimeout(30, {
        transportConnected: true,
        adapterPid: 4242
      });
      expect(message).toContain(invariantPrefix);
      expect(message).toContain('stalled before completing');
      expect(message).toContain('PID 4242');
      expect(message).not.toContain('installed and accessible');
    });

    it('reports spawned-but-never-connected distinctly', () => {
      const message = ErrorMessages.proxyInitTimeout(30, {
        transportConnected: false,
        adapterPid: 999
      });
      expect(message).toContain('spawned (PID 999)');
      expect(message).toContain('never established');
      expect(message).not.toContain('installed and accessible');
    });
  });

  it('builds step still-running message', () => {
    const message = ErrorMessages.stepStillRunning(5);
    expect(message).toContain('5s');
    expect(message).toContain('still executing');
  });

  it('builds pause pending message', () => {
    const message = ErrorMessages.pausePending(5);
    expect(message).toContain('5s');
    expect(message).toContain("no 'stopped' event");
  });

  it('builds attach verify failed message naming the verifyTimeout knob', () => {
    const message = ErrorMessages.attachVerifyFailed(5000, 'debugger reported zero threads');
    expect(message).toContain('no threads reported');
    expect(message).toContain('5000ms');
    expect(message).toContain('debugger reported zero threads');
    expect(message).toContain('verifyTimeout');
  });

  it('builds the adapter-ended attach message without a "Failed to attach" prefix: the controller adds that (issue #897)', () => {
    const message = ErrorMessages.attachAdapterFailed('it closed its DAP connection; its last stderr line: "Error: boom"');
    expect(message).toBe(
      'The debug adapter ended the session during attach verification: it closed its DAP connection; its last stderr line: "Error: boom"'
    );
    expect(message).not.toMatch(/^Attach failed/);
  });

  it('builds the adapter-rejected attach message in the adapter words, without a "Failed to attach" prefix (issue #896)', () => {
    const message = ErrorMessages.attachRejected('javascript', 'Could not connect to debug target at http://localhost:9229');
    expect(message).toBe('The javascript debug adapter rejected the attach request: Could not connect to debug target at http://localhost:9229');
    expect(message).not.toMatch(/^Failed to attach/);
  });

  describe('operationInFlight (issue #711)', () => {
    it('names the operation in flight and the refused tool, and says to wait', () => {
      const message = ErrorMessages.operationInFlight('launch', 'attach_to_process');
      expect(message).toContain('A launch is already in progress');
      expect(message).toContain('start_debugging has not returned yet');
      expect(message).toContain('wait for it to complete before calling attach_to_process');
    });

    it('does not tell restart_debugging to wait out an attach — it is never available for one', () => {
      // Waiting cannot help: restart_debugging replays a launch configuration
      // and an attach session has none, so the answer is terminal, not transient.
      const message = ErrorMessages.operationInFlight('attach', 'restart_debugging');
      expect(message).toContain('An attach is already in progress');
      expect(message).toContain('never available for an attach session');
      expect(message).toContain('Detach and re-attach instead');
      expect(message).not.toContain('wait for it to complete');
    });

    it('still tells start_debugging to wait out an attach', () => {
      const message = ErrorMessages.operationInFlight('attach', 'start_debugging');
      expect(message).toContain('wait for it to complete before calling start_debugging');
      expect(message).not.toContain('never available');
    });

    it('describes a detach in flight', () => {
      const message = ErrorMessages.operationInFlight('detach', 'start_debugging');
      expect(message).toContain('A detach is already in progress');
      expect(message).toContain('detach_from_process has not returned yet');
    });

    it('does not tell a call to wait out a close: the close removes the session (issue #1325)', () => {
      expect(ErrorMessages.operationInFlight('close', 'attach_to_process')).toBe(
        'This session is being closed (close_debug_session has not returned yet), so attach_to_process has no ' +
        'session to act on once it returns. Create a new session instead.'
      );
    });
  });

  it('builds adapter ready timeout message', () => {
    const message = ErrorMessages.adapterReadyTimeout(15);
    expect(message).toContain('15s');
    expect(message).toContain('debug adapter');
  });

  // Pending answers point at wait_for_stop without making false promises when an
  // engine may have dropped a step (issues #849, #1178).
  describe('pending answers point at wait_for_stop (issues #849, #1178)', () => {
    it('a step that has not landed points at wait_for_stop without promising completion on a dropped step', () => {
      const message = ErrorMessages.stepStillRunning(5);
      expect(message).toContain('after 5s');
      expect(message).toContain("becomes 'paused' if the step completes");
      expect(message).toContain('docs/KNOWN_ISSUES.md');
      expect(message).toContain('wait_for_stop');
      expect(message).toContain('pause_execution');
      expect(message).not.toMatch(/step is still in effect/);
      expect(message).not.toMatch(/will become 'paused' when it completes/);
      expect(message).not.toMatch(/Check the session state/);
    });

    it('stepSessionEnded reports how the program ended without claiming the step completed (issue #1177)', () => {
      expect(stepEnding(undefined, 0).message).toBe(
        'The step did not pause. The program ran to completion (exit code 0).'
      );
      expect(stepEnding(undefined, 2).message).toBe(
        'The step did not pause. The program exited with code 2.'
      );
      expect(stepEnding(undefined, undefined).message).toBe(
        'The step did not pause: the session ended.'
      );
    });

    it('does not claim a repeated step changed lines when its landing location is unavailable', () => {
      const message = ErrorMessages.stepRepeatedOnSameLine('Stepped over', 3, { locationUnknown: true });
      expect(message).toContain('3 steps sent');
      expect(message).toContain('once per expression on a line');
      expect(message).not.toContain('until the line changed');
      expect(message).not.toContain('still on the same line');
      expect(message).not.toContain('caller frame');
    });

    it('stepRefused states that nothing ran and the program is still paused (issue #1179)', () => {
      expect(
        ErrorMessages.stepRefused(
          "Failed command 'stepOut' : 0x80004005",
          { file: '/proj/AGenStepOut.cs', line: 10 },
          'Set a breakpoint in the consumer.'
        )
      ).toBe(
        "The debug adapter refused the step: Failed command 'stepOut' : 0x80004005. " +
          'Nothing ran; the program is still paused at /proj/AGenStepOut.cs:10. Set a breakpoint in the consumer.'
      );
    });

    it('waitForStopPending names an in-flight step even when breakpoints are armed (issue #1178)', () => {
      const armed = ErrorMessages.waitForStopPending(15, 'running', {
        armedSummary: '1 breakpoint(s)',
        inFlightStep: { kind: 'step_out', ageSeconds: 20 }
      });
      expect(armed).toContain('without reaching 1 breakpoint(s); a step_out sent 20s ago has not paused');
      expect(armed).toContain('docs/KNOWN_ISSUES.md');

      const unarmed = ErrorMessages.waitForStopPending(10, 'running', {
        inFlightStep: { kind: 'step_over', ageSeconds: 15 }
      });
      expect(unarmed).toContain('a step_over sent 15s ago has not paused');
    });

    // A step the proxy's JavaScript stepper has a record of (issue #1130): it
    // is walking through skipped code, or it ended by resuming the program.
    // Neither is "a long-running call", and neither is promised a pause.
    it('a recorded step that has not landed says only that, and how to wait for it or interrupt it', () => {
      const message = ErrorMessages.stepNotLanded(5);
      expect(message).toMatch(/^Step dispatched; it has not landed after 5s\./);
      expect(message).toContain("'running'");
      expect(message).toContain('wait_for_stop');
      expect(message).toContain('pause_execution');
      expect(message).not.toMatch(/long-running call/);
      expect(message).not.toMatch(/will become 'paused'/);
      expect(message).not.toMatch(/still in effect/);
    });

    it('a pause that has not landed is still in effect', () => {
      const message = ErrorMessages.pausePending(5);
      expect(message).toContain('within 5s');
      expect(message).toMatch(/pause is still in effect/);
      expect(message).toMatch(/will report 'paused' once the stop lands/);
      expect(message).toContain('wait_for_stop');
      expect(message).not.toMatch(/Check the session state/);
    });

    it('a pause with the debugger off promises no stop, and still names the tool', () => {
      const message = ErrorMessages.pausePendingDebuggerOff(5, 'Policy hint.');
      expect(message).toContain(ErrorMessages.debuggerOffForLaunch);
      expect(message).toContain('wait_for_stop');
      expect(message).toContain('Policy hint.');
      expect(message).not.toMatch(/will report 'paused' once the stop lands/);
    });

    it('a post-attach pause that has not landed names the tool', () => {
      expect(ErrorMessages.attachPausePending).toMatch(/^post-attach pause pending/);
      expect(ErrorMessages.attachPausePending).toContain('wait_for_stop');
      expect(ErrorMessages.attachPausePending).toContain('stopOnEntry: false');
    });

    // The launch answer carries no duration: how long start_debugging holds
    // is a tunable, not part of the contract (issues #823, #826).
    it('a launch still running with something armed says it stays armed', () => {
      const message = ErrorMessages.launchStillRunning('2 breakpoint(s)');
      expect(message).toMatch(/has not reached 2 breakpoint\(s\) yet/);
      expect(message).toMatch(/Nothing was cancelled/);
      expect(message).toMatch(/stays? armed/);
      expect(message).toContain('wait_for_stop');
      expect(message).not.toMatch(/after \d/);
      expect(message).not.toMatch(/check list_debug_sessions/);
    });

    it('a launch still running with nothing armed says what can still end the wait', () => {
      const message = ErrorMessages.launchStillRunning(undefined);
      expect(message).toMatch(/nothing is armed to stop it/);
      expect(message).not.toMatch(/stays? armed/);
      expect(message).not.toMatch(/after \d/);
      expect(message).toContain('wait_for_stop');
      expect(message).toContain('get_output');
    });

    it('a launch still running with only logpoints names them and points at get_output (issue #865)', () => {
      const message = ErrorMessages.launchStillRunning(undefined, undefined, '1 logpoint(s) that log without stopping');
      expect(message).toMatch(/1 logpoint\(s\) that log without stopping/);
      expect(message).toMatch(/nothing is armed to stop it/i);
      // "no breakpoints" would read as "your logpoint was not registered"
      expect(message).not.toMatch(/\(no breakpoints,/);
      expect(message).toMatch(/no pausing breakpoint/);
      expect(message).toContain('get_output');
      expect(message).toContain('wait_for_stop');
    });

    it('a launch still running with breakpoints and logpoints names both (issue #865)', () => {
      const message = ErrorMessages.launchStillRunning('2 breakpoint(s)', undefined, '1 logpoint(s) that log without stopping');
      expect(message).toMatch(/has not reached 2 breakpoint\(s\) yet/);
      expect(message).toMatch(/1 logpoint\(s\) that log without stopping/);
      expect(message).toContain('get_output');
      expect(message).toMatch(/Nothing was cancelled/);
    });

    it('a launch still running with the debugger off promises no stop', () => {
      const message = ErrorMessages.launchStillRunning('2 breakpoint(s)', ErrorMessages.debuggerOffForLaunch);
      expect(message).toContain(ErrorMessages.debuggerOffForLaunch);
      expect(message).not.toMatch(/stays? armed/);
      expect(message).not.toMatch(/has not reached/);
      expect(message).toMatch(/wait for it to end/);
      expect(message).toContain('wait_for_stop');
    });

    it('wait_for_stop itself says nothing was cancelled, and names what is still armed', () => {
      const message = ErrorMessages.waitForStopPending(30, 'running', { armedSummary: '2 breakpoint(s)' });
      expect(message).toMatch(/still running after 30s without reaching 2 breakpoint\(s\)/);
      expect(message).toMatch(/Nothing was cancelled/);
      expect(message).toMatch(/stays? armed/);
      expect(message).toContain('wait_for_stop');
    });

    it('wait_for_stop with nothing armed promises no pause: it says what can still end the wait', () => {
      const message = ErrorMessages.waitForStopPending(30, 'running');
      expect(message).toMatch(/still running after 30s/);
      expect(message).toMatch(/no breakpoint or caught-exception filter is armed/);
      expect(message).not.toMatch(/stays? armed/);
      expect(message).not.toMatch(/becomes 'paused' when/);
      expect(message).toMatch(/uncaught exception/);
      expect(message).toMatch(/exit/);
      expect(message).toContain('wait_for_stop');
    });

    it('wait_for_stop with only logpoints armed names them (issue #865)', () => {
      const message = ErrorMessages.waitForStopPending(30, 'running', { loggingSummary: '1 logpoint(s) that log without stopping' });
      expect(message).toMatch(/still running after 30s/);
      expect(message).toMatch(/1 logpoint\(s\) that log without stopping/);
      expect(message).toContain('get_output');
      expect(message).toMatch(/no pausing breakpoint or caught-exception filter is armed/);
      expect(message).not.toMatch(/stays? armed/);
      expect(message).toContain('wait_for_stop');
    });

    it('wait_for_stop with the debugger off waits for the exit and promises no stop', () => {
      const message = ErrorMessages.waitForStopPending(30, 'running', { debuggerOffWhy: ErrorMessages.debuggerOffForLaunch });
      expect(message).toContain(ErrorMessages.debuggerOffForLaunch);
      expect(message).not.toMatch(/stay armed/);
      expect(message).toMatch(/wait for it to end/);
    });

    it('wait_for_stop on a launch that has not completed says so', () => {
      const message = ErrorMessages.waitForStopPending(2, 'initializing');
      expect(message).toMatch(/still starting after 2s/);
      expect(message).not.toMatch(/stay armed/);
    });

    it('wait_for_stop includes noProgramTargetYetClause when provided (issue #1585)', () => {
      const clause =
        'No program target has connected to the debug adapter yet, so breakpoints, the entry stop and logpoints cannot take effect until one does.';
      const initializing = ErrorMessages.waitForStopPending(5, 'initializing', {
        noProgramTargetYetClause: clause
      });
      expect(initializing).toMatch(/still starting after 5s/);
      expect(initializing).toContain(clause);
      expect(initializing).toMatch(/Call wait_for_stop again to keep waiting\./);

      const running = ErrorMessages.waitForStopPending(5, 'running', {
        armedSummary: '1 breakpoint(s)',
        noProgramTargetYetClause: clause
      });
      expect(running).toContain(clause);
      expect(running).not.toMatch(/stays? armed/);
    });
  });
});

describe('getErrorMessage', () => {
  it('extracts message from different error inputs', () => {
    expect(getErrorMessage(new Error('boom'))).toBe('boom');
    expect(getErrorMessage('fail')).toBe('fail');
    expect(getErrorMessage({ message: 'object' })).toBe('[object Object]');
    expect(getErrorMessage(42)).toBe('42');
  });
});

// Issue #1009: under breakOnExceptions 'none' the unarmed answer must not promise
// a stop "for an uncaught exception the debugger catches by default" — that is
// the filter the caller opted out of; a crash runs to the program's exit.
describe("the unarmed launch wording under breakOnExceptions 'none' (issue #1009)", () => {
  it('launchStillRunning names the mode and promises only the exit', () => {
    const text = ErrorMessages.launchStillRunning(undefined, undefined, undefined, 'opted-out');
    expect(text).toMatch(/breakOnExceptions: 'none'/);
    expect(text).toMatch(/report its exit|only report its exit/);
    expect(text).not.toMatch(/catches by default/);
    // The default wording is unchanged when the filter is armed.
    expect(ErrorMessages.launchStillRunning(undefined)).toMatch(/catches by default/);
  });

  it('waitForStopPending names the mode and promises only the exit', () => {
    const text = ErrorMessages.waitForStopPending(5, 'running', { noUncaughtStop: 'opted-out' });
    expect(text).toMatch(/breakOnExceptions: 'none'/);
    expect(text).not.toMatch(/catches by default/);
    expect(ErrorMessages.waitForStopPending(5, 'running')).toMatch(/catches by default/);
  });
});

// Issue #1032: two more reasons no uncaught exception will stop the program — the
// adapter has no uncaught-only filter (rdbg; CodeLLDB on Windows, where abort()
// ends the process with exit code 3), or none was requested (an attach with no
// mode on an adapter that has one). Neither names a mode the caller never chose.
describe('the unarmed launch wording when the adapter cannot, or was not asked to, stop at an uncaught exception (issue #1032)', () => {
  it("launchStillRunning: 'unavailable' blames the adapter, 'not-requested' the missing request, and neither promises the default stop", () => {
    const unavailable = ErrorMessages.launchStillRunning(undefined, undefined, undefined, 'unavailable');
    expect(unavailable).toMatch(/no uncaught-exception filter/);
    expect(unavailable).toMatch(/only report its exit/);
    expect(unavailable).not.toMatch(/catches by default/);
    expect(unavailable).not.toMatch(/'none'/);

    const notRequested = ErrorMessages.launchStillRunning(undefined, undefined, undefined, 'not-requested');
    expect(notRequested).toMatch(/none was requested/);
    expect(notRequested).toMatch(/only report its exit/);
    expect(notRequested).not.toMatch(/catches by default/);
    expect(notRequested).not.toMatch(/'none'/);
  });

  it('waitForStopPending: the same two wordings', () => {
    const unavailable = ErrorMessages.waitForStopPending(5, 'running', { noUncaughtStop: 'unavailable' });
    expect(unavailable).toMatch(/no uncaught-exception filter/);
    expect(unavailable).not.toMatch(/catches by default/);
    expect(unavailable).not.toMatch(/'none'/);

    const notRequested = ErrorMessages.waitForStopPending(5, 'running', { noUncaughtStop: 'not-requested' });
    expect(notRequested).toMatch(/none was requested/);
    expect(notRequested).not.toMatch(/catches by default/);
  });

  it('keeps the logging clause beside both wordings (issue #865)', () => {
    const text = ErrorMessages.launchStillRunning(undefined, undefined, '1 logpoint(s) that log without stopping', 'unavailable');
    expect(text).toMatch(/1 logpoint\(s\) that log without stopping/);
    expect(text).toMatch(/no pausing breakpoints/);
  });
});

describe('proxy initialization timeout for a direct-connect attach (issue #1139)', () => {
  const BASE = 'Debug proxy initialization did not complete within 30s.';
  const LISTENER = 'a debugpy listener (python -m debugpy --listen 127.0.0.1:5000 …)';
  const directConnect = { host: '127.0.0.1', port: 5000, listener: LISTENER };

  it('names the endpoint and the likely cause when "initialize" was never answered: nothing of ours started', () => {
    const message = ErrorMessages.proxyInitTimeout(30, { transportConnected: true, pendingCommand: 'initialize', directConnect });

    expect(message).toBe(
      `${BASE} 127.0.0.1:5000 accepted the connection but never answered the DAP "initialize" request. ` +
      'Nothing was started for this attach: the server connected to what is already listening on that port, ' +
      `so check that it is ${LISTENER} and not another service. Retrying the same port stalls the same way.`
    );
    // What the spawned-adapter wording said, and what is false here.
    expect(message).not.toContain('the adapter started');
    expect(message).not.toContain('Retrying usually succeeds');
    expect(message).not.toContain('missing install');
  });

  it('stays general when the policy has no phrase for what should be listening', () => {
    const message = ErrorMessages.proxyInitTimeout(30, {
      transportConnected: true,
      pendingCommand: 'initialize',
      directConnect: { host: '10.0.0.5', port: 12345 }
    });

    expect(message).toContain('10.0.0.5:12345 accepted the connection but never answered the DAP "initialize" request.');
    expect(message).toContain("so check that it is the debugger's own listener and not another service.");
  });

  it('does not blame the port once the endpoint has answered "initialize": it does speak DAP', () => {
    const message = ErrorMessages.proxyInitTimeout(30, { transportConnected: true, pendingCommand: 'attach', directConnect });

    expect(message).toBe(
      `${BASE} 127.0.0.1:5000 answered the start of the DAP handshake, but the "attach" request never received a response. ` +
      'Nothing was started for this attach: this is a stall in the debug server listening on that port, not a missing install. ' +
      'If it recurs, capture a DAP trace (DAP_TRACE=1) of the failing attach.'
    );
    expect(message).not.toContain('not another service');
    expect(message).not.toContain('the adapter started');
  });

  it('names the endpoint when the handshake began and nothing is pending', () => {
    const message = ErrorMessages.proxyInitTimeout(30, { transportConnected: true, directConnect });

    expect(message).toBe(
      `${BASE} Connected to 127.0.0.1:5000 and the DAP handshake began, but initialization stalled before completing. ` +
      'Nothing was started for this attach: the debug server listening on that port is what stalled.'
    );
  });

  it('never tells a direct-connect caller to install an adapter when the connection was never made', () => {
    const message = ErrorMessages.proxyInitTimeout(30, { transportConnected: false, directConnect });

    expect(message).toBe(
      `${BASE} No connection to 127.0.0.1:5000 was established. Nothing was started for this attach: ` +
      `check the host and port, and that ${LISTENER} is listening there and reachable from this machine.`
    );
    expect(message).not.toContain('installed and accessible');
  });

  it('names a plain debug server there when the policy has no phrase for what should be listening', () => {
    const message = ErrorMessages.proxyInitTimeout(30, {
      transportConnected: false,
      directConnect: { host: '10.0.0.5', port: 12345 }
    });

    expect(message).toBe(
      `${BASE} No connection to 10.0.0.5:12345 was established. Nothing was started for this attach: ` +
      'check the host and port, and that the debug server is listening there and reachable from this machine.'
    );
  });

  it('leaves every spawned-adapter sentence as it was', () => {
    expect(ErrorMessages.proxyInitTimeout(30, { transportConnected: true, pendingCommand: 'initialize', adapterPid: 52875 })).toBe(
      `${BASE} Connected to the debug adapter, but the "initialize" request never received a response. ` +
      'The adapter process is running (PID 52875). This is an adapter-side protocol stall, not a missing install — ' +
      'the adapter started and accepted the connection. Retrying usually succeeds; ' +
      'if it recurs, capture a DAP trace (DAP_TRACE=1) of the failing launch.'
    );
    expect(ErrorMessages.proxyInitTimeout(30, { transportConnected: true, adapterPid: 7 })).toBe(
      `${BASE} Connected to the debug adapter and the DAP handshake began, but initialization stalled before completing. ` +
      'The adapter process is running (PID 7).'
    );
    expect(ErrorMessages.proxyInitTimeout(30, { transportConnected: false, adapterPid: 7 })).toBe(
      `${BASE} The adapter process spawned (PID 7) but the DAP connection was never established. ` +
      "Check that the adapter's port is reachable and nothing is blocking loopback TCP connections."
    );
    expect(ErrorMessages.proxyInitTimeout(30, { transportConnected: false })).toBe(
      `${BASE} This may indicate that the debug adapter failed to start or is not properly configured. ` +
      'Check that the required debug adapter is installed and accessible.'
    );
  });
});

describe('stopWithoutProgramFrame offers the frames only when some are unseen (issue #1141)', () => {
  const top = { name: 'process.processTimers', file: '<node_internals>/internal/timers', line: 527 };
  const HINT = 'get_stack_trace with includeInternals: true lists the frames';

  it('ends at the remedy when the answer has shown every frame', () => {
    const message = ErrorMessages.stopWithoutProgramFrame(0, 1, top);
    expect(message).toBe(
      "No program frame is active on thread 0: the only frame is internal/runtime (top: 'process.processTimers' <node_internals>/internal/timers:527). " +
      'The stop landed outside your code: continue_execution and trigger activity, or set a breakpoint.'
    );
    expect(message).not.toContain(HINT);
  });

  it('points at the full stack when the thread has frames the answer did not show', () => {
    const message = ErrorMessages.stopWithoutProgramFrame(
      12952,
      4,
      { name: '__tmainCRTStartup', file: '@__tmainCRTStartup', line: 51 },
      { framesUnseen: true }
    );
    expect(message).toBe(
      "No program frame is active on thread 12952: all 4 frames are internal/runtime (top: '__tmainCRTStartup' @__tmainCRTStartup:51). " +
      `The stop landed outside your code: continue_execution and trigger activity, or set a breakpoint; ${HINT}.`
    );
  });

  it('names no thread when none is known', () => {
    expect(ErrorMessages.stopWithoutProgramFrame(undefined, 1, top)).toMatch(/^No program frame is active: the only frame is/);
  });
});


describe('no-program-frame advice with existing breakpoints (#1288)', () => {
  it.each([false, true])('only suggests a breakpoint when none exists (sourceless=%s)', sourceless => {
    const top = { name: 'processTimers', file: '<internal>', line: 1 };
    expect(ErrorMessages.stopWithoutProgramFrame(0, 1, top, { sourceless })).toContain('or set a breakpoint');
    const note = ErrorMessages.stopWithoutProgramFrame(0, 1, top, { sourceless, hasBreakpoints: true });
    expect(note).not.toContain('set a breakpoint');
    expect(note).toContain('continue_execution and trigger activity.');
  });
});
