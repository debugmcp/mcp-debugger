/**
 * tsx and ts-node are run. The copy in node_modules next to the program is used only when that
 * node_modules is this account's own: a program may sit in a directory everyone can write to,
 * where another account could have put a node_modules first.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeFileSystem } from '@debugmcp/shared';
import { detectBinary } from '../../src/utils/typescript-detector.js';

let dir: string;
const local = (): string => path.join(dir, 'node_modules', '.bin', process.platform === 'win32' ? 'tsx.cmd' : 'tsx');
const fileSystem = new NodeFileSystem();

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-tsx-owner-')));
  fs.mkdirSync(path.dirname(local()), { recursive: true, mode: 0o755 });
  fs.writeFileSync(local(), '');
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('detectBinary and whose node_modules it is', () => {
  it('uses the local runner when node_modules is this account\'s own', () => {
    expect(detectBinary('tsx', dir, fileSystem, () => true)).toBe(local());
  });

  it('does not use the local runner when node_modules is not this account\'s own', () => {
    const asked: string[] = [];
    const found = detectBinary('tsx', dir, fileSystem, (d) => { asked.push(d); return false; });
    expect(found).not.toBe(local());
    expect(asked).toEqual([path.join(dir, 'node_modules')]);
  });

  it('asks about node_modules and its .bin', () => {
    const asked: string[] = [];
    detectBinary('tsx', dir, fileSystem, (d) => { asked.push(d); return true; });
    expect(asked).toEqual([path.join(dir, 'node_modules'), path.join(dir, 'node_modules', '.bin')]);
  });

  it.skipIf(process.platform === 'win32')('by default refuses a node_modules everyone can write into', () => {
    fs.chmodSync(path.join(dir, 'node_modules'), 0o777);
    expect(detectBinary('tsx', dir)).not.toBe(local());
    fs.chmodSync(path.join(dir, 'node_modules'), 0o755);
    expect(detectBinary('tsx', dir)).toBe(local());
  });
});
