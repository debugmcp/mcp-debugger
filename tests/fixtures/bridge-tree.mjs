import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const [, script, directory, role] = process.argv;
if (role === 'child') {
  // Model a tool whose subprocess escapes Node's Windows job object.
  spawn(process.execPath, [script, directory, 'grandchild'], {
    detached: true, stdio: 'ignore', windowsHide: true,
  }).unref();
}

// Publish readiness atomically by filename. Each process stays alive independently
// of its parent and stdin until the bridge ends it or the test releases it.
writeFileSync(path.join(directory, role + '-' + process.pid), '');
setInterval(() => {
  if (!existsSync(directory)) process.exit(0);
}, 100);
setTimeout(() => process.exit(1), 180_000).unref();
