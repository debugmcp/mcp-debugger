/**
 * What a program start is handed for a tool named by a bare `name`.
 *
 * Off Windows that is the name itself. On Windows `resolveCommand` (packages/shared/src/utils/
 * tool-lookup.ts) turns it into a full path first, because Node would otherwise look in the
 * working directory before PATH: the file PATH has (`C:\...\cargo.exe`), or a path that cannot
 * exist when PATH does not have it. A test that stands in for the start therefore sees a path
 * that ends in the name, whatever machine it runs on.
 */
import { expect } from 'vitest';

export function commandNamed(name: string): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return expect.stringMatching(new RegExp(`(?:^|[\\\\/])${escaped}(?:\\.(?:exe|com))?$`, 'i')) as unknown as string;
}
