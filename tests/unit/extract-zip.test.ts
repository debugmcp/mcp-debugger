import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const require = createRequire(path.resolve('packages/codelldb-common/package.json'));
const { createZipExtractor } = await import(pathToFileURL(path.resolve('scripts/lib/extract-zip.mjs')).href);
const extractZip = createZipExtractor(require('yauzl'));
const { ZipFile } = createRequire(import.meta.url)('yazl');
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

// Stored, empty entry. Writing the headers directly allows deliberately invalid
// paths that ZIP writers correctly refuse to produce.
function zipEntry(name: string, mode = 0o100755) {
  const filename = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(filename.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50);
  central.writeUInt16LE(0x0314, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(filename.length, 28);
  central.writeUInt32LE((mode * 65536) >>> 0, 38);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + filename.length, 12);
  end.writeUInt32LE(local.length + filename.length, 16);
  return Buffer.concat([local, filename, central, filename, end]);
}

async function fixture(name: string, mode?: number) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'safe-zip-'));
  roots.push(root);
  const archive = path.join(root, 'archive.zip');
  const dir = path.join(root, 'out');
  if (name === 'bin/tool') {
    const zip = new ZipFile();
    zip.addBuffer(Buffer.from('#!/bin/sh\nexit 0\n'), name, { mode: 0o100755 });
    zip.end();
    await pipeline(zip.outputStream, createWriteStream(archive));
  } else {
    await fs.writeFile(archive, zipEntry(name, mode));
  }
  return { root, archive, dir };
}

describe('shared ZIP extractor', () => {
  it('extracts a normal nested executable file', async () => {
    const { archive, dir } = await fixture('bin/tool');
    await extractZip(archive, { dir });
    expect(await fs.readFile(path.join(dir, 'bin/tool'), 'utf8')).toBe('#!/bin/sh\nexit 0\n');
  });

  it.skipIf(process.platform === 'win32')('preserves executable permissions', async () => {
    const { archive, dir } = await fixture('bin/tool');
    await extractZip(archive, { dir });
    expect((await fs.stat(path.join(dir, 'bin/tool'))).mode & 0o777).toBe(0o755 & ~process.umask());
  });

  it.each([
    ['symlink', 'link', 0o120777],
    ['absolute POSIX path', '/escaped', 0o100644],
    ['absolute Windows path', 'C:/escaped', 0o100644],
    ['parent traversal', '../escaped', 0o100644]
  ])('refuses %s without writing outside the target', async (_label, name, mode) => {
    const { root, archive, dir } = await fixture(name as string, mode as number);
    await expect(extractZip(archive, { dir })).rejects.toThrow();
    expect(await fs.readdir(root)).toEqual(['archive.zip', 'out']);
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('does not create directories through an existing outside symlink', async () => {
    const { root, archive, dir } = await fixture('link/nested/tool');
    const outside = path.join(root, 'outside');
    await fs.mkdir(outside);
    await fs.mkdir(dir);
    await fs.symlink(outside, path.join(dir, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    await expect(extractZip(archive, { dir })).rejects.toThrow(/escapes/);
    expect(await fs.readdir(outside)).toEqual([]);
  });
  it('extracts again over an earlier attempt, as a retry does', async () => {
    const { archive, dir } = await fixture('bin/tool');
    await fs.mkdir(path.join(dir, 'bin'), { recursive: true });
    await fs.writeFile(path.join(dir, 'bin/tool'), 'partial');
    await extractZip(archive, { dir });
    expect(await fs.readFile(path.join(dir, 'bin/tool'), 'utf8')).toBe('#!/bin/sh\nexit 0\n');
  });

  it.skipIf(process.platform === 'win32')('replaces an existing file symlink instead of writing through it', async () => {
    const { root, archive, dir } = await fixture('bin/tool');
    const outside = path.join(root, 'outside.txt');
    await fs.writeFile(outside, 'untouched');
    await fs.mkdir(path.join(dir, 'bin'), { recursive: true });
    await fs.symlink(outside, path.join(dir, 'bin/tool'));
    await extractZip(archive, { dir });
    expect(await fs.readFile(outside, 'utf8')).toBe('untouched');
    expect((await fs.lstat(path.join(dir, 'bin/tool'))).isSymbolicLink()).toBe(false);
  });
});
