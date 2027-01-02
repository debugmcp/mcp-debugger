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
import type { EngineRequester } from '../engine-client.js';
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

// libcob's COB_GET_LINE_NUM and COB_GET_FILE_NUM split module_stmt at bit 20.
// Read the running module's own source table: its indices aren't manifest IDs.
async function matchesStatement(engine: EngineRequester, frameId: number, source: string, line: number): Promise<boolean> {
  const read = async (expression: string) => {
    const response = await engine.request('evaluate', { expression, frameId, context: 'variables' });
    return response.success ? (response.body as DebugProtocol.EvaluateResponse['body'])?.result : undefined;
  };
  try {
    if (Number(await read('/nat (unsigned int)(module->module_stmt & 0xfffff)')) !== line) return false;
    const result = await read('/nat module->module_sources[module->module_stmt >> 20]');
    const file: unknown = result && JSON.parse(result);
    return typeof file === 'string' && normalisePath(file) === normalisePath(source);
  } catch {
    // Without readable debug data keep the engine location.
    return false;
  }
}

async function annotateOne(engine: EngineRequester, state: SessionState, frame: DebugProtocol.StackFrame, index: number, threadId: number): Promise<CachedFrame> {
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
    const mapped = state.registry.mapGeneratedLine(entry, frame.line);
    if (mapped) {
      if (state.mode === 'attach' && entry.manifest.generator?.argv?.includes('-C')) {
        if (path.basename(normalisePath(location.sourcePath ?? '')) !== path.basename(normalisePath(program.generated.c))) return base;
        const matches = await state.memoise(`module-stmt:${frame.id}`, () =>
          matchesStatement(engine, frame.id, mapped.source.path, mapped.line));
        if (!matches) return base;
      }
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
export async function annotateStackFrames(engine: EngineRequester, state: SessionState, frames: DebugProtocol.StackFrame[], threadId: number, startFrame = 0): Promise<CachedFrame[]> {
  state.ensureManifests();
  const cached: CachedFrame[] = [];
  const generation = state.generation;
  for (const [i, frame] of frames.entries()) {
    const entry = await annotateOne(engine, state, frame, startFrame + i, threadId);
    if (generation !== state.generation) break;
    state.cacheFrame(entry);
    cached.push(entry);
  }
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
