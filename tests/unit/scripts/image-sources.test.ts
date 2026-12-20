import { describe, expect, it } from 'vitest';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { writeFileSync } from 'node:fs';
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

  it.each(['ok', 'bad payload', 'wrong version', 'missing vendor', 'missing package'])(
    'runs the collector through injected Docker and HTTP: %s', async scenario => {
      const root = await mkdtemp(join(tmpdir(), 'source-main-'));
      const out = join(root, 'out');
      const sha = 'f5da9476802a1b58b6566d3e7f4cd37debc29fec';
      const builds = ['f036f355de3580c85ce04b30d4cf284e928b8afb', 'aa4f38dbfabd329a0b7367bd9768c035be790786'];
      const manifests = ['amd64', 'arm64'].map((architecture, i) => ({
        digest: 'sha256:' + String(i).repeat(64), platform: { os: 'linux', architecture }
      }));
      const docker = (...args: string[]) => {
        if (args[0] === 'buildx') return JSON.stringify({ manifests });
        if (args[0] === 'create') {
          if (args.includes('--user')) {
            expect(args).toContain('--memory');
            expect(args).toContain('--pids-limit');
            return 'go';
          }
          return args[2] === 'linux/amd64' ? '0' : '1';
        }
        if (args[0] === 'inspect') return '0';
        if (args[0] === 'cp') {
          const from = args.at(-2)!;
          const dest = args.at(-1)!;
          const id = Number(from[0]);
          if (from.endsWith('/status')) writeFileSync(dest, 'Package: foo\nVersion: 1\nStatus: install ok installed\n' +
            (id ? 'Built-Using: extra (= 2)\n' : ''));
          if (from.endsWith('/bin/pebble')) writeFileSync(dest, fixture(
            pseudo.replace('f036f1234567', builds[id].slice(0, 12)), 'build\tvcs.revision=' + builds[id]));
          if (from.endsWith('modules.txt')) writeFileSync(dest, scenario === 'missing vendor' ? '' :
            '# github.com/canonical/x-go v0.0.0-20230522092633-7947a758abcd\ngithub.com/canonical/x-go/pkg\n' +
            '# github.com/gorilla/websocket v1.5.3\ngithub.com/gorilla/websocket\n');
          if (from.endsWith('output.tar.gz')) writeFileSync(dest, 'vendored');
        }
        return '';
      };
      const body = (s: string) => Readable.from([Buffer.from(s)]);
      const get = async (url: string) => {
        const { hostname, pathname, searchParams } = new URL(url);
        if (hostname === 'codeload.github.com') {
          return pathname === '/canonical/pebble/tar.gz/' + sha ? body('source') : null;
        }
        if (hostname === 'archive.ubuntu.com') return null;
        const op = searchParams.get('ws.op');
        if (hostname === 'api.launchpad.net' && pathname === '/1.0/ubuntu/+archive/primary' && op === 'getPublishedSources') {
          const name = searchParams.get('source_name')!;
          const version = name === 'foo' ? '1' : '2';
          return body(JSON.stringify({ entries: scenario === 'missing package' && name === 'extra' ? [] : [{
            source_package_name: name, source_package_version: scenario === 'wrong version' ? '9' : version,
            self_link: 'https://api.launchpad.net/' + name
          }] }));
        }
        for (const [name, version] of Object.entries({ foo: '1', extra: '2' })) {
          const dsc = '/' + name + '_' + version + '.dsc';
          const tar = '/' + name + '.tar';
          if (hostname === 'api.launchpad.net' && pathname === '/' + name && op === 'sourceFileUrls') {
            return body(JSON.stringify(['https://launchpad.net' + dsc, 'https://launchpad.net' + tar]));
          }
          if (hostname !== 'launchpad.net') continue;
          if (pathname === dsc) return body('Source: ' + name + '\nVersion: ' + version +
            '\nChecksums-Sha256:\n ' + createHash('sha256').update('abc').digest('hex') +
            ' 3 ' + name + '.tar\nFiles:\n ' + 'a'.repeat(32) + ' 3 ' + name + '.tar\n');
          if (pathname === tar) return body(scenario === 'bad payload' ? 'abd' : 'abc');
        }
        throw Error('Unexpected source URL: ' + url);
      };
      try {
        const run = sources.main('repo@sha256:' + 'f'.repeat(64), out, { docker, get });
        if (scenario !== 'ok') {
          const message = await run.then(() => '', err => String(err));
          if (scenario === 'missing vendor') expect(message).toMatch(/vendor\/modules.txt/);
          else {
            expect(message).toContain('extra=2');
            if (scenario !== 'missing package') expect(message).toContain('foo=1');
            if (scenario === 'bad payload') expect(message).toContain('Checksum mismatch');
          }
          await expect(readFile(join(out, 'manifest.json'))).rejects.toThrow();
          return;
        }
        await run;
        const manifest = JSON.parse(await readFile(join(out, 'manifest.json'), 'utf8'));
        expect(manifest.packages.map((p: {package: string}) => p.package)).toEqual(['extra', 'foo', 'pebble']);
        const pkg = manifest.packages[2];
        expect(pkg).toMatchObject({ commit: sha, identity: 'published-commit', directory: 'pebble_' + sha });
        expect(pkg.files[0].name).toBe('pebble_' + sha + '.tar.gz');
        expect(pkg.builds.map((b: {buildCommit: string}) => b.buildCommit)).toEqual(builds);
        for (const [index, buildCommit] of builds.entries()) {
          expect(manifest.platforms[index].pebble).toMatchObject({ buildCommit, commit: sha, identity: 'published-commit' });
        }
        const readme = await readFile(join(out, 'README.md'), 'utf8');
        for (const build of builds) expect(readme).toContain(build);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

  it('reads the ELF .go.buildinfo section even after an aligned decoy', () => {
    const elf = Buffer.alloc(2048);
    elf.write('\x7fELF\x02\x01', 'latin1');
    elf.writeBigUInt64LE(64n, 40);
    elf.writeUInt16LE(64, 58);
    elf.writeUInt16LE(3, 60);
    elf.writeUInt16LE(1, 62);
    elf.writeBigUInt64LE(256n, 128 + 24);
    elf.writeBigUInt64LE(15n, 128 + 32);
    elf.write('\0.go.buildinfo\0', 256);
    elf.writeUInt32LE(1, 192);
    const real = fixture(pseudo).subarray(64);
    elf.writeBigUInt64LE(1024n, 192 + 24);
    elf.writeBigUInt64LE(BigInt(real.length), 192 + 32);
    fixture('v1.0.0').copy(elf, 320);
    real.copy(elf, 1024);
    expect(sources.parsePebble(elf).moduleVersion).toBe(pseudo);
    for (const [offset, value] of [[4, 1], [5, 2]]) {
      const invalid = Buffer.from(elf);
      invalid[offset] = value;
      expect(() => sources.parsePebble(invalid)).toThrow(/ELF64/);
    }
    expect(() => sources.parsePebble(elf.subarray(0, 1024))).toThrow(/Pebble/);
  });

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

  it('rejects replaced dependencies', () => {
    expect(() => sources.parsePebble(fixture(pseudo, '=>\tlocal\tv1.2.3'))).toThrow(/replacement/);
  });

  it('requires an imported package under every linked module', () => {
    const header = '# github.com/gorilla/websocket v1.5.3\n## explicit\n';
    expect(() => sources.checkVendor([dep], header + '# other v1.0.0\nother\n')).toThrow(/websocket/);
    expect(() => sources.checkVendor([dep], header + dep.module + '-fork')).toThrow(/websocket/);
    const second = { module: 'other', version: 'v1.0.0' };
    expect(() => sources.checkVendor([dep, second], header + dep.module + '/sub\n')).toThrow(/other/);
  });

  it('requires an exact vendor header for every linked module', () => {
    const header = '# github.com/gorilla/websocket v1.5.3';
    sources.checkVendor([dep], header + '\n## explicit; go 1.23\ngithub.com/gorilla/websocket\n');
    for (const bad of ['', header + '0', header + ' => ../local']) {
      expect(() => sources.checkVendor([dep], bad + '\n' + dep.module)).toThrow(/github.com\/gorilla\/websocket/);
    }
  });
});

describe('Pebble upstream source', () => {
  const commit = 'f036f355de3580c85ce04b30d4cf284e928b8afb';
  const sha = 'f5da9476802a1b58b6566d3e7f4cd37debc29fec';
  const pseudo = 'v1.33.3-0.20261021134118-f036f355de35';
  const noBase = 'v1.0.0-20261021134118-f036f355de35';
  const archive = 'https://codeload.github.com/canonical/pebble/tar.gz/';
  it('uses an available build before considering a tag', async () => {
    const urls: string[] = [];
    const result = await sources.pebbleSource({ commit, moduleVersion: pseudo }, async url => {
      urls.push(url);
      return Readable.from(['exact']);
    });
    expect(urls).toEqual([archive + commit]);
    expect(result.fallback).toBeUndefined();
  });

  it('downloads the reviewed commit by SHA and discloses the unverified difference', async () => {
    const urls: string[] = [];
    const result = await sources.pebbleSource({ commit, moduleVersion: pseudo }, async url => {
      urls.push(url);
      if (url === archive + commit) return null;
      return Readable.from(['source']);
    });
    expect(urls).toEqual([archive + commit, archive + sha]);
    expect(result.fallback).toMatchObject({ tag: 'v1.33.2', tagCommit: sha, buildCommit: commit });
    expect(result.fallback?.note).toMatch(/cmd\/VERSION.*not confirmed by a rebuild/);
  });

  it.each([noBase, 'v1.33.2', pseudo])('rejects an unlisted missing build for %s', async moduleVersion => {
    await expect(sources.pebbleSource({ commit: 'c'.repeat(40), moduleVersion }, async () => null))
      .rejects.toThrow(/verify.*add/i);
  });

  it('fails if the reviewed archive is missing', async () => {
    await expect(sources.pebbleSource({ commit, moduleVersion: pseudo }, async () => null)).rejects.toThrow(/missing source/);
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
    expect(sources.union([['a=1'], ['a=2']])).toEqual(['a=1', 'a=2']);
  });

  it('names a missing exact version even when another version exists', () => {
    expect(() => sources.requireComplete(['a=1', 'a=2'], ['a=1'])).toThrow(/a=2/);
    expect(() => sources.requireComplete(['a=1', 'a=2'], ['a=2'])).toThrow(/a=1/);
  });

  const hash = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
  function descriptor(names: string[]) {
    return ['Source: foo', 'Version: 1', 'Checksums-Sha256:',
      ...names.map(n => ' ' + hash + ' 3 ' + n), 'Files:',
      ...names.map(n => ' ' + 'a'.repeat(32) + ' 3 ' + n), ''].join('\n');
  }
  const dsc = descriptor(['foo.tar']);

  it('requires matching unique nonempty Files and SHA256 lists', () => {
    for (const bad of [dsc.split('Files:')[0], dsc.replace('Checksums-Sha256:', 'Other:'),
      descriptor([]), descriptor(['foo.tar', 'foo.tar']), dsc.replace('foo.tar', 'bar.tar'),
      descriptor(['foo.tar', 'patch']).replace(' ' + hash + ' 3 patch\n', '')]) {
      expect(() => sources.parseDsc(bad, 'foo=1')).toThrow(/foo=1/);
    }
  });

  it('reads Debian fields only inside the clear-signed body', () => {
    const signed = '-----BEGIN PGP SIGNED MESSAGE-----\nVersion: GnuPG v1\nHash: SHA256\n\n' +
      dsc + '-----BEGIN PGP SIGNATURE-----\nabc\n-----END PGP SIGNATURE-----\n';
    expect(sources.parseDsc('\n' + signed, 'foo=1')).toEqual(sources.parseDsc(dsc, 'foo=1'));
    expect(() => sources.parseDsc('junk\n' + signed, 'foo=1')).toThrow();
    expect(sources.parseDsc(signed, 'foo=1')).toEqual(sources.parseDsc(dsc, 'foo=1'));
    expect(() => sources.parseDsc(signed.split('-----END')[0], 'foo=1')).toThrow(/foo=1/);
  });

  it('includes all payload states across whitespace-only separators', () => {
    const states = ['installed', 'unpacked', 'half-installed', 'half-configured', 'triggers-awaited',
      'triggers-pending', 'config-files', 'not-installed'];
    const text = states.map((state, i) => 'Package: p' + i + '\r\nStatus: install ' +
      (i === 2 ? 'reinstreq' : 'ok') + ' ' + state + '\r\nVersion: 1').join('\r\n \t\r\n');
    expect(sources.parseStatus(text)).toEqual(states.slice(0, 6).map((_, i) => 'p' + i + '=1'));
  });

  it('discards the whole failed location before accepting another descriptor', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'image-sources-'));
    try {
      await sources.collect('foo=1', dir, async url => {
        const { hostname, pathname } = new URL(url);
        if (hostname !== 'archive.ubuntu.com') throw Error('Unexpected mirror: ' + hostname);
        const main = '/ubuntu/pool/main/f/foo/';
        const universe = '/ubuntu/pool/universe/f/foo/';
        if (pathname === main + 'foo_1.dsc') return Readable.from([Buffer.from(descriptor(['stale.tar', 'missing']))]);
        if (pathname === universe + 'foo_1.dsc') return Readable.from([Buffer.from(descriptor(['foo.tar']))]);
        if (pathname === main + 'stale.tar' || pathname === universe + 'foo.tar') return Readable.from([Buffer.from('abc')]);
        return null;
      });
      expect((await readdir(join(dir, 'foo_1'))).sort()).toEqual(['foo.tar', 'foo_1.dsc']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('includes folded Built-Using and Static-Built-Using and fails closed on unknown states', () => {
    const status = 'Package: tini\nVersion: 1\nStatus: install ok installed\n';
    expect(sources.parseStatus(status + 'Built-Using: glibc (= 2.42-2ubuntu2),\n other (= 1:2)\nStatic-Built-Using: libfoo (= 3)'))
      .toEqual(['tini=1', 'glibc=2.42-2ubuntu2', 'other=1:2', 'libfoo=3']);
    expect(() => sources.parseStatus(status + 'Built-Using: broken')).toThrow(/broken/);
    expect(() => sources.parseStatus(status + '\nPackage: old\nStatus: install ok bogus')).toThrow(/Unknown dpkg/);
  });

  it('limits Launchpad links, pages and JSON bytes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lp-'));
    try {
      for (const [next, pattern] of [['http://bad/', /HTTPS/], ['https://loop/', /page limit/]] as const) {
        let calls = 0;
        await expect(sources.collect('foo=1', dir, async url => {
          if (++calls > 110) throw Error('loop');
          return new URL(url).hostname === 'archive.ubuntu.com' ? null :
            Readable.from([Buffer.from(JSON.stringify({ entries: [], next_collection_link: next }))]);
        })).rejects.toThrow(pattern);
      }
      await expect(sources.collect('foo=1', dir, async url => new URL(url).hostname === 'archive.ubuntu.com' ? null :
        Readable.from([Buffer.alloc(5 << 20)]))).rejects.toThrow(/JSON size/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reads remote labels for both image and index and fails closed on registry errors', async () => {
    const image = { config: { Labels: { 'io.debugmcp.runtime.digest': 'a' } } };
    const env = { REPO: 'owner/repo', VERSION: '1.2.3', DIGEST: 'a' };
    const check = (status: number, config: unknown, current = 'a') => sources.checkPublication(env,
      (...args) => args.includes('owner/repo:1.2.3') ? 'Digest: ' + current : JSON.stringify(config),
      async url => {
        const { hostname, pathname } = new URL(url);
        if (hostname === 'auth.docker.io' && pathname === '/token') return Response.json({ token: 'test' });
        if (hostname === 'registry-1.docker.io' && pathname === '/v2/owner/repo/manifests/1.2.3-sources') {
          return new Response(null, { status });
        }
        throw Error('Unexpected registry URL: ' + url);
      });
    expect(await check(200, image)).toBe('skip');
    expect(await check(200, { 'linux/amd64': image })).toBe('skip');
    expect(await check(404, null)).toBe('push');
    await expect(check(200, {})).rejects.toThrow(/overwrite/);
    await expect(check(403, null)).rejects.toThrow(/403/);
    await expect(check(200, image, 'b')).rejects.toThrow(/changed/);
  });

  it('checks the runtime digest and safely resumes an existing publication', () => {
    expect(sources.publication('a', 'a', null, false)).toBe('push');
    expect(sources.publication('a', 'a', 'a', false)).toBe('skip');
    expect(() => sources.publication('a', 'a', 'b', false)).toThrow(/overwrite/);
    expect(sources.publication('a', 'a', 'b', true)).toBe('push');
    expect(() => sources.publication('a', 'b', 'a', true)).toThrow(/changed/);
  });

  it('refuses downgrade redirects', () => {
    const api = new URL('https://api.github.com/');
    expect(() => sources.redirectTarget(api, 'http://api.github.com/')).toThrow(/Insecure redirect/);
  });

  it('reads all runtime manifests and rejects unreadable platforms', () => {
    const child = (architecture: string) => ({ platform: { architecture, os: 'linux' }, digest: 'sha256:' + 'a'.repeat(64) });
    const attestation = { annotations: { 'vnd.docker.reference.type': 'attestation-manifest' } };
    expect(sources.runtimePlatforms([child('amd64'), attestation, child('riscv64')]).map(p => p.platform))
      .toEqual(['linux/amd64', 'linux/riscv64']);
    for (const bad of [child('unknown'), { ...child('amd64'), digest: '' },
      { ...child('amd64'), platform: { os: 'windows', architecture: 'amd64' } }]) {
      expect(() => sources.runtimePlatforms([bad])).toThrow(/platform/);
    }
    expect(() => sources.runtimePlatforms([attestation])).toThrow(/platform/);
    expect(() => sources.runtimePlatforms([child('amd64'), {}])).toThrow(/platform/);
  });
  it('streams chunks and removes corrupt or incomplete downloads', async () => {
    const [file] = sources.parseDsc(dsc, 'foo=1');
    const dir = await mkdtemp(join(tmpdir(), 'image-sources-'));
    const path = join(dir, file.name);
    try {
      await expect(sources.savePayload([Buffer.from('abcd')], path, file)).rejects.toThrow(/Oversize/);
      await expect(sources.savePayload([Buffer.from('abcd')], path, undefined, 3)).rejects.toThrow(/Oversize/);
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
