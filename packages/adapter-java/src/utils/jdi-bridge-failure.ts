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

const MAX_ERRORS = 15;
const MAX_CHARS = 2000;
const MAX_DETAILS = 3;

interface DiagnosticBlock {
  headline: string;
  details: string[];
}

type DiagnosticLineKind = 'caret' | 'source' | 'blank' | 'error' | 'other' | 'detail';

function classifyDiagnosticLine(line: string, index: number, lines: string[]): DiagnosticLineKind {
  const trimmed = line.trim();
  if (trimmed === '^') return 'caret';
  // Only the following caret identifies echoed source. If output is truncated
  // before it, the source may be classified as a detail or an error.
  if (lines[index + 1]?.trim() === '^') return 'source';
  if (!trimmed) return 'blank';
  if (!/^\s/.test(line)) return ERROR_LINE.test(line) ? 'error' : 'other';
  return 'detail';
}

function parseDiagnosticBlocks(raw: string): DiagnosticBlock[] {
  const rawLines = raw.split(/\r?\n/);
  const kinds = rawLines.map(classifyDiagnosticLine);
  const safeLines = sanitizeStderr(rawLines);
  const blocks: DiagnosticBlock[] = [];
  let current: DiagnosticBlock | undefined;
  for (const [i, kind] of kinds.entries()) {
    if (kind === 'error') {
      current = { headline: safeLines[i]!, details: [] };
      blocks.push(current);
    } else if (kind === 'other') {
      current = undefined;
    } else if (kind === 'detail' && current && current.details.length < MAX_DETAILS) {
      current.details.push(safeLines[i]!);
    }
  }
  return blocks;
}

function selectDiagnostics(raw: string | undefined): string | undefined {
  if (!raw?.trim()) return undefined;
  const blocks = parseDiagnosticBlocks(raw);
  if (!blocks.length) return sanitizeStderrTail(raw.trim(), { maxLines: 15, maxChars: MAX_CHARS }) || undefined;
  const seen = new Set<string>();
  let out = '';
  let shown = 0;
  let full = false;
  for (const { headline, details } of blocks) {
    const key = ERROR_LINE.exec(headline)?.[1]?.trim() ?? headline;
    if (seen.has(key)) continue;
    seen.add(key);
    // Keep counting distinct errors even when no more headlines fit.
    if (full || shown === MAX_ERRORS) continue;
    if (shown && out.length + 1 + headline.length > MAX_CHARS) {
      full = true;
      continue;
    }
    if (shown) out += '\n';
    out += [headline, ...details].join('\n');
    shown++;
    if (out.length > MAX_CHARS) {
      out = out.slice(0, MAX_CHARS).trimEnd() + '…';
      full = true;
    }
  }
  return seen.size > shown ? `${out} (first ${shown} of ${seen.size} distinct errors)` : out;
}

function javacSearchLocations(javaHome?: string): string {
  return javaHome ? `JAVA_HOME/bin (${path.join(javaHome, 'bin')}) and PATH` : 'PATH (JAVA_HOME is not set)';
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
      const where = javacSearchLocations(f.javaHome);
      parts.push(`Failed to compile the Java JDI bridge into ${dir}: javac not found (looked in ${where}; a JRE alone cannot compile the bridge; JDK ${req}+ is required).`, NO_JAVAC_NEXT);
      break;
    }
    case 'javac_too_old':
      parts.push(`Failed to compile the Java JDI bridge into ${dir}: javac${f.javacVersion ? ` ${f.javacVersion}` : ''}${f.javacPath ? ` (${f.javacPath})` : ''} is too old (JDK ${req}+ is required for --release ${req}).`);
      if (diag) parts.push(`javac diagnostics:\n${diag}`);
      parts.push(`Next step: ${INSTALL_JDK}, set JAVA_HOME or put JDK ${req}+ ahead of older JDKs on PATH and restart the MCP server, or ${PREBUILT_HINT}.`);
      break;
    case 'javac_failed': {
      const jdiHint = /com\.sun\.jdi/i.test(f.diagnostics ?? '') ? ` (ensure a full JDK ${req}+ with the jdk.jdi module is installed)` : '';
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
  state: { kind: 'source_missing'; searchedDirs: string[] } | { kind: 'no_javac'; javaHome?: string } | { kind: 'javac_found'; outDir: string; sourceFile: string; javacPath: string }
): string {
  if (state.kind === 'source_missing') {
    const looked = state.searchedDirs.length ? ` (looked in ${state.searchedDirs.join(', ')})` : '';
    return `JDI bridge is not compiled, and its source (JdiDapServer.java) was not found in the installed package${looked}, so a launch cannot compile it. ${SOURCE_MISSING_NEXT}`;
  }
  if (state.kind === 'no_javac') {
    return `JDI bridge is not compiled, and no javac was found (looked in ${javacSearchLocations(state.javaHome)}), so a launch cannot compile it. ${NO_JAVAC_NEXT}`;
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
