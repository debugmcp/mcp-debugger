/**
 * stackTrace annotation (program/paragraph labels, generated-C remap) and the
 * synthetic COBOL scopes.
 */
import { describe, expect, it, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { PerformEscapeWatch } from '../../../src/shim/perform-escape.js';
import path from 'node:path';
import type { DebugProtocol } from '@vscode/debugprotocol';
import { engineError, installMemory, type FakeEngine } from './fake-engine.js';
import { callsManifest, callsMemory, helloManifest, helloMemory } from './fixtures.js';
import { bringUp, frame, startShim, stopWithFrames, waitFor, type Harness } from './harness.js';
import { SessionState } from '../../../src/shim/session-state.js';
import { NOOP_LOGGER } from '../../../src/shim/logger.js';
import { annotateStackFrames, readRuntimeStatements } from '../../../src/shim/handlers/stack-trace.js';
import { DEPTH_EXPRESSION } from '../../../src/shim/perform-frames.js';
import { PERFORM_FRAME_ID_BASE } from '../../../src/shim/perform-stack.js';

const ROOT = path.resolve('/work/cobol/examples');
const HELLO_COB = path.join(ROOT, 'hello.cob');
const HELLO_C = path.join(ROOT, 'build', 'hello.c');
const MAIN_C = path.join(ROOT, 'build', 'main.c');
const SUB_COB = path.join(ROOT, 'calls', 'sub.cob');

function scopesOf(response: DebugProtocol.Response): DebugProtocol.Scope[] {
  return (response.body as DebugProtocol.ScopesResponse['body']).scopes;
}

describe('cobol shim stackTrace and scopes', () => {
  let h: Harness | undefined;

  afterEach(async () => {
    await h?.cleanup();
    h = undefined;
  });

  it.each([
    ['attach', true, '34|"../hello.cob"', 34, 1],
    ['attach', true, '38|"hello.cob"', 38, 1],
    ['attach', true, '38|0xabcd "hello.cob"', 38, 1],
    ['attach', true, '0|"hello.cob"', 32, 1],
    ['attach', true, '38|"other.cob"', 32, 1],
    ['attach', true, '', 32, 1],
    ['launch', true, '34|"hello.cob"', 32, 0],
    ['attach', false, '34|"hello.cob"', 32, 0]
  ] as const)('keeps COBOL scopes for %s regenerated=%s statement=%s', async (mode, regen, value, line, reads) => {
    const manifest = helloManifest(ROOT);
    manifest.programs[0].procedure.statements = [34, 38].map(line => ({ sourceFileId: 1, line, verb: 'CALL' }));
    manifest.generator.argv = regen ? ['-x', '-C'] : ['-x'];
    let count = 0;
    h = await startShim({ manifests: [manifest], engineSetup: engine => {
      installMemory(engine, helloMemory());
      const memory = engine.handler('evaluate')!;
      engine.on('evaluate', (args: { expression: string }, request) => {
        if (!args.expression.includes('module_stmt')) return memory(args, request);
        count++;
        return value ? { result: JSON.stringify(value), variablesReference: 0 } : engineError('unavailable');
      });
    } });
    await h.client.request(mode, { pid: 4242, __cobol: { manifestDirs: [h.manifestDir] } });
    const frames = await stopWithFrames(h, [frame(1, 'HELLO_', HELLO_C, 130), frame(2, 'HELLO_', HELLO_C, 139)]);
    expect(frames.map(f => f.line)).toEqual([line, 34]);
    expect(frames[0].source?.path).toBe(HELLO_COB);
    expect(frames[0].name).toContain(line === 38 ? '1000-INIT' : '0000-MAIN');
    expect(scopesOf(await h.client.request('scopes', { frameId: 1 }))[0].name).toBe('WORKING-STORAGE');
    await h.client.request('stackTrace', { threadId: 1, format: { hex: true } });
    expect(count).toBe(reads);
    await stopWithFrames(h, [frame(1, 'HELLO_', HELLO_C, 130)]);
    expect(count).toBe(2 * reads);
    if (!value) expect(h.client.events('output').filter(e => e.body.output.includes('manifestDirs'))).toHaveLength(1);
  });

  it('ignores a paragraph-only location even when a copybook has a statement on that line', async () => {
    const state = new SessionState({ manifestDirs: [], engineScopes: false, refCheck: 'warn' }, NOOP_LOGGER);
    state.mode = 'attach';
    const manifest = helloManifest(ROOT);
    manifest.generator.argv = ['-C'];
    manifest.sources.push({ id: 2, path: '/copy.cpy', kind: 'copybook' });
    manifest.programs[0].procedure.statements.push({ sourceFileId: 2, line: 31, verb: 'MOVE' });
    state.registry.addManifest(manifest);
    const frames = [frame(1, 'HELLO_', HELLO_C, 130)];
    const warnings: string[] = [];
    const statements = await readRuntimeStatements({ request: async () => ({
      seq: 1, type: 'response', request_seq: 1, command: 'evaluate', success: true, body: { result: '31|"hello.cob"' }
    }) }, state, frames, message => warnings.push(message));
    annotateStackFrames(state, frames, 1, 0, statements);
    expect(frames[0].line).toBe(32);
    expect(state.frame(1)?.line).toBe(32);
    expect(state.registry.programs[0].statementMode).toBeUndefined();
    expect(warnings[0]).toContain('Estimating');
  });

  it('requires an initialized module and a NULL source table before selecting plain', async ctx => {
    const state = new SessionState({ manifestDirs: [], engineScopes: false, refCheck: 'warn' }, NOOP_LOGGER);
    state.mode = 'attach';
    const manifest = helloManifest(ROOT);
    manifest.generator.argv = ['-C'];
    state.registry.addManifest(manifest);
    let expression = '';
    await readRuntimeStatements({ request: async (_, args) => {
      expression = (args as { expression: string }).expression;
      throw new Error('capture only');
    } }, state, [frame(1, 'HELLO_', HELLO_C, 130)], () => {});
    // Execute the shim's fixed /py expression against zeroed, maintained and plain modules.
    // Skip unless a Python really runs: on Windows a bare `python` can be the Store stub, which exits non-zero.
    const python = process.platform === 'win32' ? 'python' : 'python3';
    const usable = spawnSync(python, ['-c', 'print(1)'], { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
    if (usable.error || usable.status !== 0 || usable.stdout.trim() !== '1') return ctx.skip();
    const probe = spawnSync(python, ['-c', `
from types import SimpleNamespace as NS
for name, table in [(0, 0), (1, 1), (1, 0)]:
    fields = dict(module_name=name, module_sources=table, module_stmt=0)
    module = NS(GetChildMemberWithName=lambda key: NS(GetValueAsUnsigned=lambda default=0: fields[key]))
    lldb = NS(frame=NS(FindVariable=lambda key: NS(Dereference=lambda: module)))
    print(${expression.slice(4)})
`], { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
    expect(probe.status, probe.stderr).toBe(0);
    expect(probe.stdout.trim().split(/\r?\n/)).toEqual(['unreadable', 'unreadable', 'unmaintained']);
  });

  it('names the missing plain translation when only the dump map exists', async () => {
    const state = new SessionState({ manifestDirs: [], engineScopes: false, refCheck: 'warn' }, NOOP_LOGGER);
    state.mode = 'attach';
    const manifest = helloManifest(ROOT);
    manifest.generator.argv = ['-C'];
    state.registry.addManifest(manifest);
    const warnings: string[] = [];
    await readRuntimeStatements({ request: async () => ({
      seq: 1, type: 'response', request_seq: 1, command: 'evaluate', success: true, body: { result: '"unmaintained"' }
    }) }, state, [frame(1, 'HELLO_', HELLO_C, 130)], message => warnings.push(message));
    expect(warnings[0]).toContain('plain-build translation unavailable');
  });

  it('selects plain coordinates once after a failed read and shares them with the step cache', async () => {
    const state = new SessionState({ manifestDirs: [], engineScopes: false, refCheck: 'warn' }, NOOP_LOGGER);
    state.mode = 'attach';
    const manifest = helloManifest(ROOT);
    manifest.generator.argv = ['-x', '-C'];
    manifest.programs[0].plainLineMap = [{ cLine: 120, sourceFileId: 1, line: 38 }];
    const flow = (start: number) => ({
      hasGoto: true,
      ranges: [{ labelId: 4, startCLine: start, endCLine: start + 10 }],
      performs: [{ callCLine: 119, returnCLine: 124, endCLine: 128, startLabel: 4, endLabel: 4 }]
    });
    manifest.programs[0].controlFlow = flow(160);
    manifest.programs[0].plainControlFlow = flow(140);
    state.registry.addManifest(manifest);
    const entry = state.registry.programs[0];
    let reads = 0;
    const warnings: string[] = [];
    for (const expected of [32, 38, 38]) {
      state.bumpGeneration('stop');
      if (reads === 1) annotateStackFrames(state, [frame(99, 'HELLO_', HELLO_C, 130)], 1);
      const frames = [frame(1, 'HELLO_', HELLO_C, 130)];
      const statements = await readRuntimeStatements({ request: async () => ({
        seq: 1, type: 'response', request_seq: 1, command: 'evaluate', success: ++reads !== 1,
        body: { result: '"unmaintained"' }
      }) }, state, frames, warning => warnings.push(warning));
      annotateStackFrames(state, frames, 1, 0, statements);
      expect(frames[0].line).toBe(expected);
      expect(state.frame(1)?.line).toBe(expected);
      if (expected === 38) expect(state.frame(99)).toBeUndefined();
      expect(state.registry.mapGeneratedLine(entry, 130)?.line).toBe(expected);
      expect(state.frame(1)?.paragraph).toBe(expected === 38 ? '1000-INIT' : '0000-MAIN');
    }
    expect(reads).toBe(2);
    expect(warnings[0]).toMatch(/could not be read/);
    expect(warnings[1]).toMatch(/plain-build/);
    const watch = new PerformEscapeWatch({ request: async (_, args) => ({
      seq: 1, type: 'response', request_seq: 1, command: 'evaluate', success: true,
      body: { result: (args as { expression: string }).expression.includes('perform_through') ? '4' : '124' }
    }) }, entry);
    expect(await watch.inspect(1, 1, 145)).toBe('inside');
    expect(await watch.inspect(1, 1, 165)).toBe('escaped');
  });

  it.each([true, false])('handles a duplicate basename and preserves the runtime step origin (ambiguous=%s)', async ambiguous => {
    const state = new SessionState({ manifestDirs: [], engineScopes: false, refCheck: 'warn' }, NOOP_LOGGER);
    state.mode = 'attach';
    const manifest = helloManifest(ROOT);
    manifest.generator.argv = ['-C'];
    manifest.programs[0].procedure.statements.push({ sourceFileId: 1, line: 38, verb: 'CALL' });
    if (ambiguous) manifest.sources.push({ id: 2, kind: 'copybook', path: '/elsewhere/hello.cob' });
    state.registry.addManifest(manifest);
    const frames = [frame(1, 'HELLO_', HELLO_C, 130)];
    const statements = await readRuntimeStatements({ request: async () => ({
      seq: 1, type: 'response', request_seq: 1, command: 'evaluate', success: true, body: { result: '38|"hello.cob"' }
    }) }, state, frames, () => {});
    annotateStackFrames(state, frames, 1, 0, statements);
    expect(frames[0].line).toBe(ambiguous ? 32 : 38);
    expect(state.frame(1)?.line).toBe(frames[0].line);
    annotateStackFrames(state, [frame(1, 'HELLO_', HELLO_C, 130)], 1);
    expect(state.frame(1)?.line).toBe(frames[0].line);
  });

  it('reserves the warning after a timeout for the first confirmed fallback', async () => {
    const manifest = helloManifest(ROOT);
    manifest.generator.argv = ['-C'];
    manifest.programs[0].plainLineMap = [{ cLine: 120, sourceFileId: 1, line: 38 }];
    let reads = 0;
    h = await startShim({ manifests: [manifest], engineSetup: engine => {
      engine.on('evaluate', (args: { expression: string }) => {
        if (!args.expression.includes('module_stmt')) return engineError('no PERFORM');
        if (++reads === 1) return new Promise(() => {});
        return { result: '"unmaintained"', variablesReference: 0 };
      });
    } });
    await h.client.request('attach', { pid: 4242, __cobol: { manifestDirs: [h.manifestDir] } });
    const warnings = () => h!.client.events('output').filter(e => e.body.output.includes('manifestDirs'));
    const stop = () => stopWithFrames(h!, [frame(1, 'HELLO_', HELLO_C, 130)]);
    expect((await stop())[0].line).toBe(32);
    expect(warnings()).toHaveLength(0);
    expect((await stop())[0].line).toBe(38);
    expect((await stop())[0].line).toBe(38);
    expect(reads).toBe(2);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0].body.output).toContain('plain-build');
  });

  it('reads each module separately, including the caller, even in reverse manifest order', async () => {
    const manifest = callsManifest(ROOT);
    manifest.generator.argv = ['-C'];
    manifest.programs[0].procedure.statements.push({ sourceFileId: 1, line: 14, verb: 'CALL' });
    manifest.programs[1].procedure.statements.push({ sourceFileId: 2, line: 16, verb: 'MOVE' });
    manifest.programs.reverse();
    h = await startShim({ manifests: [manifest], engineSetup: engine => {
      engine.on('evaluate', (args: { expression: string; frameId: number }) => args.expression.includes('module_stmt')
        ? { result: JSON.stringify(args.frameId === 1 ? '16|"sub.cob"' : '14|"main.cob"'), variablesReference: 0 }
        : engineError('unavailable'));
    } });
    await h.client.request('attach', { pid: 4242, __cobol: { manifestDirs: [h.manifestDir] } });
    const frames = await stopWithFrames(h, [frame(1, 'CALLSUB_', 'sub.c', 60), frame(2, 'CALLMAIN_', MAIN_C, 139)]);
    expect(frames.map(f => f.line)).toEqual([16, 14]);
  });

  it.each(['throw', 'resume'])('stops runtime annotation safely on %s', async action => {
    const state = new SessionState({ manifestDirs: [], engineScopes: false, refCheck: 'warn' }, NOOP_LOGGER);
    state.mode = 'attach';
    const manifest = callsManifest(ROOT);
    manifest.generator.argv = ['-C'];
    state.registry.addManifest(manifest);
    const frames = [frame(1, 'CALLSUB_', 'sub.c', 60), frame(2, 'CALLMAIN_', MAIN_C, 139)];
    const original = structuredClone(frames);
    let reads = 0;
    let warnings = 0;
    const timeouts: Array<number | undefined> = [];
    const statements = await readRuntimeStatements({ request: async (_, _args, timeout) => {
      reads++;
      timeouts.push(timeout);
      if (action === 'throw') throw new Error('engine timeout');
      state.bumpGeneration('resume');
      return { seq: 1, type: 'response', request_seq: 1, command: 'evaluate', success: true, body: { result: '16|"sub.cob"' } };
    } }, state, frames, () => { warnings++; });
    for (const timeout of timeouts) expect(timeout).toBeLessThanOrEqual(250);
    expect(statements.size).toBe(0);
    expect(frames).toEqual(original);
    expect(reads).toBe(action === 'resume' ? 1 : 2);
    expect(warnings).toBe(action === 'resume' ? 0 : 1);
  });

  it('lists the active PERFORMs as frames under the program, and reads their scopes in the real frame', async () => {
    const manifest = helloManifest(ROOT);
    manifest.programs[0].procedure.paragraphs[0].labelId = 4;
    manifest.programs[0].procedure.paragraphs[1].labelId = 5;
    const evaluated: Array<{ expression: string; frameId?: number }> = [];
    h = await startShim({
      manifests: [manifest],
      engineSetup: (engine) => {
        installMemory(engine, helloMemory());
        const memory = engine.handler('evaluate')!;
        engine.on('evaluate', (args: { expression: string; frameId?: number }, request) => {
          evaluated.push({ expression: args.expression, frameId: args.frameId });
          if (args.expression === DEPTH_EXPRESSION) {
            return { result: '1', variablesReference: 0 };
          }
          if (args.expression.includes('frame_stack[1].return_address_ptr')) {
            return { result: '140698323261470', variablesReference: 0 };
          }
          if (args.expression.includes('frame_stack[1].perform_through')) {
            return { result: '5', variablesReference: 0 };
          }
          if (args.expression.startsWith('/py ') && args.expression.includes('ResolveLoadAddress')) {
            // CodeLLDB reprs the Python string: quoted, backslashes doubled.
            return { result: `'${HELLO_C.replace(/\\/g, '\\\\')}|130'`, variablesReference: 0 };
          }
          return memory(args, request);
        });
      }
    });
    await bringUp(h);
    const frames = await stopWithFrames(h, [frame(1, 'HELLO_', HELLO_COB, 38), frame(2, 'HELLO', HELLO_C, 220), frame(3, 'main', HELLO_C, 250)]);
    expect(frames.map((f) => f.name)).toEqual(['HELLO: 1000-INIT', 'HELLO: 0000-MAIN (PERFORM 1000-INIT)', 'HELLO', 'main']);
    const perform = frames[1];
    expect(perform.id).toBe(PERFORM_FRAME_ID_BASE);
    expect(perform.line).toBe(32);
    expect(perform.source?.path).toBe(HELLO_COB);
    expect(perform.presentationHint).toBe('subtle');
    // The PERFORM stack is read once per stop: a second stackTrace reuses it, same ids.
    const again = ((await h.client.request('stackTrace', { threadId: 1 })).body as DebugProtocol.StackTraceResponse['body']);
    expect(again.stackFrames[1].id).toBe(PERFORM_FRAME_ID_BASE);
    expect(again.totalFrames).toBe(4);
    expect(evaluated.filter((e) => e.expression === DEPTH_EXPRESSION)).toHaveLength(1);
    // Scopes on the synthesised frame are the program's, read in the real frame (id 1).
    const scopes = scopesOf(await h.client.request('scopes', { frameId: PERFORM_FRAME_ID_BASE }));
    expect(scopes[0].name).toBe('WORKING-STORAGE');
    const variables = ((await h.client.request('variables', { variablesReference: scopes[0].variablesReference })).body as DebugProtocol.VariablesResponse['body']).variables;
    expect(variables.find((v) => v.name === 'WS-SCALED')?.value).toBe('-123.45');
    expect(evaluated.filter((e) => e.expression.includes('b_19')).every((e) => e.frameId === 1)).toBe(true);
    const evaluate = await h.client.request('evaluate', { expression: 'WS-ID OF WS-GROUP', frameId: PERFORM_FRAME_ID_BASE });
    expect((evaluate.body as DebugProtocol.EvaluateResponse['body']).result).toBe('42');
  });

  // Issue #1034: the PERFORM statement's line came from the entry's return
  // address through the engine's line table, which three compilers attribute
  // three ways — the row after the call (MinGW 3.2: right), a row inside the
  // performed paragraph (3.1.2: "1000-INIT (PERFORM 1000-INIT)" at 38, the
  // caller gone from the stack), the generated header (Linux 3.2: no frame at
  // all). The manifest's PERFORM call sites name the caller without the line
  // table; the line table only tells apart several PERFORMs of one range.
  describe('the performer from the manifest call site (issue #1034)', () => {
    /** The hello manifest with its PERFORM call sites, as the compiler-output parser records them. */
    function manifestWithCallSites() {
      const manifest = helloManifest(ROOT);
      manifest.programs[0].procedure.paragraphs[0].labelId = 4;
      manifest.programs[0].procedure.paragraphs[1].labelId = 5;
      // A row inside 1000-INIT, so a misattributed return lands there.
      manifest.programs[0].lineMap.push({ cLine: 216, sourceFileId: 1, line: 38 });
      manifest.programs[0].controlFlow = {
        hasGoto: false,
        ranges: [{ labelId: 4, startCLine: 117, endCLine: 198 }, { labelId: 5, startCLine: 199, endCLine: 249 }],
        performs: [{ callCLine: 123, returnCLine: 139, endCLine: 145, startLabel: 5, endLabel: 5 }]
      };
      return manifest;
    }

    /** One active PERFORM (depth 1, perform_through 5) whose return address the engine's line table resolves to `resolved`. */
    function installPerformStack(engine: FakeEngine, resolved: string): void {
      installMemory(engine, helloMemory());
      const memory = engine.handler('evaluate')!;
      engine.on('evaluate', (args: { expression: string; frameId?: number }, request) => {
        if (args.expression === DEPTH_EXPRESSION) {
          return { result: '1', variablesReference: 0 };
        }
        if (args.expression.includes('frame_stack[1].return_address_ptr')) {
          return { result: '140698323261470', variablesReference: 0 };
        }
        if (args.expression.includes('frame_stack[1].perform_through')) {
          return { result: '5', variablesReference: 0 };
        }
        if (args.expression.startsWith('/py ') && args.expression.includes('ResolveLoadAddress')) {
          return { result: resolved, variablesReference: 0 };
        }
        return memory(args, request);
      });
    }

    const pyRepr = (location: string) => `'${location.replace(/\\/g, '\\\\')}'`;

    it('names the performer at its PERFORM line when the line table attributes the return to the performed paragraph', async () => {
      h = await startShim({
        manifests: [manifestWithCallSites()],
        engineSetup: (engine) => installPerformStack(engine, pyRepr(`${HELLO_C}|247`))
      });
      await bringUp(h);
      const frames = await stopWithFrames(h, [frame(1, 'HELLO_', HELLO_COB, 37), frame(2, 'HELLO', HELLO_C, 220), frame(3, 'main', HELLO_C, 250)]);
      expect(frames.map((f) => f.name)).toEqual(['HELLO: 1000-INIT', 'HELLO: 0000-MAIN (PERFORM 1000-INIT)', 'HELLO', 'main']);
      expect(frames[1].line).toBe(32);
      expect(frames[1].source?.path).toBe(HELLO_COB);
    });

    it('keeps the frame when the line table attributes the return to the generated header', async () => {
      h = await startShim({
        manifests: [manifestWithCallSites()],
        engineSetup: (engine) => installPerformStack(engine, pyRepr(`${HELLO_C}.h|76`))
      });
      await bringUp(h);
      const frames = await stopWithFrames(h, [frame(1, 'HELLO_', HELLO_COB, 37), frame(2, 'HELLO', HELLO_C, 220), frame(3, 'main', HELLO_C, 250)]);
      expect(frames.map((f) => f.name)).toEqual(['HELLO: 1000-INIT', 'HELLO: 0000-MAIN (PERFORM 1000-INIT)', 'HELLO', 'main']);
      expect(frames[1].line).toBe(32);
    });

    /** Two PERFORMs of 1000-INIT — from 0000-MAIN at 32 and from 2000-COMPUTE at 43 — with the engine's generated-C row for the return address. */
    function manifestWithTwoCallers(returningGeneratedLine: number | undefined) {
      const manifest = manifestWithCallSites();
      manifest.programs[0].procedure.paragraphs.push({ name: '2000-COMPUTE', kind: 'paragraph', sourceFileId: 1, startLine: 41, endLine: 46, labelId: 6 });
      manifest.programs[0].lineMap.push({ cLine: 260, sourceFileId: 1, line: 43 });
      manifest.programs[0].controlFlow!.ranges.push({ labelId: 6, startCLine: 250, endCLine: 305 });
      manifest.programs[0].controlFlow!.performs.push({ callCLine: 258, returnCLine: 270, endCLine: 276, startLabel: 5, endLabel: 5 });
      return { manifest, returningGeneratedLine };
    }

    /** `installPerformStack` plus the generated-C row lookup `generatedLineAt` makes (the GetCompileUnit expression). */
    function installPerformStackWithRow(engine: FakeEngine, resolved: string, row: number | undefined): void {
      installPerformStack(engine, resolved);
      const previous = engine.handler('evaluate')!;
      engine.on('evaluate', (args: { expression: string; frameId?: number }, request) => {
        if (args.expression.startsWith('/py ') && args.expression.includes('GetCompileUnit')) {
          return row === undefined ? { result: '0', variablesReference: 0 } : { result: String(row), variablesReference: 0 };
        }
        return previous(args, request);
      });
    }

    it("tells two PERFORMs of one range apart by the engine's generated-C row for the return address", async () => {
      const { manifest } = manifestWithTwoCallers(272);
      h = await startShim({
        manifests: [manifest],
        engineSetup: (engine) => installPerformStackWithRow(engine, pyRepr(`${HELLO_C}|247`), 272)
      });
      await bringUp(h);
      const frames = await stopWithFrames(h, [frame(1, 'HELLO_', HELLO_COB, 37), frame(2, 'HELLO', HELLO_C, 220), frame(3, 'main', HELLO_C, 250)]);
      // Row 272 lies in the second call's bounds (258..276): the PERFORM at 43 in 2000-COMPUTE.
      expect(frames[1].name).toBe('HELLO: 2000-COMPUTE (PERFORM 1000-INIT)');
      expect(frames[1].line).toBe(43);
    });

    it('falls back to the line table when two call sites share the range and the engine names neither', async () => {
      const { manifest } = manifestWithTwoCallers(undefined);
      h = await startShim({
        manifests: [manifest],
        engineSetup: (engine) => installPerformStackWithRow(engine, pyRepr(`${HELLO_C}|130`), undefined)
      });
      await bringUp(h);
      const frames = await stopWithFrames(h, [frame(1, 'HELLO_', HELLO_COB, 37), frame(2, 'HELLO', HELLO_C, 220), frame(3, 'main', HELLO_C, 250)]);
      // hello.c|130 maps through the fixture rows (127 → 32): the line table's own answer.
      expect(frames[1].name).toBe('HELLO: 0000-MAIN (PERFORM 1000-INIT)');
      expect(frames[1].line).toBe(32);
    });

    it('falls back to the line table when the manifest records no call site for the range', async () => {
      const manifest = manifestWithCallSites();
      manifest.programs[0].controlFlow = { hasGoto: false, ranges: [], performs: [] };
      h = await startShim({
        manifests: [manifest],
        engineSetup: (engine) => installPerformStack(engine, pyRepr(`${HELLO_C}|130`))
      });
      await bringUp(h);
      const frames = await stopWithFrames(h, [frame(1, 'HELLO_', HELLO_COB, 37), frame(2, 'HELLO', HELLO_C, 220), frame(3, 'main', HELLO_C, 250)]);
      expect(frames[1].name).toBe('HELLO: 0000-MAIN (PERFORM 1000-INIT)');
      expect(frames[1].line).toBe(32);
    });
  });

  it('labels COBOL frames "<PROGRAM-ID>: <paragraph>" and leaves entry wrapper, main and CRT frames alone', async () => {
    h = await startShim({ manifests: [helloManifest(ROOT)] });
    await bringUp(h);
    const frames = await stopWithFrames(h, [
      frame(1, 'HELLO_', HELLO_COB, 38),
      frame(2, 'HELLO', HELLO_C, 220),
      frame(3, 'main', HELLO_C, 250),
      frame(4, '@__libc_start_main', undefined, 0)
    ]);
    expect(frames.map((f) => f.name)).toEqual(['HELLO: 1000-INIT', 'HELLO', 'main', '@__libc_start_main']);
    expect(frames[0].source?.path).toBe(HELLO_COB);
    expect(frames[0].line).toBe(38);
  });

  it('maps a generated-C location of the body function back to the COBOL line via the line map', async () => {
    h = await startShim({ manifests: [helloManifest(ROOT)] });
    await bringUp(h);
    const frames = await stopWithFrames(h, [frame(1, 'HELLO_', HELLO_C, 133), frame(2, 'main', HELLO_C, 250)]);
    expect(frames[0].name).toBe('HELLO: 0000-MAIN');
    expect(frames[0].line).toBe(32);
    expect(frames[0].source?.path).toBe(path.normalize(HELLO_COB));
    expect(frames[0].source?.name).toBe('hello.cob');
    expect(frames[1].name).toBe('main');
    expect(frames[1].line).toBe(250);
  });

  it('matches Windows-style engine paths against the manifest case-insensitively with normalised separators', async () => {
    h = await startShim({ manifests: [helloManifest('C:/work/cobol/examples')] });
    await bringUp(h);
    const frames = await stopWithFrames(h, [frame(1, 'HELLO_', 'c:\\Work\\COBOL\\examples\\HELLO.cob', 33)]);
    expect(frames[0].name).toBe('HELLO: 0000-MAIN');
  });

  it('serves WORKING-STORAGE scope for a COBOL frame and forwards scopes for other frames', async () => {
    h = await startShim({
      manifests: [helloManifest(ROOT)],
      engineSetup: (engine) => engine.on('scopes', () => ({ scopes: [{ name: 'Local', variablesReference: 12, expensive: false }] }))
    });
    await bringUp(h);
    await stopWithFrames(h, [frame(1, 'HELLO_', HELLO_COB, 32), frame(2, 'main', HELLO_C, 250)]);
    const cobol = scopesOf(await h.client.request('scopes', { frameId: 1 }));
    expect(cobol.map((s) => s.name)).toEqual(['WORKING-STORAGE']);
    expect(cobol[0].namedVariables).toBe(9);
    expect(cobol[0].variablesReference).toBeGreaterThanOrEqual(1 << 30);
    expect(h.engine.received('scopes')).toHaveLength(0);

    const native = scopesOf(await h.client.request('scopes', { frameId: 2 }));
    expect(native.map((s) => s.name)).toEqual(['Local']);
    expect(h.engine.received('scopes')).toHaveLength(1);
  });

  it('serves the nearest COBOL program up the stack, named for it, when the frame is inside libcob or a C helper', async () => {
    h = await startShim({
      manifests: [helloManifest(ROOT)],
      engineSetup: (engine) => engine.on('scopes', () => ({ scopes: [{ name: 'Local', variablesReference: 12, expensive: false }] }))
    });
    await bringUp(h);
    // Attached to a batch job asleep in C$SLEEP: libcob frames without source on top.
    await stopWithFrames(h, [
      frame(1, 'nanosleep', undefined, 0),
      frame(2, 'cob_sys_sleep', undefined, 0),
      frame(3, 'HELLO_', HELLO_COB, 40),
      frame(4, 'main', HELLO_C, 250)
    ]);
    const scopes = scopesOf(await h.client.request('scopes', { frameId: 1 }));
    expect(scopes.map((s) => s.name)).toEqual(['WORKING-STORAGE of HELLO (1000-INIT, 2 frames up)']);
    expect(scopes[0].namedVariables).toBe(9);
    expect(scopes[0].variablesReference).toBeGreaterThanOrEqual(1 << 30);
    expect(h.engine.received('scopes')).toHaveLength(0);
    // The frame the COBOL frame itself gets: bare names, same program.
    expect(scopesOf(await h.client.request('scopes', { frameId: 3 })).map((s) => s.name)).toEqual(['WORKING-STORAGE']);
    // Below every COBOL frame there is nothing to walk up to: the engine answers.
    expect(scopesOf(await h.client.request('scopes', { frameId: 4 })).map((s) => s.name)).toEqual(['Local']);
  });

  it('reuses the logical stack for walk-up when the client only asked for the top frame', async () => {
    h = await startShim({
      manifests: [helloManifest(ROOT)],
      engineSetup: (engine) => engine.on('scopes', () => ({ scopes: [{ name: 'Local', variablesReference: 12, expensive: false }] }))
    });
    await bringUp(h);
    const frames = [
      frame(1, 'nanosleep', undefined, 0),
      frame(2, 'cob_sys_sleep', undefined, 0),
      frame(3, 'HELLO_', HELLO_COB, 40),
      frame(4, 'main', HELLO_C, 250)
    ];
    h.engine.on('stackTrace', (args: DebugProtocol.StackTraceArguments) => {
      const start = args.startFrame ?? 0;
      const levels = args.levels && args.levels > 0 ? args.levels : frames.length;
      return { stackFrames: frames.slice(start, start + levels), totalFrames: frames.length };
    });
    // A breakpoint stop does not prefetch the stack.
    h.engine.emit('stopped', { reason: 'breakpoint', hitBreakpointIds: [9], threadId: 1, allThreadsStopped: true });
    await h.client.nextEvent('stopped');
    // The client sees one frame; the shim caches the whole logical stack before slicing it.
    await h.client.request('stackTrace', { threadId: 1, startFrame: 0, levels: 1 });

    const scopes = scopesOf(await h.client.request('scopes', { frameId: 1 }));
    expect(scopes.map((s) => s.name)).toEqual(['WORKING-STORAGE of HELLO (1000-INIT, 2 frames up)']);
    expect(h.engine.received('stackTrace')).toHaveLength(1);
    expect(h.engine.received('stackTrace')[0].arguments).toMatchObject({ threadId: 1, startFrame: 0 });
    expect(h.engine.received('stackTrace')[0].arguments).not.toHaveProperty('levels');
    expect(h.engine.received('scopes')).toHaveLength(0);
    // Once per thread and generation: a second walk-up in the same stop reuses the deep fetch.
    await h.client.request('scopes', { frameId: 2 });
    await h.client.request('evaluate', { expression: 'WS-COUNT', frameId: 2 });
    expect(h.engine.received('stackTrace')).toHaveLength(1);
  });

  it.each([2, 5, 30])('pages nested PERFORM frames with stable IDs when the first page starts at %i', async firstStart => {
    const manifest = helloManifest(ROOT);
    manifest.programs[0].procedure.paragraphs[1].labelId = 5;
    let depth = 2;
    h = await startShim({ manifests: [manifest], engineSetup: engine => {
      installMemory(engine, helloMemory());
      const memory = engine.handler('evaluate')!;
      engine.on('evaluate', (args, request) => {
        if (args.expression === DEPTH_EXPRESSION) return { result: String(args.frameId === 2 ? depth : 0) };
        if (/frame_stack\[\d+\]\.return_address_ptr/.test(args.expression)) return { result: '4096' };
        if (/frame_stack\[\d+\]\.perform_through/.test(args.expression)) return { result: '5' };
        if (args.expression.startsWith('/py ')) return { result: `${HELLO_COB}|32` };
        return memory(args, request);
      });
      engine.on('stackTrace', (args: DebugProtocol.StackTraceArguments) => ({
        stackFrames: [frame(args.threadId === 1 ? 1 : 101, 'nanosleep', undefined, 0),
          frame(args.threadId === 1 ? 2 : 102, 'HELLO_', HELLO_COB, 38),
          ...Array.from({ length: 12 }, (_, i) => frame(3 + i, `native-${i}`, undefined, 0))]
          .slice(args.startFrame ?? 0, args.levels === undefined ? undefined : (args.startFrame ?? 0) + args.levels),
        totalFrames: 14
      }));
    } });
    await bringUp(h);
    const page = async (startFrame: number, levels?: number, threadId = 1) => {
      const result = await h!.client.request('stackTrace', { threadId, startFrame, levels });
      expect(result.success).toBe(true);
      return result.body as DebugProtocol.StackTraceResponse['body'];
    };
    const first = await page(firstStart, 1);
    const all = await page(0, 0);
    expect(all.totalFrames).toBe(16);
    expect(all.stackFrames.slice(0, 5).map(f => f.id)).toEqual([1, 2, PERFORM_FRAME_ID_BASE, PERFORM_FRAME_ID_BASE + 1, 3]);
    expect(first.stackFrames).toEqual(all.stackFrames.slice(firstStart, firstStart + 1));
    const pages = await Promise.all([page(0, 2), page(2, 3), page(5)]);
    expect(pages.flatMap(p => p.stackFrames)).toEqual(all.stackFrames);
    expect(pages.every(p => p.totalFrames === 16)).toBe(true);
    expect((await page(2, 1)).stackFrames).toEqual([all.stackFrames[2]]);
    expect(h.engine.received('stackTrace')).toHaveLength(1);
    expect(scopesOf(await h.client.request('scopes', { frameId: all.stackFrames[3].id }))[0].name).toBe('WORKING-STORAGE');
    expect((await h.client.request('evaluate', { expression: 'WS-SCALED', frameId: all.stackFrames[3].id })).body.result).toBe('-123.45');
    expect((await page(0, 0, 2)).totalFrames).toBe(14);
    h.engine.emit('continued', { threadId: 1 });
    await h.client.nextEvent('continued');
    depth = 0;
    h.engine.emit('stopped', { reason: 'breakpoint', threadId: 1 });
    await h.client.nextEvent('stopped');
    expect((await page(0)).totalFrames).toBe(14);
    expect(h.engine.received('stackTrace')).toHaveLength(3);
  });

  it('forwards scopes without a walk-up when no manifest is loaded (nothing could be COBOL)', async () => {
    h = await startShim({
      manifests: [],
      engineSetup: (engine) => engine.on('scopes', () => ({ scopes: [{ name: 'Local', variablesReference: 12, expensive: false }] }))
    });
    await bringUp(h);
    await stopWithFrames(h, [frame(1, 'nanosleep', undefined, 0), frame(2, 'main', HELLO_C, 250)]);
    const before = h.engine.received('stackTrace').length;
    expect(scopesOf(await h.client.request('scopes', { frameId: 1 })).map((s) => s.name)).toEqual(['Local']);
    expect(h.engine.received('stackTrace')).toHaveLength(before);
  });

  it('forwards the original attach stop without scanning threads or stacks', async () => {
    h = await startShim({ manifests: [helloManifest(ROOT)] });
    await h.client.request('initialize', { clientID: 'test', adapterID: 'lldb' });
    await h.client.request('attach', { pid: 4242, __cobol: { manifestDirs: [h.manifestDir] } });
    // Windows attach: the OS injects a break thread (0x80000003); the job sleeps on its main thread.
    const stacks: Record<number, DebugProtocol.StackFrame[]> = {
      7: [frame(71, 'NtWaitForWorkViaWorkerFactory', undefined, 0), frame(72, 'TpCallbackMayRunLong', undefined, 0)],
      1: [frame(11, 'NtDelayExecution', undefined, 0), frame(12, 'cob_sys_sleep', undefined, 0), frame(13, 'HELLO_', HELLO_COB, 40), frame(14, 'main', HELLO_C, 250)]
    };
    h.engine.on('threads', () => ({ threads: [{ id: 7, name: 'thread #3' }, { id: 1, name: 'main' }] }));
    h.engine.on('stackTrace', (args: DebugProtocol.StackTraceArguments) => {
      const frames = stacks[args.threadId] ?? [];
      return { stackFrames: frames.slice(args.startFrame ?? 0, (args.startFrame ?? 0) + (args.levels || frames.length)), totalFrames: frames.length };
    });
    h.engine.emit('stopped', { reason: 'exception', description: 'Exception 0x80000003 encountered at address 0x7ffb59163ab0', threadId: 7, allThreadsStopped: true });
    const stopped = await h.client.nextEvent('stopped');

    expect(stopped.body).toEqual({
      reason: 'exception', description: 'Exception 0x80000003 encountered at address 0x7ffb59163ab0',
      threadId: 7, allThreadsStopped: true
    });
    expect(h.engine.received('threads')).toHaveLength(0);
    expect(h.engine.received('stackTrace')).toHaveLength(0);
    // A client can inspect the program thread explicitly.
    const frames = (await h.client.request('stackTrace', { threadId: 1, startFrame: 0, levels: 20 })).body.stackFrames as DebugProtocol.StackFrame[];
    expect(frames.map((f) => f.name)).toEqual(['NtDelayExecution', 'cob_sys_sleep', 'HELLO: 1000-INIT', 'main']);
    expect(scopesOf(await h.client.request('scopes', { frameId: 11 })).map((s) => s.name)).toEqual(['WORKING-STORAGE of HELLO (1000-INIT, 2 frames up)']);
  });

  it.each(['evaluate', 'scopes'])('finds COBOL data on demand after a worker stop for %s', async first => {
    h = await startShim({ manifests: [helloManifest(ROOT)], engineSetup: engine => installMemory(engine, helloMemory()) });
    await bringUp(h);
    const { engine, client } = h;
    engine.on('threads', () => ({ threads: [{ id: 0, name: '' }, { id: 7, name: 'worker' }, { id: 1, name: 'main' }] }));
    engine.on('stackTrace', ({ threadId }) => ({
      stackFrames: [threadId === 1 ? frame(13, 'HELLO_', HELLO_COB, 40) : frame(71, 'worker', undefined, 0)], totalFrames: 1
    }));
    engine.emit('stopped', { reason: 'pause', threadId: 7 });
    await client.nextEvent('stopped');
    expect(engine.received('threads')).toHaveLength(0);
    const scopes = async () => expect(scopesOf(await client.request('scopes', { frameId: 13 }))[0].name).toBe('WORKING-STORAGE');
    const evaluate = async () => expect((await client.request('evaluate', { expression: 'WS-COUNT' })).body?.result)
      .toBe('3 (evaluated in HELLO: 1000-INIT on thread 1)');
    if (first === 'scopes') await scopes();
    await evaluate();
    if (first === 'evaluate') await scopes();
    expect(engine.received('threads')).toHaveLength(1);
    expect(engine.received('stackTrace').map(r => r.arguments.threadId)).toEqual([7, 1]);
    // A named worker frame must never borrow another thread's data.
    engine.on('scopes', () => ({ scopes: [] }));
    const names = scopesOf(await client.request('scopes', { frameId: 71 })).map(scope => scope.name);
    expect(names.some(name => name.startsWith('WORKING-STORAGE'))).toBe(false);
    expect(await client.request('evaluate', { expression: 'WS-COUNT', frameId: 71 }))
      .toMatchObject({ success: false, message: expect.stringContaining('no COBOL frame') });
  });

  describe('sibling lookup', () => {
    const program = (id: number) => frame(id, 'HELLO_', HELLO_COB, 40);
    const worker = (id: number) => frame(id, 'worker', undefined, 0);
    const stack = (top: DebugProtocol.StackFrame) => ({ stackFrames: [top], totalFrames: 1 });
    const threads = (...ids: number[]) => ({ threads: ids.map(id => ({ id, name: 'thread ' + id })) });

    async function startLookup(timeout = 3000) {
      h = await startShim({
        manifests: [helloManifest(ROOT)], timing: { engineRequestTimeoutMs: timeout },
        engineSetup: engine => installMemory(engine, helloMemory())
      });
      await bringUp(h);
      const { client, engine } = h;
      engine.on('threads', () => threads(7, 1));
      engine.on('stackTrace', ({ threadId }) => stack(threadId === 7 ? worker(71) : program(threadId * 10 + 3)));
      engine.on('scopes', () => ({ scopes: [] }));
      const stop = () => engine.emit('stopped', { reason: 'pause', threadId: 7 });
      stop();
      await client.nextEvent('stopped');
      const evaluate = () => client.request('evaluate', { expression: 'WS-COUNT' });
      const reads = () => engine.received('stackTrace').map(r => r.arguments.threadId);
      return { client, engine, evaluate, reads, stop };
    }

    it('reads a changed thread list at the next stop', async () => {
      const { client, engine, evaluate, stop, reads } = await startLookup();
      expect((await evaluate()).body.result).toContain('on thread 1)');
      engine.emit('continued', { threadId: 7 });
      engine.on('threads', () => threads(7, 2));
      stop();
      await client.nextEvent('stopped');
      expect((await evaluate()).body.result).toContain('on thread 2)');
      expect(reads()).toEqual([7, 1, 7, 2]);
    });

    it('limits reads to the first eight siblings in engine order', async () => {
      const { engine, evaluate, reads } = await startLookup();
      engine.on('threads', () => threads(7, 12, 11, 10, 9, 8, 6, 5, 4, 3, 2, 1));
      expect((await evaluate()).body.result).toContain('on thread 12)');
      expect(reads()).toEqual([7, 12, 11, 10, 9, 8, 6, 5, 4]);
    });

    it('prefers the current COBOL stack without asking for siblings', async () => {
      const { engine, evaluate, reads } = await startLookup();
      engine.on('stackTrace', ({ threadId }) => stack(program(threadId * 10 + 3)));
      expect((await evaluate()).body.result).toBe('3 (evaluated in HELLO: 1000-INIT, 0 frames up)');
      expect(engine.received('threads')).toHaveLength(0);
      expect(reads()).toEqual([7]);
    });

    it('reuses a fully cached sibling stack', async () => {
      const { client, evaluate, reads } = await startLookup();
      await client.request('stackTrace', { threadId: 1 });
      await client.request('stackTrace', { threadId: 7 });
      expect((await evaluate()).body.result).toContain('on thread 1)');
      expect(reads()).toEqual([1, 7]);
    });

    it.each(['threads error', 'threads timeout', 'stack error', 'stack timeout'])('contains and remembers a %s until the next stop', async failure => {
      const { client, engine, evaluate, reads, stop } = await startLookup(300);
      const fail = () => failure.endsWith('timeout') ? new Promise(() => {}) : engineError('unavailable');
      const list = failure.startsWith('threads');
      if (list) engine.on('threads', fail);
      else engine.on('stackTrace', ({ threadId }) => threadId === 7 ? stack(worker(71)) : fail());
      for (let i = 0; i < 2; i++) {
        expect(await evaluate()).toMatchObject({ success: false, message: expect.stringContaining('no COBOL frame') });
      }
      expect(engine.received('threads')).toHaveLength(1);
      expect(reads()).toEqual(list ? [7] : [7, 1]);
      engine.on('threads', () => threads(7, 1));
      engine.on('stackTrace', ({ threadId }) => stack(threadId === 7 ? worker(71) : program(13)));
      stop();
      await client.nextEvent('stopped');
      expect((await evaluate()).body.result).toContain('on thread 1)');
    });

    it.each(['thread list', 'explicit current stack', 'explicit sibling', 'frameless sibling', 'frameless current stack'])(
      'discards a stale %s read across resume and frame ID reuse', async phase => {
        const { client, engine, reads } = await startLookup();
        const list = phase === 'thread list';
        const current = phase.endsWith('current stack');
        const explicit = phase.startsWith('explicit');
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        let entered!: () => void;
        const pending = new Promise<void>(resolve => { entered = resolve; });
        const hold = async () => { entered(); await gate; };
        if (list) engine.on('threads', async () => { await hold(); return threads(7, 1); });
        engine.on('stackTrace', async ({ threadId }) => {
          if (!list && threadId === (current ? 7 : 1)) await hold();
          return stack(threadId === 7 ? worker(71) : program(13));
        });
        const old = explicit ? client.request('scopes', { frameId: 13 }) : client.request('evaluate', { expression: 'WS-COUNT' });
        await pending;
        engine.emit('continued', { threadId: 7 });
        const freshThread = current ? 7 : 1;
        engine.emit('stopped', { reason: 'pause', threadId: freshThread });
        // Stop delivery is ordered behind the pending reply. Wait for the new
        // generation, then use its PERFORM depth read as a cache barrier.
        await waitFor(() => h!.logs.filter(line => line.includes('(stopped)')).length === 2);
        const freshId = phase === 'explicit current stack' ? 14 : 13;
        engine.on('stackTrace', () => stack(program(freshId)));
        const depth = engine.waitForRequest('evaluate');
        const fresh = client.request('stackTrace', { threadId: freshThread });
        expect((await depth).arguments.expression).toBe(DEPTH_EXPRESSION);
        release();
        if (explicit) expect(scopesOf(await old)).toEqual([]);
        else expect(await old).toMatchObject({ success: false, message: expect.stringContaining('no COBOL frame') });
        expect((await fresh).success).toBe(true);
        expect(reads()).toEqual(current || list ? [7, freshThread] : [7, 1, 1]);
        if (current) expect(engine.received('threads')).toHaveLength(0);
        expect(scopesOf(await client.request('scopes', { frameId: freshId }))[0].name).toBe('WORKING-STORAGE');
      }
    );
  });

  it('forwards the original pause stop for shared thread selection', async () => {
    h = await startShim({ manifests: [helloManifest(ROOT)] });
    await bringUp(h);
    const stacks: Record<number, DebugProtocol.StackFrame[]> = {
      7: [frame(71, 'NtWaitForWorkViaWorkerFactory', undefined, 0)],
      1: [frame(11, 'NtDelayExecution', undefined, 0), frame(12, 'cob_sys_sleep', undefined, 0), frame(13, 'HELLO_', HELLO_COB, 40), frame(14, 'main', HELLO_C, 250)]
    };
    h.engine.on('threads', () => ({ threads: [{ id: 7, name: 'thread #3' }, { id: 1, name: 'main' }] }));
    h.engine.on('stackTrace', (args: DebugProtocol.StackTraceArguments) => ({ stackFrames: stacks[args.threadId] ?? [], totalFrames: (stacks[args.threadId] ?? []).length }));
    // A launch session (no attach handshake): the first exception stop is the program's own trap.
    h.engine.emit('stopped', { reason: 'exception', description: 'Exception 0x80000003 encountered at address 0x1', threadId: 7, allThreadsStopped: true });
    expect((await h.client.nextEvent('stopped')).body).toMatchObject({ reason: 'exception', threadId: 7 });
    expect(h.engine.received('threads')).toHaveLength(0);
    // After a client pause, the server needs the original thread and reason to explain the move.
    await h.client.request('pause', { threadId: 1 });
    h.engine.emit('stopped', { reason: 'exception', description: 'Exception 0x80000003 encountered at address 0x1', threadId: 7, allThreadsStopped: true });
    expect((await h.client.nextEvent('stopped')).body).toMatchObject({ reason: 'exception', threadId: 7, description: 'Exception 0x80000003 encountered at address 0x1' });
    expect(h.engine.received('threads')).toHaveLength(0);
    expect(h.engine.received('stackTrace')).toHaveLength(0);
  });

  it('leaves a breakpoint stop, a step stop, an entry stop and a real fault on the thread the engine reported', async () => {
    h = await startShim({ manifests: [helloManifest(ROOT)] });
    await bringUp(h);
    h.engine.on('threads', () => ({ threads: [{ id: 7, name: 'thread #3' }, { id: 1, name: 'main' }] }));
    h.engine.on('stackTrace', () => ({ stackFrames: [frame(71, 'worker', undefined, 0)], totalFrames: 1 }));
    for (const body of [
      { reason: 'breakpoint', threadId: 7, hitBreakpointIds: [3] },
      { reason: 'step', threadId: 7 },
      { reason: 'entry', threadId: 7 },
      { reason: 'exception', description: 'Exception 0xc0000005 encountered at address 0x1', threadId: 7 },
      // A trap in the program's own code, no pause in flight and no attach handshake: the program's.
      { reason: 'exception', description: 'Exception 0x80000003 encountered at address 0x1', threadId: 7 }
    ]) {
      h.engine.emit('stopped', { allThreadsStopped: true, ...body });
      const stopped = await h.client.nextEvent('stopped');
      expect(stopped.body.threadId).toBe(7);
      expect(stopped.body.description).toBe(body.description);
    }
    expect(h.engine.received('threads')).toHaveLength(0);
  });

  it('adds LOCAL-STORAGE and LINKAGE only when the program has them, and appends engine scopes under --engine-scopes', async () => {
    h = await startShim({
      manifests: [callsManifest(ROOT)],
      argv: { engineScopes: true },
      engineSetup: (engine) => {
        installMemory(engine, callsMemory());
        engine.on('scopes', () => ({ scopes: [{ name: 'Local', variablesReference: 12, expensive: false }, { name: 'Static', variablesReference: 13, expensive: true }] }));
      }
    });
    await bringUp(h);
    await stopWithFrames(h, [frame(1, 'CALLSUB_', SUB_COB, 15), frame(2, 'CALLMAIN_', MAIN_C, 139)]);
    const sub = scopesOf(await h.client.request('scopes', { frameId: 1 }));
    expect(sub.map((s) => s.name)).toEqual(['WORKING-STORAGE', 'LOCAL-STORAGE', 'LINKAGE', 'Local', 'Static']);
    expect(sub[0].namedVariables).toBe(0);
    expect(sub[1].namedVariables).toBe(2);
    expect(sub[2].namedVariables).toBe(1);
    const main = scopesOf(await h.client.request('scopes', { frameId: 2 }));
    expect(main.map((s) => s.name)).toEqual(['WORKING-STORAGE', 'Local', 'Static']);
  });

  it('refetches the stack once for a frameId it has not seen this generation', async () => {
    const frames = [frame(1, 'HELLO_', HELLO_COB, 32), frame(2, 'main', HELLO_C, 250)];
    h = await startShim({
      manifests: [helloManifest(ROOT)],
      engineSetup: (engine) => {
        engine.on('stackTrace', () => ({ stackFrames: frames, totalFrames: 2 }));
        engine.on('scopes', () => ({ scopes: [{ name: 'Local', variablesReference: 12, expensive: false }] }));
      }
    });
    await bringUp(h);
    h.engine.emit('stopped', { reason: 'breakpoint', threadId: 1 });
    await h.client.nextEvent('stopped');
    // No client stackTrace yet: the shim must ask the engine itself.
    const cobol = scopesOf(await h.client.request('scopes', { frameId: 1 }));
    expect(cobol.map((s) => s.name)).toEqual(['WORKING-STORAGE']);
    expect(h.engine.received('stackTrace')).toHaveLength(1);
    expect(h.engine.received('stackTrace')[0].arguments).toMatchObject({ threadId: 1, startFrame: 0, levels: 64 });
    // Still unknown after the refetch: forwarded.
    const unknown = await h.client.request('scopes', { frameId: 99 });
    expect(scopesOf(unknown).map((s) => s.name)).toEqual(['Local']);
  });
});
