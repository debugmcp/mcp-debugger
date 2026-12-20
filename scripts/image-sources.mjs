import { execFileSync } from 'node:child_process';
import { finished, pipeline } from 'node:stream/promises';
import { json } from 'node:stream/consumers';
import { get as httpGet } from 'node:http';
import { get as httpsGet } from 'node:https';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync, statSync, createReadStream, createWriteStream } from 'node:fs';
import { join, resolve } from 'node:path';
import { isMain } from './lib/is-main.mjs';

const GO_VERSION = '1.27.3';
const GO_IMAGE = 'golang:' + GO_VERSION + '-bookworm@sha256:dc0963f32053e4bc451d24d87e3892d42d01021b61f093e98eb95c0352bb84b0';

export function parseStatus(text) {
  const packages = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const fields = Object.fromEntries([...block.matchAll(/^([\w-]+): (.*)$/gm)].map(m => m.slice(1)));
    if (!/ ok installed$/.test(fields.Status)) continue;
    const match = /^([a-z0-9][a-z0-9+.-]*)(?: \(([^)]+)\))?$/.exec(fields.Source ?? fields.Package);
    const version = match?.[2] ?? fields.Version;
    if (!match || !version || !/^[0-9][\w.+:~-]*$/.test(version)) {
      throw Error('Invalid installed package ' + fields.Package);
    }
    packages.push(match[1] + '=' + version);
  }
  if (!packages.length) throw Error('Empty dpkg inventory');
  return packages;
}

export function union(lists) {
  return [...new Set(lists.flat())].sort();
}

export function requireComplete(expected, found) {
  const missing = expected.filter(key => !found.includes(key));
  if (missing.length) throw Error('Missing source: ' + missing.join(', '));
}

export function parseDsc(text, key) {
  const invalid = () => Error('Invalid descriptor for ' + key);
  const fields = text.replaceAll('\r', '').split('-----BEGIN PGP SIGNATURE-----')[0];
  if (fields.match(/^Source: (.+)$/m)?.[1] + '=' + fields.match(/^Version: (.+)$/m)?.[1] !== key) throw invalid();
  const rows = fields.match(/^Checksums-Sha256:[ \t]*((?:\n[ \t]+.+)+)/m);
  if (!rows) throw invalid();
  const files = rows[1].trim().split('\n').map(row => {
    const match = /^([a-f0-9]{64})\s+(\d+)\s+([a-zA-Z0-9][\w+.~-]*)$/.exec(row.trim());
    if (!match) throw invalid();
    return { name: match[3], size: Number(match[2]), sha256: match[1] };
  });
  // A truncated SHA256 section must not silently lose a Files entry.
  const legacy = fields.match(/^Files:[ \t]*((?:\n[ \t]+.+)+)/m);
  if (legacy) {
    const names = legacy[1].trim().split('\n').map(line => line.trim().split(/\s+/).at(-1));
    if (names.length !== files.length || files.some(f => !names.includes(f.name))) throw invalid();
  }
  if (new Set(files.map(f => f.name)).size !== files.length) throw invalid();
  return files;
}

// Go 1.18+ inline .go.buildinfo format: 32-byte header, two uvarint-length
// strings. The module text has 16-byte framing at each end.
function buildStrings(binary) {
  const magic = Buffer.from('\xff Go buildinf:', 'latin1');
  let offset = binary.indexOf(magic);
  while (offset >= 0 && (offset % 16 || !(binary[offset + 15] & 2))) {
    offset = binary.indexOf(magic, offset + 1);
  }
  if (offset < 0) throw Error('Pebble: missing inline Go build info');
  let cursor = offset + 32;
  function readString() {
    let length = 0;
    for (let shift = 0; shift <= 28 && cursor < binary.length; shift += 7) {
      const byte = binary[cursor++];
      length += (byte & 127) * 2 ** shift;
      if (byte < 128) {
        if (length > binary.length - cursor) break;
        const start = cursor;
        cursor += length;
        return binary.subarray(start, cursor);
      }
    }
    throw Error('Pebble: truncated Go build info');
  }
  const toolchain = readString().toString();
  const framed = readString();
  if (framed.length < 33 || framed.at(-17) !== 10) throw Error('Pebble: missing module info');
  return { toolchain, lines: framed.subarray(16, -17).toString().split('\n') };
}

export function parsePebble(binary) {
  const { toolchain, lines } = buildStrings(binary);
  const go = /^go(\d+)\.(\d+)\.(\d+)$/.exec(toolchain);
  if (!go || toolchain.slice(2).localeCompare(GO_VERSION, 'en', { numeric: true }) > 0) {
    throw Error('Pebble: need a compatible Go image for ' + toolchain);
  }
  const dependencies = [];
  const settings = {};
  let moduleVersion;
  for (const line of lines) {
    const [kind, module, version] = line.split('\t');
    if (kind === 'mod' && module === 'github.com/canonical/pebble') moduleVersion = version;
    if (kind === 'dep') {
      if (!module || !version) throw Error('Pebble: incomplete dependency ' + module);
      dependencies.push({ module, version });
    }
    if (kind === '=>') throw Error('Pebble: unsupported replacement for ' + (dependencies.at(-1)?.module ?? 'main'));
    if (kind === 'build') {
      const setting = line.slice(6);
      const split = setting.indexOf('=');
      if (split < 1) throw Error('Pebble: invalid build setting');
      settings[setting.slice(0, split)] = setting.slice(split + 1);
    }
  }
  const revision = settings['vcs.revision'];
  const versioned = /^v\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(moduleVersion);
  if ((!versioned && !(moduleVersion === '(devel)' && revision)) || !dependencies.length) {
    throw Error('Pebble: incomplete module information');
  }
  if (settings['vcs.modified'] === 'true') throw Error('Pebble: dirty source tree');
  const prefix = moduleVersion.match(/(?:-|\.)(?:\d{14})-([a-f0-9]{12})(?:\+incompatible)?$/)?.[1];
  if (revision && (!/^[a-f0-9]{40}$/.test(revision) || (prefix && !revision.startsWith(prefix)))) {
    throw Error('Pebble: invalid or inconsistent vcs.revision');
  }
  const commit = revision ?? prefix ?? null;
  const identity = revision ? 'vcs.revision' : prefix ? 'pseudo-version' : 'tag';
  return { moduleVersion, commit, identity, toolchain, settings, dependencies };
}

export function checkVendor(dependencies, text) {
  const headers = new Set(text.split(/\r?\n/));
  for (const { module, version } of dependencies) {
    if (!headers.has('# ' + module + ' ' + version)) {
      throw Error('Pebble: vendor/modules.txt missing exact dependency ' + module + ' ' + version);
    }
  }
}

export async function savePayload(body, path, expected) {
  const hash = createHash('sha256');
  let size = 0;
  try {
    await pipeline(body, async function* (chunks) {
      for await (const chunk of chunks) {
        size += chunk.length;
        if (expected && size > expected.size) {
          throw Error('Oversize payload: ' + expected.name + ' exceeds .dsc size ' + expected.size);
        }
        hash.update(chunk);
        yield chunk;
      }
    }, createWriteStream(path));
    const sha256 = hash.digest('hex');
    if (expected && (size !== expected.size || expected.sha256 !== sha256)) {
      throw Error('Checksum mismatch: ' + expected.name);
    }
    return { size, sha256 };
  } catch (error) {
    rmSync(path, { force: true });
    throw error;
  }
}

function docker(...args) {
  return execFileSync('docker', args, { encoding: 'utf8', maxBuffer: 16 << 20 }).trim();
}

function inventory(image, work) {
  const digest = image.includes('@') ? image.split('@')[1] :
    docker('buildx', 'imagetools', 'inspect', image).match(/^Digest:\s+(sha256:\w+)/m)?.[1];
  if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw Error('Expected image index digest');
  const repo = image.split('@')[0].replace(/:[^/]+$/, '');
  const index = JSON.parse(docker('buildx', 'imagetools', 'inspect', '--raw', repo + '@' + digest));
  const platforms = ['amd64', 'arm64'].map(arch => {
    const platform = 'linux/' + arch;
    const child = index.manifests.find(m => m.platform?.os === 'linux' && m.platform.architecture === arch);
    if (!child) throw Error('Missing ' + platform);
    const id = docker('create', '--platform', platform, repo + '@' + child.digest);
    try {
      docker('cp', id + ':/var/lib/dpkg/status', join(work, arch));
      docker('cp', '-L', id + ':/usr/bin/pebble', join(work, arch + '.bin'));
      const packages = parseStatus(readFileSync(join(work, arch), 'utf8'));
      const pebble = parsePebble(readFileSync(join(work, arch + '.bin')));
      return { platform, digest: child.digest, packages, pebble };
    } finally {
      docker('rm', '-v', id);
    }
  });
  return { image, digest, platforms };
}

// fetch transparently inflates Content-Encoding: gzip. The descriptor hashes
// the compressed file itself, including for Ubuntu's kernel diffs.
async function rawDownload(url) {
  let target = new URL(url);
  for (let redirects = 0; redirects <= 10; redirects++) {
    const get = target.protocol === 'https:' ? httpsGet : httpGet;
    const response = await new Promise((resolve, reject) => {
      get(target, {
        agent: false,
        signal: AbortSignal.timeout(300000),
        headers: { 'User-Agent': 'debugmcp-image-sources', 'Accept-Encoding': 'identity' }
      }, resolve).on('error', reject);
    });
    const status = response.statusCode;
    if (status === 200) return response;
    response.resume();
    await finished(response);
    if (status === 404) return null;
    if (![301, 302, 303, 307, 308].includes(status) || !response.headers.location) {
      throw Error(url + ' HTTP ' + status);
    }
    const next = new URL(response.headers.location, target);
    if (target.protocol === 'https:' && next.protocol !== 'https:') throw Error('Insecure redirect from ' + url);
    target = next;
  }
  throw Error('Too many redirects for ' + url);
}

export async function request(url) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await rawDownload(url);
    } catch (error) {
      if (attempt === 3) throw error;
      await new Promise(done => setTimeout(done, 1000 * 2 ** attempt));
    }
  }
}

async function* locations(name, version, descriptor) {
  const prefix = name.startsWith('lib') ? name.slice(0, 4) : name[0];
  for (const component of ['main', 'universe', 'restricted', 'multiverse']) {
    const base = ['https://archive.ubuntu.com/ubuntu/pool', component, prefix, name, ''].join('/');
    yield file => base + file;
  }
  const query = new URLSearchParams({ 'ws.op': 'getPublishedSources', exact_match: 'true', source_name: name, version });
  let page = 'https://api.launchpad.net/1.0/ubuntu/+archive/primary?' + query;
  while (page) {
    const result = await json(await request(page));
    for (const entry of result.entries) {
      if (entry.source_package_name !== name || entry.source_package_version !== version) continue;
      const urls = await json(await request(entry.self_link + '?ws.op=sourceFileUrls'));
      const lookup = file => urls.find(url => new URL(url).protocol === 'https:' &&
        decodeURIComponent(new URL(url).pathname.split('/').pop()) === file);
      if (lookup(descriptor)) yield lookup;
    }
    page = result.next_collection_link;
  }
}

async function collect(key, root) {
  const [name, version] = key.split('=');
  const descriptor = name + '_' + version.replace(/^\d+:/, '') + '.dsc';
  const directory = name + '_' + version.replace(':', '_');
  const dir = join(root, directory);
  mkdirSync(dir);
  let failure;
  for await (const locate of locations(name, version, descriptor)) {
    try {
      const url = locate(descriptor);
      const response = await request(url);
      if (!response) continue;
      const path = join(dir, descriptor);
      const metadata = await savePayload(response, path);
      const listed = parseDsc(readFileSync(path, 'utf8'), key);
      const files = [{ name: descriptor, url, ...metadata }];
      for (const file of listed) {
        const source = locate(file.name);
        const download = source && await request(source);
        if (!download) throw Error('Missing ' + file.name);
        await savePayload(download, join(dir, file.name), file);
        files.push({ ...file, url: source });
      }
      return { package: name, version, directory, files };
    } catch (error) {
      failure = error;
    }
  }
  throw failure ?? Error('No exact descriptor');
}

export function baseTag(version) {
  const match = /^(v\d+\.\d+\.)(\d+)-(?:([0-9A-Za-z.-]+)\.)?0\.\d{14}-[a-f0-9]{12}(?:\+incompatible)?$/.exec(version);
  if (!match) return null;
  const [, prefix, patch, pre] = match;
  if (pre) return prefix + patch + '-' + pre;
  return patch === '0' ? null : prefix + (BigInt(patch) - 1n);
}

export async function pebbleSource({ commit, moduleVersion }, get = request) {
  const archive = 'https://codeload.github.com/canonical/pebble/tar.gz/';
  const url = archive + (commit ?? 'refs/tags/' + moduleVersion);
  const download = await get(url);
  if (download) return { url, download };

  // Only a 404 on a build commit permits this exception. Network failures,
  // rate limits and dependency mismatches must never select a different tree.
  const tag = commit && baseTag(moduleVersion);
  if (!tag) throw Error('Pebble: missing source at ' + url);
  const metadata = await get('https://api.github.com/repos/canonical/pebble/commits/' + tag);
  const tagCommit = metadata && (await json(metadata)).sha;
  if (!/^[0-9a-f]{40}$/.test(tagCommit)) throw Error('Pebble: missing source for tag ' + tag);
  const recipe = 'https://github.com/canonical/pebble/blob/' + tagCommit + '/.github/workflows/snap.yml';
  const note = 'Pebble records build commit ' + commit + ', which is not published upstream (HTTP 404). ' +
    'This archive uses tag ' + tag + ' at commit ' + tagCommit + '. ' +
    'According to the upstream snap recipe, the difference is the generated cmd/VERSION file. ' +
    'This was not confirmed by a rebuild. See ' + recipe;
  const source = await get(archive + tagCommit);
  if (!source) throw Error('Pebble: missing source at ' + archive + tagCommit);
  return { url: archive + tagCommit, download: source, fallback: { buildCommit: commit, tag, tagCommit, recipe, note } };
}

async function pebble(builds, root, work) {
  const { moduleVersion: version, commit, identity } = builds[0];
  const directory = 'pebble_' + (commit ?? version);
  const dir = join(root, directory);
  mkdirSync(dir);
  const name = directory + '.tar.gz';
  const input = join(work, name);
  const { url, download, fallback } = await pebbleSource(builds[0]);
  const upstream = await savePayload(download, input);
  // No host mounts, credentials, VCS commands, module toolchain downloads or builds.
  const id = docker('create', '--user', '65534:65534', '--cap-drop=ALL',
    '--security-opt=no-new-privileges', '-e', 'GOTOOLCHAIN=local', '-e', 'GOWORK=off',
    '-e', 'GOPROXY=https://proxy.golang.org', '-e', 'GOPATH=/tmp/go', '-e', 'HOME=/tmp',
    GO_IMAGE, 'sh', '-ec', [
      'read -r installed < /usr/local/go/VERSION',
      'test "$installed" = go' + GO_VERSION,
      'mkdir /tmp/pebble && cd /tmp/pebble',
      'tar -xzf /tmp/input.tar.gz --strip-components=1',
      'go mod vendor',
      'test -s vendor/modules.txt',
      'tar -czf /tmp/output.tar.gz -C /tmp pebble'
    ].join('\n'));
  const output = join(dir, name);
  try {
    docker('cp', input, id + ':/tmp/input.tar.gz');
    docker('start', '-a', id);
    if (docker('inspect', '-f', '{{.State.ExitCode}}', id) !== '0') throw Error('pebble vendoring failed');
    const modules = join(work, directory + '.txt');
    docker('cp', id + ':/tmp/pebble/vendor/modules.txt', modules);
    const vendored = readFileSync(modules, 'utf8');
    for (const build of builds) checkVendor(build.dependencies, vendored);
    docker('cp', id + ':/tmp/output.tar.gz', output);
  } finally {
    docker('rm', '-v', id);
  }
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(output)) hash.update(chunk);
  return { package: 'pebble', version, commit, identity, fallback, goImage: GO_IMAGE, directory, files: [{
    name, url, upstreamSha256: upstream.sha256,
    dependencies: 'https://proxy.golang.org (see vendor/modules.txt and go.sum)',
    size: statSync(output).size, sha256: hash.digest('hex')
  }] };
}

async function main(image, destination) {
  if (!destination || !image || image.startsWith('-')) throw Error('Usage: node scripts/image-sources.mjs IMAGE NEW_DIRECTORY');
  const root = resolve(destination);
  const work = mkdtempSync(root + '-work-');
  try {
    const manifest = inventory(image, work);
    mkdirSync(root);
    const expected = union(manifest.platforms.map(p => p.packages));
    const packages = [];
    const groups = Map.groupBy(manifest.platforms.map(p => p.pebble), p => p.commit ?? p.moduleVersion);
    for (const builds of groups.values()) {
      packages.push(await pebble(builds, root, work));
    }
    const queue = [...expected];
    const failures = [];
    async function worker() {
      while (queue.length) {
        const key = queue.shift();
        try {
          const pkg = await collect(key, root);
          console.log(key, pkg.files[0].url);
          packages.push(pkg);
        } catch (error) {
          failures.push(key + ': ' + error.message);
        }
      }
    }
    await Promise.all(Array.from({ length: 4 }, worker));
    if (failures.length) throw Error(failures.join('\n'));
    requireComplete(expected, packages.map(p => p.package + '=' + p.version));
    packages.sort((a, b) => a.directory.localeCompare(b.directory));
    writeFileSync(join(root, 'manifest.json'), JSON.stringify({ ...manifest, packages }, null, 2) + '\n');
    writeFileSync(join(root, 'README.md'), [
      '# System sources for ' + image, '', 'Index ' + manifest.digest, '',
      'manifest.json maps each Linux platform digest to installed source versions.',
      'Each Ubuntu directory contains the .dsc and its SHA-256 checked source files.',
      'Pebble archives include Go dependencies under vendor/.', '',
      ...packages.flatMap(pkg => pkg.fallback ? [pkg.fallback.note, ''] : [])
    ].join('\n'));
    const files = packages.flatMap(pkg => pkg.files);
    console.log(expected.length, 'Ubuntu sources plus Pebble;', files.length, 'files;',
      files.reduce((sum, file) => sum + file.size, 0), 'bytes');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (isMain(import.meta.url)) {
  try {
    await main(...process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
