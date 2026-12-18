/**
 * Where session logs go for a server started with `--log-file`: `sessions` next to that file.
 *
 * The user named the file, not that directory, and the file may sit where every account can
 * write (`--log-file /tmp/server.log`). Files in a session's directory are loaded into the
 * debugged program (the Ruby output helper), so `sessions` is used only when it is this
 * account's own directory, and that is decided again each time it is used: otherwise the
 * session logs go to the private state directory, with one warning that says why.
 */
import fs from 'node:fs';
import path from 'node:path';
import { ensureOwnDirectoryChain, privateStateDir } from '@debugmcp/shared';

export function sessionLogBaseBeside(logFile: string, warn?: (message: string) => void): () => string {
  const logDir = path.resolve(path.dirname(logFile));
  let warned = false;
  return () => {
    try {
      fs.mkdirSync(logDir, { recursive: true });
    } catch {
      // The chain below reports what is wrong with it.
    }
    const chain = ensureOwnDirectoryChain(logDir, ['sessions']);
    if ('dir' in chain) {
      return chain.dir;
    }
    if (!warned) {
      warned = true;
      warn?.(`${chain.refused}; session logs go to the private state directory instead`);
    }
    return path.join(privateStateDir(), 'sessions');
  };
}
