import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('loads the validation CLI and prints help without starting a clone', () => {
  const script = fileURLToPath(new URL('../../../scripts/validate-push.js', import.meta.url));
  const help = execFileSync(process.execPath, [script, '--help'], {
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true
  });
  expect(help).toContain('node scripts/validate-push.js [options]');
  expect(help).toContain('--smoke');
});
