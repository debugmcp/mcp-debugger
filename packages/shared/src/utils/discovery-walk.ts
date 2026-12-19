/**
 * How far an upward search for a project may look.
 *
 * Several adapters find a project by walking up from the program until a marker turns up
 * (`pubspec.yaml`, `Cargo.toml`, `pytest.ini`, `package.json`), and then use what is beside
 * it: an SDK pin, a build directory, a configuration. A marker counts only where other
 * accounts cannot have put it.
 *
 * Which directories are those? One that another account can write WITHOUT the sticky bit gives
 * that account the program itself: it can rename the user's directory away and put its own in
 * its place, so a marker adds nothing to what it can already do. The one kind of directory in
 * which another account can add a name but cannot touch the user's is a STICKY directory that
 * its group or everyone can write: `/tmp`, `/var/tmp`, `/dev/shm`, a sticky group drop. That is
 * a shared drop. Discovery reads nothing from one and does not walk above one; a lone file in
 * `/tmp` has no project.
 *
 * The rule compares no owners on purpose. The container image runs as uid 0 over a project a
 * host account owns, and a Windows folder mounted into a container reports every directory as
 * open to all; neither is sticky, so both keep working.
 *
 * On Windows `fs` reports no mode, so nothing is checked there. The tools that are started
 * walk up by their own rules (pytest, cargo, node's module lookup) as they do from a shell;
 * this bounds only what the server itself adds.
 */
import fs from 'node:fs';
import path from 'node:path';

export interface DiscoveryOptions {
  platform?: NodeJS.Platform;
  /** The mode of the directory a path leads to (links followed); throws when it cannot be read. */
  stat?: (dir: string) => { mode: number };
  /** The most directories to give; all the way to the root by default. */
  limit?: number;
}

const STICKY = 0o1000;
const GROUP_OR_OTHER_WRITE = 0o022;

/** Whether other accounts can add names to `dir` without being able to change what is in it. */
export function isSharedDrop(dir: string, options: DiscoveryOptions = {}): boolean {
  if ((options.platform ?? process.platform) === 'win32') return false;
  let mode: number;
  try {
    mode = (options.stat ?? fs.statSync)(dir).mode;
  } catch {
    return false;
  }
  return (mode & STICKY) !== 0 && (mode & GROUP_OR_OTHER_WRITE) !== 0;
}

/**
 * The directories an upward search may look in: `start`, then each parent, ending below the
 * first shared drop, at the root, or after `limit` directories.
 */
export function* discoveryDirectories(start: string, options: DiscoveryOptions = {}): Generator<string, void, undefined> {
  const paths = options.platform === undefined ? path : options.platform === 'win32' ? path.win32 : path.posix;
  const limit = options.limit ?? Number.POSITIVE_INFINITY;
  let dir = start;
  for (let given = 0; given < limit; given++) {
    if (isSharedDrop(dir, options)) return;
    yield dir;
    const parent = paths.dirname(dir);
    if (parent === dir) return;
    dir = parent;
  }
}
