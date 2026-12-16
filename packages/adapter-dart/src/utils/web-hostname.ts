/**
 * Which address a Flutter web session's servers listen on (issue #1391).
 *
 * `flutter run` on a web device serves the app, its Dart source and the dwds endpoints. Without a
 * host the Flutter tool binds them to every interface, so other machines on the network can read
 * them while the session lasts. The adapter therefore names `localhost` on every `flutter run`
 * whose `toolArgs` name no host: the option is ignored by the other devices, and matching device
 * ids would miss a prefix (`-d chr`), a `-d` inside `toolArgs`, and a launch that lets the tool
 * pick the device.
 *
 * The option beats a `host` in the project's `web_dev_config.yaml`. That is deliberate: only the
 * launch opens a session to the network, so a misread file can cost a message, never the
 * protection.
 */
import fs from 'node:fs';
import path from 'node:path';
import { findPubspec } from '../runner.js';

const OPTION = '--web-hostname';
const CONFIG_FILE = 'web_dev_config.yaml';
/** Something like a `host` key, outside a comment. It decides only whether to add the note. */
const HOST_KEY = /^[^#\n]*\bhost["']?[ \t]*:/m;

export interface WebHostnameChoice {
  /** Tool arguments to add; empty when the launch already names a host. */
  args: string[];
  /** What the launch answer should say when the project's own file names a host. */
  note?: string;
}

/** What to add to a `flutter run` command line so its web servers stay on this machine. */
export function chooseWebHostname(toolArgs: readonly string[], cwd: string | undefined): WebHostnameChoice {
  if (toolArgs.some((arg) => arg === OPTION || arg.startsWith(`${OPTION}=`))) return { args: [] };
  const args = [`${OPTION}=localhost`];
  if (!HOST_KEY.test(projectConfig(cwd))) return { args };
  return {
    args,
    note: `a Flutter web session is served on localhost only, not on the host in ${CONFIG_FILE}; to use that host, pass ${OPTION}=<host> in toolArgs`,
  };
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
