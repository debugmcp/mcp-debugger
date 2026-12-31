/**
 * buildUnboundBreakpointExitWarning (issue #467): a launch that ran to
 * completion with breakpoints that never bound must say so in the
 * start_debugging response, surfacing the per-breakpoint diagnostics the
 * store already holds.
 */
import { describe, it, expect } from 'vitest';
import { buildUnboundBreakpointExitWarning } from '../../../../src/session/breakpoints/launch-warnings.js';
import { runFactsOf } from '../../../../src/session/run-facts.js';

type BuilderSession = {
  breakpoints: Map<string, { id?: string; file: string; line: number; verified: boolean; message?: string }>;
  releasedChildReports?: number;
  unconfirmedChildReleases?: number;
  run?: {
    childDebuggingOptedOut?: 'subProcess: false' | 'autoAttachChildProcesses: false' | 'adapter-default';
    treeVerifiedBreakpointIds?: Set<string>;
  };
};

function build(session: BuilderSession): string | undefined {
  // The builder is a free function over the breakpoint store and tree/run fields.
  return buildUnboundBreakpointExitWarning(
    session as unknown as Parameters<typeof buildUnboundBreakpointExitWarning>[0],
    runFactsOf({ id: 'test', run: session.run ?? {} }, () => undefined)
  );
}

describe('buildUnboundBreakpointExitWarning', () => {
  it('names each unbound breakpoint with its stored diagnostic', () => {
    const warning = build({
      breakpoints: new Map([
        ['a', {
          file: '/workspace/examples/rust/hello_world/src/main.rs',
          line: 27,
          verified: false,
          message: 'could not be resolved, but a valid location was found at /workspace/rust/hello_world/src/main.rs:27'
        }]
      ])
    });
    expect(warning).toMatch(/1 breakpoint\(s\) never bound/);
    expect(warning).toMatch(/main\.rs:27/);
    expect(warning).toMatch(/valid location was found/);
    expect(warning).toMatch(/list_breakpoints/);
  });

  it('stays silent when every breakpoint bound', () => {
    expect(
      build({
        breakpoints: new Map([
          ['a', { file: '/p/x.rs', line: 3, verified: true }]
        ])
      })
    ).toBeUndefined();
  });

  it('stays silent with no breakpoints', () => {
    expect(build({ breakpoints: new Map() })).toBeUndefined();
  });

  it('counts multiple unbound breakpoints', () => {
    const warning = build({
      breakpoints: new Map([
        ['a', { file: '/p/x.rs', line: 3, verified: false }],
        ['b', { file: '/p/y.rs', line: 9, verified: false }],
        ['c', { file: '/p/z.rs', line: 1, verified: true }]
      ])
    });
    expect(warning).toMatch(/2 breakpoint\(s\) never bound/);
    expect(warning).toMatch(/x\.rs:3/);
    expect(warning).toMatch(/y\.rs:9/);
    expect(warning).not.toMatch(/z\.rs/);
  });

  it('explains that released children are not followed (I3, singular and plural)', () => {
    const bp = new Map([['a', { id: 'a', file: '/w/child.py', line: 12, verified: false }]]);
    const single = build({ breakpoints: bp, releasedChildReports: 1 });
    expect(single).toContain('1 breakpoint(s) never bound in the debugged process during this run: child.py:12.');
    expect(single).toContain('1 child process was released and is not followed by the debugger. Breakpoints in code loaded only by that child could not bind');

    const plural = build({ breakpoints: bp, releasedChildReports: 2 });
    expect(plural).toContain('2 child processes were released and are not followed by the debugger. Breakpoints in code loaded only by those children could not bind');
  });

  it('explains when child processes could not be adopted (I3, unconfirmed tail, singular and plural)', () => {
    const bp = new Map([['a', { id: 'a', file: '/w/child.js', line: 14, verified: false }]]);
    const single = build({ breakpoints: bp, unconfirmedChildReleases: 1 });
    expect(single).toContain('1 child process could not be adopted, so breakpoints in code only it loads could not bind');

    const plural = build({ breakpoints: bp, unconfirmedChildReleases: 3 });
    expect(plural).toContain('3 child processes could not be adopted, so breakpoints in code only they load could not bind');
  });

  it('does not blame the caller when the JavaScript adapter itself left child debugging off on attach (m5)', () => {
    const bp = new Map([['a', { id: 'a', file: '/w/child.js', line: 14, verified: false }]]);
    const warning = build({ breakpoints: bp, run: { childDebuggingOptedOut: 'adapter-default' } });
    expect(warning).toContain('on an attach, processes the target starts afterwards are not debugged unless requested, so a breakpoint in code only such a process runs is never hit; adapterConfig: { autoAttachChildProcesses: true } on the attach requests it for a target reached through a local endpoint, but it changes the target: each process it starts from then on is made to load a file from this server (through NODE_OPTIONS) and to wait at startup for the debugger, so it can fail to start if the target cannot load this server\'s file, starts late when the target forks fast, and can be left waiting if it is forked during a detach (#1286)');
    expect(warning).not.toContain('autoAttachChildProcesses: false');
    expect(warning).not.toContain('attach_to_process');
  });
});
