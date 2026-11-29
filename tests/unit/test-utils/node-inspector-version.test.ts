import { describe, expect, it } from 'vitest';
import { hasInspectorSocketCrashFix } from '../../test-utils/helpers/node-inspector-version.js';

describe('hasInspectorSocketCrashFix (nodejs/node#64209, issue #1119)', () => {
  it.each([
    ['v20.20.0', false],
    ['v22.23.5', false],
    ['22.99.99', false],
    ['v23.11.0', false],
    ['v24.14.1', false],
    ['24.18.99', false],
    ['v24.19.0', true],
    ['24.19.1', true],
    ['24.20.0', true],
    ['v25.9.0', false],
    ['25.99.99', false],
    ['v26.4.99', false],
    ['26.5.0', true],
    ['v26.5.1', true],
    ['26.6.0', true],
    ['v27.0.0', true],
    ['28.0.0', true],
    ['30.0.0', true],
    ['', false],
    ['not a version', false],
    ['24.19', false],
    ['26.5.0-rc.1', false]
  ])('%s has the fix: %s', (version, expected) => {
    expect(hasInspectorSocketCrashFix(version)).toBe(expected);
  });
});
