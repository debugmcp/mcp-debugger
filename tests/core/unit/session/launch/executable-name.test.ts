/**
 * A bare executable name never reaches an adapter as it is: an adapter would test it as a path,
 * which asks about the working directory.
 */
import { describe, expect, it, vi } from 'vitest';
import { executableForAdapter } from '../../../../../src/session/launch/executable-name.js';

describe('executableForAdapter', () => {
  it('hands on a path as it is', () => {
    const lookup = vi.fn();
    for (const given of ['/usr/bin/node', 'C:\\tools\\node.exe', './node', 'bin/node']) {
      expect(executableForAdapter(given, 'node', lookup)).toBe(given);
    }
    expect(lookup).not.toHaveBeenCalled();
  });

  // The adapter's own discovery knows more than a PATH lookup: launchers, store aliases, its
  // variable, install locations.
  it('hands on nothing for the policy\'s own default name, without looking it up', () => {
    const lookup = vi.fn();
    expect(executableForAdapter('node', 'node', lookup)).toBeUndefined();
    expect(lookup).not.toHaveBeenCalled();
  });

  it('turns a bare name the caller gave into the program PATH has', () => {
    expect(executableForAdapter('python3.11', 'python', (name) => `/opt/tools/${name}`)).toBe('/opt/tools/python3.11');
  });

  it('hands on nothing for a bare name PATH does not have, so the adapter looks for itself', () => {
    expect(executableForAdapter('python3.11', 'python', () => undefined)).toBeUndefined();
  });

  it('hands on nothing when the session names nothing', () => {
    expect(executableForAdapter(undefined, 'node', () => '/never')).toBeUndefined();
  });
});
