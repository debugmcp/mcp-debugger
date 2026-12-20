import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import * as sources from '../../../scripts/image-sources.mjs';

describe('Pebble Go build information', () => {
  const pseudo = 'v1.33.3-0.20261021134118-f036f1234567';
  const revision = 'f036f1234567' + 'a'.repeat(28);
  const dep = { module: 'github.com/gorilla/websocket', version: 'v1.5.3' };

  function fixture(version: string, setting = '', toolchain = 'go1.27.3') {
    const header = Buffer.alloc(32);
    header.write('\xff Go buildinf:', 'latin1');
    header[14] = 8;
    header[15] = 2;
    const lines = [
      'path\tgithub.com/canonical/pebble/cmd/pebble',
      'mod\tgithub.com/canonical/pebble\t' + version + '\t',
      'dep\tgithub.com/canonical/x-go\tv0.0.0-20230522092633-7947a758abcd\th1:abc',
      'dep\tgithub.com/gorilla/websocket\tv1.5.3',
      'build\t-ldflags="-X main.version=v1.33.2"',
      'build\tGOARCH=amd64',
      setting
    ].filter(Boolean);
    const info = Buffer.concat([Buffer.alloc(16), Buffer.from(lines.join('\n') + '\n'), Buffer.alloc(16)]);
    return Buffer.concat([Buffer.alloc(64), header, Buffer.from([toolchain.length]), Buffer.from(toolchain),
      Buffer.from([(info.length & 127) | 128, info.length >> 7]), info, Buffer.from('junk')]);
  }

  it('uses the pseudo-version commit despite the linker version', () => {
    expect(sources.parsePebble(fixture(pseudo))).toMatchObject({
      moduleVersion: pseudo, commit: 'f036f1234567', identity: 'pseudo-version',
      toolchain: 'go1.27.3', settings: { GOARCH: 'amd64' },
      dependencies: [{ module: 'github.com/canonical/x-go', version: 'v0.0.0-20230522092633-7947a758abcd' }, dep]
    });
  });

  it('prefers the full revision', () => {
    expect(sources.parsePebble(fixture(pseudo, 'build\tvcs.revision=' + revision)))
      .toMatchObject({ commit: revision, identity: 'vcs.revision' });
  });

  it('skips unrelated magic bytes and accepts a revision without a release version', () => {
    const bytes = fixture('(devel)', 'build\tvcs.revision=' + revision);
    bytes.write('\xff Go buildinf:', 3, 'latin1');
    expect(sources.parsePebble(bytes)).toMatchObject({ commit: revision, identity: 'vcs.revision' });
  });

  it('fails if the revision contradicts the pseudo-version', () => {
    expect(() => sources.parsePebble(fixture(pseudo, 'build\tvcs.revision=' + 'b'.repeat(40))))
      .toThrow(/vcs.revision/);
  });

  it.each(['v1.33.2', 'v1.33.2-rc.1'])('falls back to tag %s', version => {
    expect(sources.parsePebble(fixture(version))).toMatchObject({ moduleVersion: version, commit: null, identity: 'tag' });
  });

  it('rejects absent, truncated, dirty and newer builds', () => {
    for (const bytes of [Buffer.from('v1.33.2'), fixture(pseudo).subarray(0, 130),
      fixture(pseudo, 'build\tvcs.modified=true'), fixture(pseudo, '', 'go1.28.0')]) {
      expect(() => sources.parsePebble(bytes)).toThrow(/^Pebble:/);
    }
  });

  it('requires an exact vendor header for every linked module', () => {
    const header = '# github.com/gorilla/websocket v1.5.3';
    sources.checkVendor([dep], header + '\n## explicit; go 1.23\ngithub.com/gorilla/websocket\n');
    for (const bad of ['', header + '0', header + ' => ../local']) {
      expect(() => sources.checkVendor([dep], bad)).toThrow(/github.com\/gorilla\/websocket/);
    }
  });
});

describe('Pebble upstream source', () => {
  const commit = 'f036f355de3580c85ce04b30d4cf284e928b8afb';
  const sha = 'f5da9476802a1b58b6566d3e7f4cd37debc29fec';
  const pseudo = 'v1.33.3-0.20261021134118-f036f355de35';
  const noBase = 'v1.0.0-20261021134118-f036f355de35';
  const archive = 'https://codeload.github.com/canonical/pebble/tar.gz/';
  const lookup = 'https://api.github.com/repos/canonical/pebble/commits/v1.33.2';

  it.each([
    [pseudo, 'v1.33.2'],
    ['v1.2.0-pre.1.0.20261021134118-f036f355de35', 'v1.2.0-pre.1'],
    [noBase, null],
    ['v1.33.2', null],
    ['v1.2.0-0.20261021134118-f036f355de35', null]
  ])('derives the base of %s only from a pseudo-version', (version, expected) => {
    expect(sources.baseTag(version!)).toBe(expected);
  });

  it('uses an available build before considering a tag', async () => {
    const urls: string[] = [];
    const result = await sources.pebbleSource({ commit, moduleVersion: pseudo }, async url => {
      urls.push(url);
      return Readable.from(['exact']);
    });
    expect(urls).toEqual([archive + commit]);
    expect(result.fallback).toBeUndefined();
  });

  it('resolves the base and downloads by SHA, disclosing the unverified difference', async () => {
    const urls: string[] = [];
    const result = await sources.pebbleSource({ commit, moduleVersion: pseudo }, async url => {
      urls.push(url);
      if (url === archive + commit) return null;
      return Readable.from([url === lookup ? JSON.stringify({ sha }) : 'source']);
    });
    expect(urls).toEqual([archive + commit, lookup, archive + sha]);
    expect(result.fallback).toMatchObject({ tag: 'v1.33.2', tagCommit: sha, buildCommit: commit });
    expect(result.fallback?.note).toMatch(/cmd\/VERSION.*not confirmed by a rebuild/);
  });

  it.each([noBase, 'v1.33.2', pseudo])('fails when no upstream source exists for %s', async moduleVersion => {
    const urls: string[] = [];
    await expect(sources.pebbleSource({ commit, moduleVersion }, async url => {
      urls.push(url);
      return null;
    })).rejects.toThrow(/Pebble: missing source/);
    expect(urls).toHaveLength(moduleVersion === pseudo ? 2 : 1);
  });

  it('fails if the resolved tag archive is missing', async () => {
    await expect(sources.pebbleSource({ commit, moduleVersion: pseudo }, async url =>
      url === lookup ? Readable.from([JSON.stringify({ sha })]) : null)).rejects.toThrow(/Pebble: missing source/);
  });

  it('does not treat transport errors as unpublished commits', async () => {
    await expect(sources.pebbleSource({ commit, moduleVersion: pseudo }, async () => {
      throw Error('timeout');
    })).rejects.toThrow('timeout');
  });
});

describe('image sources', () => {
  it('checks the compressed diff against its own descriptor row after a redirect', async () => {
    const bytes = gzipSync('kernel'.repeat(10000));
    const hash = createHash('sha256').update(bytes).digest('hex');
    const name = 'linux_7.0.0-48.48.diff.gz';
    const original = 'linux_7.0.0.orig.tar.gz';
    const descriptor = [
      'Source: linux', 'Version: 7.0.0-48.48',
      'Checksums-Sha256:',
      ' ' + 'a'.repeat(64) + ' 254937830 ' + original,
      ' ' + hash + ' ' + bytes.length + ' ' + name,
      'Files:',
      ' ' + 'b'.repeat(32) + ' ' + bytes.length + ' ' + name,
      ' ' + 'c'.repeat(32) + ' 254937830 ' + original
    ].join('\n');
    const [, diff] = sources.parseDsc(descriptor, 'linux=7.0.0-48.48');
    expect(diff).toEqual({ name, size: bytes.length, sha256: hash });
    const dir = await mkdtemp(join(tmpdir(), 'image-sources-'));
    const server = createServer((req, res) => {
      if (req.url === '/') res.writeHead(302, { Location: '/archive' }).end();
      else res.writeHead(200, { 'Content-Encoding': 'gzip', 'Content-Length': bytes.length }).end(bytes);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address() as { port: number };
      const url = 'http://127.0.0.1:' + address.port + '/';
      const body = await sources.request(url);
      const path = join(dir, diff.name);
      await sources.savePayload(body!, path, diff);
      expect(await readFile(path)).toEqual(bytes);
    } finally {
      server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
  const installed = 'Status: install ok installed\n';
  it('reads source overrides, epochs and binary defaults and skips removed packages', () => {
    expect(sources.parseStatus(
      installed + 'Package: x\nSource: foo (1:2-3)\nVersion: 2\n\n' +
      installed + 'Package: y\nSource: bar\nVersion: 3\n\n' +
      'Package: z\nStatus: hold ok installed\nVersion: 4\n\n' +
      'Package: old\nStatus: deinstall ok config-files\nVersion: 5'
    )).toEqual(['foo=1:2-3', 'bar=3', 'z=4']);
  });

  it('preserves distinct versions across architectures', () => {
    expect(sources.union([['a=1'], ['a=1', 'a=2']])).toEqual(['a=1', 'a=2']);
  });

  it('names a missing exact version even when another version exists', () => {
    expect(() => sources.requireComplete(['a=1', 'a=2'], ['a=2'])).toThrow(/a=1/);
  });

  const hash = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
  const dsc = 'Source: foo\nVersion: 1\nChecksums-Sha256:\n ' + hash + ' 3 foo.tar\n';
  it('streams chunks and removes corrupt or incomplete downloads', async () => {
    const [file] = sources.parseDsc(dsc, 'foo=1');
    const dir = await mkdtemp(join(tmpdir(), 'image-sources-'));
    const path = join(dir, file.name);
    try {
      const chunks = [Buffer.from('a'), Buffer.from('bc')];
      expect(await sources.savePayload(chunks, path, file)).toEqual({ size: 3, sha256: hash });
      expect(await readFile(path, 'utf8')).toBe('abc');
      for (const data of ['abd', 'ab']) {
        await expect(sources.savePayload([Buffer.from(data)], path, file)).rejects.toThrow(/foo.tar/);
        await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
      }
      await expect(sources.savePayload(chunks, path, { ...file, size: 4 })).rejects.toThrow(/foo.tar/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects substitutions, traversal and absent checksums', () => {
    for (const invalid of [dsc.replace('Version: 1', 'Version: 2'), dsc.replace('foo.tar', '../x'), '']) {
      expect(() => sources.parseDsc(invalid, 'foo=1')).toThrow(/foo=1/);
    }
  });
});
