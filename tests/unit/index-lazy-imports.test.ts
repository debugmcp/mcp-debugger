/**
 * Import-graph test for issue #400: stdio mode (and any mere import of the
 * entry point) must not evaluate the HTTP transport stack. Express and the
 * HTTP command module are only loaded when its subcommand actually runs.
 */
import { beforeAll, describe, it, expect, vi } from 'vitest';

const loaded = vi.hoisted(() => ({ express: false }));

// The factory only runs if something in the imported module graph actually
// imports express — that evaluation is exactly what this test forbids.
vi.mock('express', () => {
  loaded.express = true;
  return { default: vi.fn() };
});

describe('index.ts import graph (issue #400)', () => {
  // Coverage instruments the whole server graph on first import.
  beforeAll(async () => {
    // Importing the entry under vitest does not auto-run main(): argv[1] is
    // the worker, not dist/index.js, so its main-module check is false.
    await import('../../src/index.js');
  }, 60_000);

  it('does not evaluate express when the entry point is imported', () => {
    expect(loaded.express).toBe(false);
  });
});
