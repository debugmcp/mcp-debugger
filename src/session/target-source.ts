/** Host source is evidence about a target only while the target is verified local. */
import type { AdapterPolicy, IFileSystem, ILogger } from '@debugmcp/shared';
import { createLineReader } from '../utils/line-reader.js';
import type { SimpleFileChecker } from '../utils/simple-file-checker.js';
import { createBuildStalenessChecker } from './breakpoints/build-staleness.js';
import { targetNotVerifiedLocal, type RunFacts } from './run-facts.js';
import type { ManagedSession } from './session-store.js';

type Target = Pick<RunFacts, 'attached' | 'targetLocality' | 'targetChangeInFlight'>;

export function isForeignAttach(run: Target): boolean {
  return targetNotVerifiedLocal(run.attached, run.targetLocality, run.targetChangeInFlight);
}

function wordedLocality(run: Target): RunFacts['targetLocality'] {
  return run.targetChangeInFlight ? 'unknown' : run.targetLocality;
}

/** One cache per server, shared by every bound view. */
export class TargetSourceProvider {
  private readonly lineReader;
  private readonly buildStaleness;

  constructor(fs: IFileSystem, logger: ILogger) {
    this.lineReader = createLineReader(fs, logger);
    this.buildStaleness = createBuildStalenessChecker(fs, logger);
  }

  targetSourceFor(
    facts: () => RunFacts | undefined,
    policy: () => AdapterPolicy,
    files: SimpleFileChecker,
    logger: ILogger
  ) {
    const { lineReader, buildStaleness } = this;
    function disclosure(file: string, run = facts()) {
      if (run && isForeignAttach(run)) {
        return `Line context is read from ${file} on this host; the target is not verified to be on this host, so this may not be the source it runs.`;
      }
    }

    async function embedded(file: string, line: number, label: string) {
      try {
        const result = await lineReader.getLineContext(file, line, { contextLines: 2 });
        if (result) return { lineContent: result.lineContent, surrounding: result.surrounding };
      } catch (error) {
        logger.debug(`Could not get line context for ${label}`, { file, line, error });
      }
      return undefined;
    }

    return {
      async lineContext(file: string, line: number, label: string) {
        const note = disclosure(file);
        const context = await embedded(file, line, label);
        return { context, note: context && note };
      },

      async sourceContext(file: string, line: number, contextLines: number) {
        const run = facts();
        const fileCheck = await files.checkExists(file);
        if (!fileCheck.exists) return { fileCheck };
        const note = disclosure(fileCheck.effectivePath, run);
        const context = await lineReader.getLineContextResult(fileCheck.effectivePath, line, { contextLines });
        return { fileCheck, context, note };
      },

      async breakpointEcho(file: string, line: number, addressable: boolean) {
        const run = facts();
        if (run && isForeignAttach(run)) {
          return { note: wordedLocality(run) === 'remote'
            ? "content and context omitted: the target of this attach is not on the mcp-debugger host, so the host file is not the debuggee's source"
            : "content and context omitted: the target host of this attach is not known, so the host file may not be the debuggee's source" };
        }
        return { context: addressable ? await embedded(file, line, 'breakpoint') : undefined };
      },

      async staleBuild(file: string) {
        const run = facts();
        if (!run || isForeignAttach(run)) return undefined;
        return buildStaleness.check(file, policy(), run.launch);
      },

      async breakpointFile(file: string) {
        const run = facts();
        const check = run && isForeignAttach(run) ? undefined : await files.checkExists(file);
        return { check, attached: run?.attached, locality: run && wordedLocality(run) };
      },

      async linesForAddressing(file: string) {
        const run = facts();
        if (run && isForeignAttach(run)) return undefined;
        return lineReader.getFileLines(file);
      }
    };
  }
}

export type TargetSource = ReturnType<TargetSourceProvider['targetSourceFor']>;

export interface AnchorSourceDeps {
  fileSystem: Pick<IFileSystem, 'readFile'>;
  targetChangeInFlight?(sessionId: string): boolean;
}

/** Replay needs fresh text, never the line cache. Recheck before each file. */
export function readForAnchors(
  session: Partial<Pick<ManagedSession, 'run' | 'id'>>,
  deps: AnchorSourceDeps,
  file: string
) {
  const changing = session.id !== undefined && deps.targetChangeInFlight?.(session.id);
  if (targetNotVerifiedLocal(session.run?.attachMode === true, session.run?.attachLocality, changing)) {
    return { withheld: true as const, locality: changing ? 'unknown' as const : session.run?.attachLocality };
  }
  return { withheld: false as const, content: deps.fileSystem.readFile(file, 'utf8') };
}
