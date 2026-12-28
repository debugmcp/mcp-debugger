/**
 * Single formatter for Java JDI bridge compile failures and readiness warnings (#1540).
 */
import * as path from 'path';
import { sanitizeStderr, sanitizeStderrTail } from '@debugmcp/shared';

export const JDI_BRIDGE_RELEASE = 21;
const ERROR_LINE = /(?:^|:\s*)error:\s*(.+)$/i;
const INSTALL_JDK = `install JDK ${JDI_BRIDGE_RELEASE}+ (e.g. from https://adoptium.net/ or your OS/container package manager)`;
const PREBUILT_HINT = `point JDI_BRIDGE_DIR at a directory containing a precompiled JdiDapServer.class`;
const NO_JAVAC_NEXT = `Next step: ${INSTALL_JDK}, set JAVA_HOME or put javac on PATH and restart the MCP server for the change to take effect, or ${PREBUILT_HINT} (or install a published mcp-debugger release that ships precompiled bridge classes).`;
const SOURCE_MISSING_NEXT = `Next step: reinstall mcp-debugger (or @debugmcp/adapter-java) so the package includes the JDI bridge files, or ${PREBUILT_HINT}.`;

export type JdiBridgeFailureKind = 'no_javac' | 'javac_too_old' | 'javac_failed' | 'output_dir_not_writable' | 'source_missing';

export interface JdiBridgeFailure {
  kind: JdiBridgeFailureKind;
  outDir?: string;
  sourceFile?: string;
  javacPath?: string;
  javaHome?: string;
  javacVersion?: string;
  exitCode?: number | null;
  signal?: string | null;
  errnoCode?: string;
  diagnostics?: string;
  searchedDirs?: string[];
}

function selectDiagnostics(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const rawLines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const safeLines = sanitizeStderr(rawLines);
  const seen = new Set<string>();
  const errors: string[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    if (!ERROR_LINE.test(rawLines[i]!)) continue;
    const safe = safeLines[i]!;
    const key = ERROR_LINE.exec(safe)?.[1]?.trim() ?? safe;
    if (!seen.has(key)) { seen.add(key); errors.push(safe); }
  }
  if (errors.length === 0) return sanitizeStderrTail(trimmed, { maxLines: 15, maxChars: 2000 }) || undefined;
  const kept = errors.slice(0, 15);
  let out = kept.join('\n');
  if (out.length > 2000) out = out.slice(0, 2000) + '…';
  return errors.length > kept.length ? `${out} (first ${kept.length} of ${errors.length} distinct errors)` : out;
}

const precompileCmd = (sourceFile?: string): string =>
  `javac --release ${JDI_BRIDGE_RELEASE} -d <writable-dir> "${sourceFile ?? '<path-to-JdiDapServer.java>'}"`;

const exitDetail = (f: JdiBridgeFailure): string =>
  typeof f.exitCode === 'number' ? `exited with code ${f.exitCode}` : f.signal ? `was terminated by signal ${f.signal}` : f.errnoCode ? `failed to start (${f.errnoCode})` : 'failed';

/** One formatter for every observed JDI bridge compilation failure. */
export function formatJdiBridgeFailure(f: JdiBridgeFailure): string {
  const req = JDI_BRIDGE_RELEASE;
  const dir = f.outDir ?? 'java/out';
  const diag = selectDiagnostics(f.diagnostics);
  const javacRef = f.javacPath ? `javac (${f.javacPath})` : 'javac';
  const precompile = `compile with \`${precompileCmd(f.sourceFile)}\` and set JDI_BRIDGE_DIR=<writable-dir>`;
  const parts: string[] = [];

  switch (f.kind) {
    case 'no_javac': {
      const where = f.javaHome ? `JAVA_HOME/bin (${path.join(f.javaHome, 'bin')}) and PATH` : 'PATH (JAVA_HOME is not set)';
      parts.push(`Failed to compile the Java JDI bridge into ${dir}: javac not found (looked in ${where}; a JRE alone cannot compile the bridge; JDK ${req}+ is required).`, NO_JAVAC_NEXT);
      break;
    }
    case 'javac_too_old':
      parts.push(`Failed to compile the Java JDI bridge into ${dir}: javac${f.javacVersion ? ` ${f.javacVersion}` : ''}${f.javacPath ? ` (${f.javacPath})` : ''} is too old (JDK ${req}+ is required for --release ${req}).`);
      if (diag) parts.push(`javac diagnostics:\n${diag}`);
      parts.push(`Next step: ${INSTALL_JDK}, set JAVA_HOME or put JDK ${req}+ ahead of older JDKs on PATH and restart the MCP server, or ${PREBUILT_HINT}.`);
      break;
    case 'javac_failed': {
      const jdiHint = diag && /com\.sun\.jdi/i.test(diag) ? ` (ensure a full JDK ${req}+ with the jdk.jdi module is installed)` : '';
      parts.push(`Failed to compile the Java JDI bridge into ${dir}: ${javacRef} ${exitDetail(f)}.`);
      if (diag) parts.push(`javac diagnostics:\n${diag}`);
      parts.push(`Next step: review the javac diagnostics above${jdiHint}, or ${precompile}, or reinstall mcp-debugger.`);
      break;
    }
    case 'output_dir_not_writable': {
      const notDir = f.errnoCode === 'EEXIST' || f.errnoCode === 'ENOTDIR';
      parts.push(notDir ? `Failed to compile the Java JDI bridge into ${dir}: ${dir} exists and is not a directory (${f.errnoCode}).` : `Failed to compile the Java JDI bridge into ${dir}: output directory is not writable${f.errnoCode ? ` (${f.errnoCode})` : ''}.`);
      if (diag) parts.push(`Diagnostics:\n${diag}`);
      parts.push(notDir ? `Next step: remove or rename ${dir}, or ${precompile}.` : `Next step: make ${dir} writable by the current user, or ${precompile}, or install a published mcp-debugger release that ships precompiled bridge classes.`);
      break;
    }
    case 'source_missing': {
      const looked = f.searchedDirs?.length ? ` (looked in ${f.searchedDirs.join(', ')})` : '';
      parts.push(`The JDI bridge is not compiled and its source (JdiDapServer.java) was not found in the installed package${looked}.`, SOURCE_MISSING_NEXT);
      break;
    }
  }
  return diag ? parts.join('\n') : parts.join(' ');
}

/** Present-tense doctor/validation description when no compiled bridge exists (no compile attempted). */
export function formatJdiBridgeUncompiledStatus(
  state: { kind: 'source_missing'; searchedDirs: string[] } | { kind: 'no_javac' } | { kind: 'javac_found'; outDir: string; sourceFile: string; javacPath: string }
): string {
  if (state.kind === 'source_missing') {
    const looked = state.searchedDirs.length ? ` (looked in ${state.searchedDirs.join(', ')})` : '';
    return `JDI bridge is not compiled, and its source (JdiDapServer.java) was not found in the installed package${looked}, so a launch cannot compile it. ${SOURCE_MISSING_NEXT}`;
  }
  if (state.kind === 'no_javac') {
    return `JDI bridge is not compiled, and no javac was found in JAVA_HOME/bin or on PATH, so a launch cannot compile it. ${NO_JAVAC_NEXT}`;
  }
  return `JDI bridge is not compiled; a launch will try to compile it into ${state.outDir} with ${state.javacPath} (its version is not checked here). To precompile elsewhere, run \`${precompileCmd(state.sourceFile)}\` and set JDI_BRIDGE_DIR=<writable-dir>.`;
}

export function formatJdiBridgeStaleWarning(info: { bridgeDir: string; sourceFile?: string | null; failure?: JdiBridgeFailure; fallbackError?: string }): string {
  if (info.failure) return `JDI bridge source is newer than the compiled class at ${info.bridgeDir} and could not be recompiled. ${formatJdiBridgeFailure(info.failure)}`;
  const suffix = `To use a precompiled bridge instead, run \`${precompileCmd(info.sourceFile ?? undefined)}\` and set JDI_BRIDGE_DIR=<writable-dir>.`;
  return info.fallbackError
    ? `JDI bridge source is newer than the compiled class at ${info.bridgeDir} and could not be recompiled (${info.fallbackError}). ${suffix}`
    : `JDI bridge source is newer than the compiled class at ${info.bridgeDir}; the next launch or attach will try to recompile it (JDK ${JDI_BRIDGE_RELEASE}+ javac required). ${suffix}`;
}
