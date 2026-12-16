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

const OPTION = '--web-hostname';
const CONFIG_FILE = 'web_dev_config.yaml';

export interface WebHostnameChoice {
  /** Tool arguments to add; empty when the user already chose a host. */
  args: string[];
  /** Set when the project's own file names the host, so the answer can say which one is used. */
  note?: string;
}

/**
 * The `server.host` of a `web_dev_config.yaml` text. Only the plain block form is read: anything
 * else counts as no host, which keeps the loopback default. So does a null host, because the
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
    return host === '' || host === '~' || host.toLowerCase() === 'null' ? undefined : host;
  }
  return undefined;
}

/** What to add to a `flutter run` command line so its web servers stay on this machine. */
export function chooseWebHostname(toolArgs: readonly string[], cwd: string | undefined): WebHostnameChoice {
  if (toolArgs.some((arg) => arg === OPTION || arg.startsWith(`${OPTION}=`))) return { args: [] };
  // The option beats the file in the Flutter tool, so a host the project chose has to be left to it.
  const host = cwd === undefined ? undefined : configuredWebHost(readText(path.join(cwd, CONFIG_FILE)));
  if (host !== undefined) {
    return { args: [], note: `no ${OPTION} added: ${CONFIG_FILE} sets the web server host to ${host}` };
  }
  return { args: [`${OPTION}=localhost`] };
}

function readText(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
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
