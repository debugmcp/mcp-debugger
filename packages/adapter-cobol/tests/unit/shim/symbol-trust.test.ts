/**
 * A symbol file is JSON on disk: from the build cache, or from a directory the user named.
 * `storage.symbol` and `offset` go into the expression the engine evaluates for a record's
 * address, so they are used only in the shape the builder itself writes: a C identifier
 * and a non-negative whole number.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DebugProtocol } from '@vscode/debugprotocol';
import { MANIFEST_SUFFIX } from '../../../src/build/gnucobol-builder.js';
import { ManifestRegistry } from '../../../src/shim/manifest-registry.js';
import { MemoryReader, addressExpression } from '../../../src/shim/memory-reader.js';
import { SessionState } from '../../../src/shim/session-state.js';
import { NOOP_LOGGER, type ShimLogger } from '../../../src/shim/logger.js';
import type { CobolDataItem } from '../../../src/manifest/schema.js';
import { helloManifest } from './fixtures.js';

const NOT_IDENTIFIERS = ['b_8); system("x"); (b_8', 'b_8 + 1', '&b_8', 'b 8', '8b', 'b_8\n', 'b-8', '$rax', ''];

const item = (symbol: unknown, offset: unknown = 0, kind = 'static'): CobolDataItem =>
  ({ ...helloManifest('/work/x').programs[0].items[0], storage: { kind, symbol }, offset }) as unknown as CobolDataItem;

describe('addressExpression', () => {
  it('builds the expression for the shapes the builder writes', () => {
    expect(addressExpression(item('b_8'))).toBe('/nat (unsigned long long)(b_8)');
    expect(addressExpression(item('cob_local_ptr', 16, 'local'))).toBe('/nat (unsigned long long)(cob_local_ptr + 16)');
    expect(addressExpression(item('b_2', 24, 'register'))).toBe('/nat (unsigned long long)(&b_2) + 24');
  });

  it.each(NOT_IDENTIFIERS)('builds nothing from a symbol that is not a C identifier: %j', (symbol) => {
    expect(addressExpression(item(symbol))).toBeUndefined();
  });

  it.each([7, null, undefined, {}])('builds nothing from a symbol that is not text: %j', (symbol) => {
    expect(addressExpression(item(symbol))).toBeUndefined();
  });

  it('builds nothing, and does not throw, when the item has no storage at all', () => {
    expect(addressExpression({ storage: null, offset: 0 } as unknown as CobolDataItem)).toBeUndefined();
    expect(addressExpression({ offset: 0 } as unknown as CobolDataItem)).toBeUndefined();
  });

  it('builds nothing from a symbol longer than any identifier the compiler writes', () => {
    expect(addressExpression(item(`b_${'8'.repeat(300)}`))).toBeUndefined();
    expect(addressExpression(item(`b_${'8'.repeat(100)}`))).toBeDefined();
  });

  it.each(['16', -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 2, null])('builds nothing from an offset that is not a whole number from 0 up: %j', (offset) => {
    expect(addressExpression(item('b_8', offset))).toBeUndefined();
  });
});

describe('reading a record whose symbol is not an identifier', () => {
  it('asks the engine nothing and says the symbol file is the cause', async () => {
    const state = new SessionState({ manifestDirs: [], engineScopes: false, refCheck: 'strict' }, NOOP_LOGGER);
    state.registry.addManifest(helloManifest('/work/first'));
    const entry = state.registry.programs[0];
    const root = entry.program.items[0];
    root.storage.symbol = 'b_8); system("x"); (b_8';
    const request = vi.fn(async (command: string): Promise<DebugProtocol.Response> => ({ seq: 0, request_seq: 0, type: 'response', command, success: true, body: { result: '4096' } }));

    const result = await new MemoryReader({ request }, state, NOOP_LOGGER).rootAddress(1, entry, root);

    expect(result).toEqual({ ok: false, error: expect.stringMatching(/symbol file/) });
    expect(request).not.toHaveBeenCalled();
  });
});

describe('loading symbol files', () => {
  let dir: string;
  let warnings: string[];
  let logger: ShimLogger;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cobol-symbol-trust-'));
    warnings = [];
    logger = { ...NOOP_LOGGER, warn: (message: string) => { warnings.push(message); } };
  });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const write = (name: string, edit: (items: CobolDataItem[]) => void = () => {}): string => {
    const manifest = helloManifest(path.join(dir, `${name}.cob`));
    manifest.programs[0].programId = name.toUpperCase();
    manifest.programs[0].cFunction = `${name.toUpperCase()}_`;
    manifest.programs[0].cEntry = name.toUpperCase();
    edit(manifest.programs[0].items);
    const file = path.join(dir, `${name}${MANIFEST_SUFFIX}`);
    fs.writeFileSync(file, JSON.stringify(manifest));
    return file;
  };
  const loaded = (): string[] => {
    const registry = new ManifestRegistry(logger);
    registry.loadDirs([dir]);
    return registry.programs.map((entry) => entry.program.programId);
  };

  it('loads a file the builder wrote', () => {
    write('good');
    expect(loaded()).toEqual(['GOOD']);
    expect(warnings).toEqual([]);
  });

  it.each(NOT_IDENTIFIERS.filter((symbol) => symbol !== ''))('skips a file with a symbol that is not a C identifier (%j), names it, and keeps the others', (symbol) => {
    write('good');
    const bad = write('bad', (items) => { items[items.length - 1].storage.symbol = symbol; });
    expect(loaded()).toEqual(['GOOD']);
    expect(warnings.join('\n')).toContain(bad);
  });

  it.each(['16', -1, 1.5, null])('skips a file with an offset that is not a whole number from 0 up: %j', (offset) => {
    const bad = write('bad', (items) => { (items[0] as { offset: unknown }).offset = offset; });
    expect(loaded()).toEqual([]);
    expect(warnings.join('\n')).toContain(bad);
  });

  it.each([
    ['no storage', (items: CobolDataItem[]) => { delete (items[0] as { storage?: unknown }).storage; }],
    ['a symbol that is not text', (items: CobolDataItem[]) => { (items[0].storage as { symbol: unknown }).symbol = 7; }],
    ['items that are not a list', (items: CobolDataItem[]) => { items.length = 0; Object.assign(items, { length: 0 }); (items as unknown as { toJSON: () => unknown }).toJSON = () => 'x'; }],
  ])('skips a file with %s', (_name, edit) => {
    write('bad', edit);
    expect(loaded()).toEqual([]);
    expect(warnings).toHaveLength(1);
  });

  it('accepts an empty symbol, which the builder writes for an item without storage', () => {
    write('good', (items) => { items[0].storage.symbol = ''; });
    expect(loaded()).toEqual(['GOOD']);
  });
});
