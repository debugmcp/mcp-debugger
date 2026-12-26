/** Where the engine runs, as the CodeLLDB nesting guard needs it (issue #1487). */
import { describe, expect, it } from 'vitest';
import { describeEngineHost, parseLinuxStackLimit } from '../../../src/utils/engine-host.js';

const LIMITS = `Limit                     Soft Limit           Hard Limit           Units
Max cpu time              unlimited            unlimited            seconds
Max stack size            8388608              unlimited            bytes
Max core file size        0                    unlimited            bytes
`;

describe('engine host', () => {
  it('reads the soft stack limit from /proc/self/limits', () => {
    expect(parseLinuxStackLimit(LIMITS)).toBe(8388608);
    expect(parseLinuxStackLimit(LIMITS.replace('8388608 ', 'unlimited'))).toBeNull();
    expect(parseLinuxStackLimit('no such line')).toBeNull();
  });

  it('describes this process: platform and architecture, and the stack limit where the platform takes it from the process', () => {
    const host = describeEngineHost();
    expect(host.platform).toBe(process.platform);
    expect(host.arch).toBe(process.arch);
    if (process.platform === 'win32') expect(host.stackLimitBytes).toBeUndefined();
    else expect(host).toHaveProperty('stackLimitBytes');
  });
});
