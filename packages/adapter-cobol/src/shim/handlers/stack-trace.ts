/**
 * `stackTrace` annotation: the engine's C-level frames rendered the COBOL way.
 *
 * A frame belongs to a program when its name is the program's body function
 * (`HELLO_`) or entry wrapper (`HELLO`), else when its source path is owned by
 * exactly one program. A body-function frame that the engine locates in the
 * generated C (a runtime check inlined between two statements, or the CALL
 * site the engine reports as `main.c:139`) is moved back onto the COBOL line
 * the `#line` map says it came from — with the raw location kept in the name
 * (`CALLMAIN: 0000-MAIN [main.c:139]`) so the user can still see where the
 * engine really is.
 *
 * Only the body function is remapped: the entry wrapper and `main` sit after
 * the body in the same `.c` and would map to the last statement.
 */
import path from 'node:path';
import type { DebugProtocol } from '@vscode/debugprotocol';
import type { CachedFrame, SessionState } from '../session-state.js';
import type { CobolSourceFile } from '../../manifest/schema.js';
import { EngineTimeoutError, type EngineRequester } from '../engine-client.js';
import { normalisePath, type ProgramEntry } from '../manifest-registry.js';

/** The engine's `presentationHint`-free view of one frame, before the shim's rewrite. */
interface FrameLocation {
  sourcePath?: string;
  line: number;
}

function identifyProgram(state: SessionState, frame: DebugProtocol.StackFrame): ProgramEntry | undefined {
  const byName = state.registry.programByFunction(frame.name);
  if (byName) {
    return byName;
  }
  const owners = state.registry.programsBySource(frame.source?.path);
  return owners.length === 1 ? owners[0] : undefined;
}

// One fixed CodeLLDB expression reads libcob's packed line and source in the
// selected frame. The source index belongs to the module, not the manifest.
const STATEMENT_EXPRESSION =
  '/py (lambda m: (lambda n, t: "unreadable" if n > 0xffffffff else ' +
  '"unmaintained" if t.GetValueAsUnsigned(1) == 0 and m.GetChildMemberWithName("module_name").GetValueAsUnsigned(0) != 0 else ' +
  '"unreadable" if n == 0 or t.GetValueAsUnsigned(1) == 0 else ' +
  '"%d|%s" % (n & 0xfffff, t.GetChildAtIndex(n >> 20, True, True).GetSummary()))' +
  '(m.GetChildMemberWithName("module_stmt").GetValueAsUnsigned(0x100000000), ' +
  'm.GetChildMemberWithName("module_sources")))(lldb.frame.FindVariable("module").Dereference())';

interface Statement { source: CobolSourceFile; line: number }

async function readStatement(engine: EngineRequester, frameId: number, entry: ProgramEntry, timeout: number): Promise<Statement | 'unmaintained' | 'timeout' | undefined> {
  try {
    const response = await engine.request('evaluate', { expression: STATEMENT_EXPRESSION, frameId, context: 'variables' }, timeout);
    const result = (response.body as DebugProtocol.EvaluateResponse['body'])?.result;
    if (!response.success || !result) return;
    // CodeLLDB quotes the Python string. The inner LLDB summary quotes the path.
    const value: string = result.startsWith('"') ? JSON.parse(result) : result;
    if (value === 'unmaintained') return value;
    const parts = /^(\d+)\|(?:0x[\da-f]+\s+)?(".*")$/i.exec(value);
    if (!parts || !Number(parts[1])) return;
    const file = normalisePath(JSON.parse(parts[2]));
    const sources = entry.manifest.sources;
    const segments = file.split('/').filter(part => part && part !== '..' && part !== '.');
    while (segments.length) {
      const suffix = '/' + segments.join('/');
      const matches = sources.filter(source => ('/' + normalisePath(source.path)).endsWith(suffix));
      if (matches.length === 1) {
        // -ftrace can leave module_stmt pointing at the paragraph header.
        const line = Number(parts[1]);
        if (!entry.program.procedure.statements.some(row => row.sourceFileId === matches[0].id && row.line === line)) return;
        return { source: matches[0], line };
      }
      if (matches.length > 1) return;
      segments.shift();
    }
  } catch (error) {
    if (error instanceof EngineTimeoutError) return 'timeout';
  }
}

const PLAIN_WARNING = 'COBOL statement not maintained. Using the plain-build map, exact when the other compiler options match. Build with -fsource-location or use manifestDirs from the actual build for certainty.';
const MISSING_WARNING = 'COBOL statement not maintained and plain-build translation unavailable. Estimating lines from the dump map. Use manifestDirs from the actual build.';
const READ_WARNING = 'A statement-level COBOL location could not be read via CodeLLDB /py (module_stmt and module_sources). Estimating lines from the dump map. Use manifestDirs from the actual build.';

/** Select generated coordinates once per program. Never change map on failed reads. */
export async function readRuntimeStatements(engine: EngineRequester, state: SessionState, frames: DebugProtocol.StackFrame[], warn: (message: string, timeout: boolean) => void): Promise<Map<number, Statement>> {
  const updates = new Map<number, Statement>();
  if (state.mode !== 'attach') return updates;
  const generation = state.generation;
  const deadline = Date.now() + 250;
  const seen = new Set<ProgramEntry>();
  let fallback: string | undefined;
  let timedOut = false;
  for (const frame of frames) {
    const entry = state.registry.programByFunction(frame.name);
    if (!entry || frame.name !== entry.program.cFunction || seen.has(entry)) continue;
    seen.add(entry); // Recursive activations share the newest module statement.
    if (!entry.manifest.generator?.argv?.includes('-C') || !state.registry.isGeneratedSource(entry, frame.source?.path)) continue;
    const remaining = deadline - Date.now();
    const statement = entry.statementMode === 'unmaintained' ? 'unmaintained'
      : remaining <= 0 ? 'timeout'
      : await state.memoise('module-stmt:' + entry.program.cFunction,
        () => readStatement(engine, frame.id, entry, remaining));
    if (generation !== state.generation) return new Map();
    if (statement && statement !== 'timeout' && !entry.statementMode) {
      entry.statementMode = statement === 'unmaintained' ? 'unmaintained' : 'maintained';
      const program = entry.program;
      if (entry.statementMode === 'unmaintained' && program.plainLineMap?.length) {
        // PERFORM ranges and return addresses use the same C coordinate system.
        entry.program = { ...program, lineMap: program.plainLineMap, controlFlow: program.plainControlFlow };
        state.dropProgramFrames(entry);
      }
    }
    if (typeof statement === 'object') {
      updates.set(frame.id, statement);
    } else if (state.registry.mapGeneratedLine(entry, frame.line)) {
      if (statement === 'timeout') timedOut = true;
      else if (entry.statementMode === 'unmaintained') fallback = entry.program.plainLineMap?.length ? PLAIN_WARNING : MISSING_WARNING;
      else fallback ??= READ_WARNING;
    }
  }
  if (fallback || timedOut) warn(fallback ?? READ_WARNING, !fallback);
  return updates;
}

function annotateOne(state: SessionState, frame: DebugProtocol.StackFrame, index: number, threadId: number, statement?: Statement): CachedFrame {
  const entry = identifyProgram(state, frame);
  const base: CachedFrame = {
    id: frame.id,
    index,
    threadId,
    program: entry,
    isCobol: false,
    label: frame.name,
    sourcePath: frame.source?.path,
    line: frame.line
  };
  if (!entry) {
    return base;
  }
  const program = entry.program;
  const isBody = frame.name === program.cFunction;
  const location: FrameLocation = { sourcePath: frame.source?.path, line: frame.line };
  let remappedFromC: CachedFrame['remappedFromC'];

  if (isBody && !state.registry.isManifestSource(location.sourcePath) && state.registry.isGeneratedSource(entry, location.sourcePath)) {
    const mapped = statement ?? state.registry.mapGeneratedLine(entry, frame.line);
    if (mapped) {
      remappedFromC = { path: location.sourcePath ?? '', line: frame.line };
      location.sourcePath = path.normalize(mapped.source.path);
      location.line = mapped.line;
      frame.source = { name: path.basename(mapped.source.path), path: location.sourcePath };
      frame.line = mapped.line;
      frame.column = 1;
    }
  }

  const fileId = location.sourcePath !== undefined ? state.registry.sourceIdByPath(entry, location.sourcePath) : undefined;
  if (fileId === undefined) {
    // A program frame without a COBOL location (entry wrapper, module init): keep the engine's name.
    return base;
  }
  const where = state.registry.procedureAt(entry, fileId, location.line);
  let label = where.paragraph ? `${program.programId}: ${where.paragraph}` : program.programId;
  if (remappedFromC) {
    label += ` [${path.basename(remappedFromC.path)}:${remappedFromC.line}]`;
  }
  frame.name = label;
  return {
    ...base,
    isCobol: isBody,
    label,
    paragraph: where.paragraph,
    section: where.section,
    sourcePath: location.sourcePath,
    line: location.line,
    remappedFromC
  };
}

/** Rewrite the frames in place and cache them for this generation. */
export function annotateStackFrames(state: SessionState, frames: DebugProtocol.StackFrame[], threadId: number, startFrame = 0, statements?: Map<number, Statement>): CachedFrame[] {
  state.ensureManifests();
  const cached: CachedFrame[] = [];
  frames.forEach((frame, i) => {
    const statement = statements?.get(frame.id) ?? state.frame(frame.id)?.liveStatement;
    const entry = annotateOne(state, frame, startFrame + i, threadId, statement);
    if (statement) entry.liveStatement = statement;
    state.cacheFrame(entry);
    cached.push(entry);
  });
  return cached;
}

/** COBOL source files as the policy recognises them (`COBOL_SOURCE_PATTERN` in @debugmcp/shared). */
const COBOL_SOURCE_EXT = /\.(cob|cbl|cobol|cpy|copy)$/i;

/** Whether a raw engine frame belongs to a COBOL program: a known body/entry function, or a COBOL source. */
export function isCobolProgramFrame(state: SessionState, frame: DebugProtocol.StackFrame): boolean {
  return state.registry.programByFunction(frame.name) !== undefined || COBOL_SOURCE_EXT.test(frame.source?.path ?? '');
}

/** Whether a raw engine frame is a COBOL statement the step loop may stop on (see `ManifestRegistry.isLandedLocation`). */
export function isLandedCobolFrame(state: SessionState, frame: DebugProtocol.StackFrame): boolean {
  const sourcePath = frame.source?.path;
  if (sourcePath === undefined) {
    return false;
  }
  if (!state.registry.isManifestSource(sourcePath)) {
    // No manifest covers this file (prebuilt without sources, attach without manifestDirs):
    // a stop on a COBOL source line is the best landing there is.
    return COBOL_SOURCE_EXT.test(sourcePath);
  }
  const byName = state.registry.programByFunction(frame.name);
  const candidates = byName ? [byName] : state.registry.programsBySource(sourcePath);
  return candidates.some((entry) => {
    const fileId = state.registry.sourceIdByPath(entry, sourcePath);
    return fileId !== undefined && state.registry.isLandedLocation(entry, fileId, frame.line);
  });
}
