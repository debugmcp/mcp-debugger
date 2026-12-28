/**
 * Single formatter for Java JDI bridge compile failures and readiness warnings (#1540).
 */
import { sanitizeStderrTail } from '@debugmcp/shared';

export const JDI_BRIDGE_RELEASE = 21;

export type JdiBridgeFailureKind =
  | 'no_javac'
  | 'javac_too_old'
  | 'javac_failed'
  | 'output_dir_not_writable'
  | 'source_missing'
  | 'compile_timeout';

export interface JdiBridgeFailure {
  kind: JdiBridgeFailureKind;
  outDir?: string;
  sourceFile?: string;
  javacPath?: string;
  javacVersion?: string;
  exitCode?: number | null;
  signal?: string | null;
  errnoCode?: string;
  diagnostics?: string;
  searchedDirs?: string[];
}

function sanitizeDiagnostics(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  return sanitizeStderrTail(trimmed, { maxLines: 15, maxChars: 2000 }) || undefined;
}

const precompileCmd = (sourceFile?: string): string =>
  `javac --release ${JDI_BRIDGE_RELEASE} -d <writable-dir> "${sourceFile ?? '<path-to-JdiDapServer.java>'}"`;

function exitDetail(f: JdiBridgeFailure): string {
  if (typeof f.exitCode === 'number') return `exited with code ${f.exitCode}`;
  if (f.signal) return `was terminated by signal ${f.signal}`;
  return f.errnoCode ? `failed to start (${f.errnoCode})` : 'failed';
}

/** One formatter for every JDI bridge compilation failure. */
export function formatJdiBridgeFailure(f: JdiBridgeFailure): string {
  const req = JDI_BRIDGE_RELEASE;
  const dir = f.outDir ?? f.searchedDirs?.[0] ?? 'java/out';
  const diag = sanitizeDiagnostics(f.diagnostics);
  const javacRef = f.javacPath ? `javac (${f.javacPath})` : 'javac';
  const precompile = `compile with \`${precompileCmd(f.sourceFile)}\` and set JDI_BRIDGE_DIR=<writable-dir>`;
  const installJdk = `install JDK ${req}+ (e.g. from https://adoptium.net/ or your OS/container package manager)`;
  const prebuiltHint = `point JDI_BRIDGE_DIR at a directory containing a precompiled JdiDapServer.class`;
  const parts: string[] = [];

  switch (f.kind) {
    case 'no_javac':
      parts.push(
        `Failed to compile the Java JDI bridge into ${dir}: javac not found (a JRE alone cannot compile the bridge; JDK ${req}+ is required).`,
        `Next step: ${installJdk} and set JAVA_HOME or put javac on PATH, or ${prebuiltHint} (or install a published mcp-debugger release that ships precompiled bridge classes).`
      );
      break;
    case 'javac_too_old':
      parts.push(`Failed to compile the Java JDI bridge into ${dir}: javac${f.javacVersion ? ` ${f.javacVersion}` : ''}${f.javacPath ? ` (${f.javacPath})` : ''} is too old (JDK ${req}+ is required for --release ${req}).`);
      if (diag) parts.push(`javac diagnostics:\n${diag}`);
      parts.push(`Next step: ${installJdk} and set JAVA_HOME or put JDK ${req}+ ahead of older JDKs on PATH, or ${prebuiltHint}.`);
      break;
    case 'javac_failed':
      parts.push(`Failed to compile the Java JDI bridge into ${dir}: ${javacRef} ${exitDetail(f)}.`);
      if (diag) parts.push(`javac diagnostics:\n${diag}`);
      parts.push(`Next step: review the javac diagnostics above (ensure a full JDK ${req}+ with the jdk.jdi module is installed), or ${precompile}, or reinstall mcp-debugger.`);
      break;
    case 'output_dir_not_writable':
      parts.push(`Failed to compile the Java JDI bridge into ${dir}: output directory is not writable${f.errnoCode ? ` (${f.errnoCode})` : ''}.`);
      if (diag) parts.push(`Diagnostics:\n${diag}`);
      parts.push(`Next step: make ${dir} writable by the current user, or ${precompile}, or install a published mcp-debugger release that ships precompiled bridge classes.`);
      break;
    case 'source_missing':
      parts.push(`Failed to compile the Java JDI bridge into ${dir}: JdiDapServer.java was not found in the installed package.`);
      if (f.searchedDirs?.length) parts.push(`Searched: ${f.searchedDirs.join(', ')}.`);
      parts.push(`Next step: reinstall mcp-debugger (or @debugmcp/adapter-java) so the package includes the JDI bridge files, or ${prebuiltHint}.`);
      break;
    case 'compile_timeout':
      parts.push(`Failed to compile the Java JDI bridge into ${dir}: ${javacRef} timed out.`);
      if (diag) parts.push(`javac diagnostics:\n${diag}`);
      parts.push(`Next step: check whether the host or JDK is overloaded or blocked, then retry, or ${precompile}.`);
      break;
  }

  return diag ? parts.join('\n') : parts.join(' ');
}

export function formatJdiBridgePendingCompile(info: { outDir: string; sourceFile: string; javacPath: string }): string {
  return `JDI bridge is not compiled yet; first Java launch or attach will compile it into ${info.outDir} using ${info.javacPath}. To precompile elsewhere, run \`${precompileCmd(info.sourceFile)}\` and set JDI_BRIDGE_DIR=<writable-dir>.`;
}

export function formatJdiBridgeStaleWarning(info: { bridgeDir: string; sourceFile?: string | null; failure?: JdiBridgeFailure; fallbackError?: string }): string {
  if (info.failure) {
    return `JDI bridge source is newer than the compiled class at ${info.bridgeDir} and could not be recompiled. ${formatJdiBridgeFailure(info.failure)}`;
  }
  const suffix = `To use a precompiled bridge instead, run \`${precompileCmd(info.sourceFile ?? undefined)}\` and set JDI_BRIDGE_DIR=<writable-dir>.`;
  if (info.fallbackError) {
    return `JDI bridge source is newer than the compiled class at ${info.bridgeDir} and could not be recompiled (${info.fallbackError}). ${suffix}`;
  }
  return `JDI bridge source is newer than the compiled class at ${info.bridgeDir}; the next launch or attach will recompile it (JDK ${JDI_BRIDGE_RELEASE}+ javac required). ${suffix}`;
}
