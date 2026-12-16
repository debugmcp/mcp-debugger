/**
 * Which address a Flutter web session's servers listen on (issue #1391).
 *
 * `flutter run` on a web device serves the app, its Dart source and the dwds endpoints. Without a
 * host the Flutter tool binds them to every interface, so other machines on the network can read
 * them while the session lasts. The adapter therefore names `localhost` on every `flutter run`:
 * the option is ignored by the other devices, and matching device ids would miss a prefix
 * (`-d chr`), a `-d` inside `toolArgs`, and a launch that lets the tool pick the device.
 */
import fs from 'node:fs';
import path from 'node:path';
import { findPubspec } from '../runner.js';

const OPTION = '--web-hostname';
const CONFIG_FILE = 'web_dev_config.yaml';
/** A host name or an IP address: a value of any other shape is YAML syntax that is not read here. */
const HOST = /^[\w.:-]+$/;
/** A `host` key in any YAML spelling, on a line that is not a comment. */
const HOST_KEY = /^[^#\n]*\bhost["']?[ \t]*:/m;

export interface WebHostnameChoice {
  /** Tool arguments to add; empty when the user already chose a host. */
  args: string[];
  /** What the launch answer should say when the project's own file names a host. */
  note?: string;
}

/**
 * The `server.host` of a `web_dev_config.yaml` text. Only the usual block form is read: any other
 * spelling counts as no host, which keeps the loopback default. So does a null host, because the
 * Flutter tool reads that as "every interface".
 */
export function configuredWebHost(text: string): string | undefined {
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '' && !line.trim().startsWith('#'));
  const server = lines.findIndex((line) => stripComment(line) === 'server:');
  if (server === -1) return undefined;
  const block = lines.slice(server + 1);
  const depth = indentOf(block[0] ?? '');
  if (depth === 0) return undefined;
  for (const line of block) {
    if (indentOf(line) < depth) return undefined;
    const entry = stripComment(line.slice(depth));
    if (!entry.startsWith('host:')) continue;
    const host = entry.slice('host:'.length).trim().replace(/^(["'])(.*)\1$/, '$2');
    return HOST.test(host) && host.toLowerCase() !== 'null' ? host : undefined;
  }
  return undefined;
}

/** What to add to a `flutter run` command line so its web servers stay on this machine. */
export function chooseWebHostname(toolArgs: readonly string[], cwd: string | undefined): WebHostnameChoice {
  if (toolArgs.some((arg) => arg === OPTION || arg.startsWith(`${OPTION}=`))) return { args: [] };
  // The option beats the file in the Flutter tool, so a host the project chose has to be left to it.
  const text = projectConfig(cwd);
  const host = configuredWebHost(text);
  if (host !== undefined) {
    return { args: [], note: `no ${OPTION} added: ${CONFIG_FILE} sets the web server host to ${host}` };
  }
  const args = [`${OPTION}=localhost`];
  if (!HOST_KEY.test(text)) return { args };
  return { args, note: `${args[0]} added: the host in ${CONFIG_FILE} could not be read; to use another one, pass ${OPTION} in toolArgs` };
}

/** The file `flutter run` reads: the tool first moves to the nearest directory with a pubspec. */
function projectConfig(cwd: string | undefined): string {
  const pubspec = findPubspec(cwd ?? process.cwd());
  if (pubspec === undefined) return '';
  try {
    return fs.readFileSync(path.join(path.dirname(pubspec), CONFIG_FILE), 'utf8');
  } catch {
    return '';
  }
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

function stripComment(line: string): string {
  const comment = line.search(/\s#/);
  return (comment === -1 ? line : line.slice(0, comment)).trimEnd();
}
