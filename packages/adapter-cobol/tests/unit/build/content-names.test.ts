/**
 * A PROGRAM-ID is read from the source text, and its quoted form accepts any character. Before
 * such a name becomes a directory or a file name it has to be one plain, portable name.
 * (The cases were written by a GPT worker from the manager's list.)
 */
import { describe, expect, it } from 'vitest';
import { isSafeContentName } from '../../../src/build/gnucobol-builder.js';

describe('content names', () => {
  it.each(['a/b', 'a\\b', '../../x', '.', '..', '...', '.hidden', '-c', '--version', 'C:foo', 'mod:stream', 'HELLO.', 'HELLO ', 'NUL', 'nul.txt', 'COM1', 'a*b', 'a\0b', 'a'.repeat(65), 'CONIN$', 'conout$', 'CONOUT$.dll', 'CLOCK$', 'LPT9.x', 'COM0', 'LPT0'])('refuses %j', name => {
    expect(isSafeContentName(name)).toBe(false);
  });
  it.each([null, undefined, 7, {}, ['HELLO']])('refuses what is not text: %j', name => {
    expect(isSafeContentName(name as unknown as string)).toBe(false);
  });
  it.each(['a'.repeat(64), 'HELLO', 'my-prog', 'SUB_1', 'A$B@C', 'CONSOLE', 'COM10', 'NULL'])('accepts %j', name => {
    expect(isSafeContentName(name)).toBe(true);
  });
});
