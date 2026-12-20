import { execFileSync } from 'node:child_process';
import { finished, pipeline } from 'node:stream/promises';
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
  for (const block of text.split(/\r?\n[ \t]*\r?\n/)) {
    const fields = Object.fromEntries([...block.replace(/\r?\n[ \t]+/g, ' ').matchAll(/^([\w-]+): (.*)$/gm)].map(m => m.slice(1)));
    if (!block.trim()) continue;
    const state = fields.Status?.trim().split(/\s+/)[2];
    if (state === 'config-files' || state === 'not-installed') continue;
    if (!['installed', 'unpacked', 'half-installed', 'half-configured', 'triggers-awaited', 'triggers-pending'].includes(state)) {
      throw Error('Unknown dpkg state for ' + fields.Package);
    }
    const match = /^([a-z0-9][a-z0-9+.-]*)(?: \(([^)]+)\))?$/.exec(fields.Source ?? fields.Package);
    const version = match?.[2] ?? fields.Version;
    if (!match || !version || !/^[0-9][\w.+:~-]*$/.test(version)) {
      throw Error('Invalid installed package ' + fields.Package);
    }
    packages.push(match[1] + '=' + version);
    for (const field of ['Built-Using', 'Static-Built-Using']) {
      if (!(field in fields)) continue;
      for (const item of fields[field].split(',')) {
        const pinned = /^([a-z0-9][a-z0-9+.-]*)\s*\(=\s*([0-9][\w.+:~-]*)\)$/.exec(item.trim());
        if (!pinned) throw Error(fields.Package + ': invalid ' + field + ' entry ' + item);
        packages.push(pinned[1] + '=' + pinned[2]);
      }
    }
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
  let fields = text.replaceAll('\r', '').trimStart();
  if (fields.startsWith('-----BEGIN PGP SIGNED MESSAGE-----')) {
    const body = fields.match(/^-----BEGIN PGP SIGNED MESSAGE-----\n[^\n]*(?:\n[^\n]+)*?\n\n([\s\S]*?)\n-----BEGIN PGP SIGNATURE-----\n[\s\S]*\n-----END PGP SIGNATURE-----\s*$/);
    if (!body) throw invalid();
    fields = body[1].replace(/^- /gm, '');
  } else if (/^-----BEGIN PGP /m.test(fields)) throw invalid();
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
  if (!legacy) throw invalid();
  const names = legacy[1].trim().split('\n').map(line => line.trim().split(/\s+/).at(-1));
  if (names.length !== files.length || files.some(f => !names.includes(f.name))) throw invalid();
  if (new Set(files.map(f => f.name)).size !== files.length) throw invalid();
  return files;
}

// Linux runtime binaries are ELF64. Section names index the section-name
// string table. Never use a matching string from .rodata as build metadata.
function buildInfoSection(elf) {
  const invalid = () => Error('Pebble: missing or invalid ELF64 .go.buildinfo');
  if (elf.length < 64 || elf[4] !== 2 || elf[5] !== 1) throw invalid();
  const table = Number(elf.readBigUInt64LE(40));
  const stride = elf.readUInt16LE(58);
  const count = elf.readUInt16LE(60);
  if (stride < 64 || table + stride * count > elf.length) throw invalid();
  function section(index) {
    if (index >= count) throw invalid();
    const header = table + stride * index;
    const start = Number(elf.readBigUInt64LE(header + 24));
    const end = start + Number(elf.readBigUInt64LE(header + 32));
    if (end > elf.length) throw invalid();
    return elf.subarray(start, end);
  }
  const names = section(elf.readUInt16LE(62));
  for (let i = 1; i < count; i++) {
    const name = elf.readUInt32LE(table + i * stride);
    if (names.toString('latin1', name, name + 14) === '.go.buildinfo\0') return section(i);
  }
  throw invalid();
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
  const section = binary.toString('latin1', 0, 4) === '\x7fELF' ? buildInfoSection(binary) : binary;
  const { toolchain, lines } = buildStrings(section);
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
  const headers = new Set();
  let header;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('# ')) header = line;
    else if (header && line && !line.startsWith('#')) {
      const module = header.split(' ')[1];
      if (line === module || line.startsWith(module + '/')) headers.add(header);
    }
  }
  for (const { module, version } of dependencies) {
    if (!headers.has('# ' + module + ' ' + version)) {
      throw Error('Pebble: vendor/modules.txt missing exact dependency ' + module + ' ' + version);
    }
  }
}

export async function savePayload(body, path, expected, limit = expected?.size) {
  const hash = createHash('sha256');
  let size = 0;
  try {
    await pipeline(body, async function* (chunks) {
      for await (const chunk of chunks) {
        size += chunk.length;
        if (size > limit) {
          throw Error('Oversize payload: ' + (expected?.name ?? path) + ' exceeds ' + limit);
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

function runDocker(...args) {
  return execFileSync('docker', args, { windowsHide: true, encoding: 'utf8', maxBuffer: 16 << 20 }).trim();
}

export function runtimePlatforms(manifests) {
  const images = manifests.filter(m => m.annotations?.['vnd.docker.reference.type'] !== 'attestation-manifest');
  if (!images.length) throw Error('No runtime platforms');
  return images.map(({ platform, digest }) => {
    const { os, architecture, variant } = platform ?? {};
    if (os !== 'linux' || !architecture || architecture === 'unknown' || !digest) {
      throw Error('Unreadable image platform ' + digest);
    }
    return { digest, platform: [os, architecture, variant].filter(Boolean).join('/') };
  });
}

function inventory(image, work, docker) {
  const digest = image.includes('@') ? image.split('@')[1] :
    docker('buildx', 'imagetools', 'inspect', image).match(/^Digest:\s+(sha256:\w+)/m)?.[1];
  if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw Error('Expected image index digest');
  const repo = image.split('@')[0].replace(/:[^/]+$/, '');
  const index = JSON.parse(docker('buildx', 'imagetools', 'inspect', '--raw', repo + '@' + digest));
  const platforms = runtimePlatforms(index.manifests).map((child, index) => {
    const { platform } = child;
    const arch = String(index);
    const id = docker('create', '--platform', platform, repo + '@' + child.digest);
    try {
      docker('cp', '-L', id + ':/var/lib/dpkg/status', join(work, arch));
      docker('cp', '-L', id + ':/usr/bin/pebble', join(work, arch + '.bin'));
      const packages = parseStatus(readFileSync(join(work, arch), 'utf8'));
      const pebble = parsePebble(readFileSync(join(work, arch + '.bin')));
      return { platform, digest: child.digest, packages: union([packages]), pebble };
    } finally {
      docker('rm', '-v', id);
    }
  });
  return { image, digest, platforms };
}

export function redirectTarget(target, location) {
  const next = new URL(location, target);
  if (target.protocol === 'https:' && next.protocol !== 'https:') throw Error('Insecure redirect from ' + target);
  return next;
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
    target = redirectTarget(target, response.headers.location);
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

async function launchpadJson(url, get) {
  if (new URL(url).protocol !== 'https:') throw Error('Launchpad requires HTTPS');
  const body = await get(url);
  if (!body) throw Error('Launchpad missing ' + url);
  const chunks = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > (4 << 20)) throw Error('Launchpad JSON size exceeded');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

async function* locations(name, version, descriptor, get) {
  const prefix = name.startsWith('lib') ? name.slice(0, 4) : name[0];
  for (const component of ['main', 'universe', 'restricted', 'multiverse']) {
    const base = ['https://archive.ubuntu.com/ubuntu/pool', component, prefix, name, ''].join('/');
    yield file => base + file;
  }
  const query = new URLSearchParams({ 'ws.op': 'getPublishedSources', exact_match: 'true', source_name: name, version });
  let page = 'https://api.launchpad.net/1.0/ubuntu/+archive/primary?' + query;
  for (let count = 0; page; count++) {
    if (count >= 100) throw Error('Launchpad page limit exceeded');
    const result = await launchpadJson(page, get);
    for (const entry of result.entries) {
      if (entry.source_package_name !== name || entry.source_package_version !== version) continue;
      const urls = await launchpadJson(entry.self_link + '?ws.op=sourceFileUrls', get);
      const lookup = file => urls.find(url => new URL(url).protocol === 'https:' &&
        decodeURIComponent(new URL(url).pathname.split('/').pop()) === file);
      if (lookup(descriptor)) yield lookup;
    }
    page = result.next_collection_link;
  }
}

export async function collect(key, root, get = request) {
  const [name, version] = key.split('=');
  const descriptor = name + '_' + version.replace(/^\d+:/, '') + '.dsc';
  const directory = name + '_' + version.replace(':', '_');
  const dir = join(root, directory);
  let failure;
  for await (const locate of locations(name, version, descriptor, get)) {
    mkdirSync(dir);
    try {
      const url = locate(descriptor);
      const response = await get(url);
      if (!response) {
        rmSync(dir, { recursive: true, force: true });
        continue;
      }
      const path = join(dir, descriptor);
      const metadata = await savePayload(response, path, undefined, 8 << 20);
      const listed = parseDsc(readFileSync(path, 'utf8'), key);
      const files = [{ name: descriptor, url, ...metadata }];
      for (const file of listed) {
        const source = locate(file.name);
        const download = source && await get(source);
        if (!download) throw Error('Missing ' + file.name);
        await savePayload(download, join(dir, file.name), file);
        files.push({ ...file, url: source });
      }
      return { package: name, version, directory, files };
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      failure = error;
    }
  }
  throw failure ?? Error('No exact descriptor');
}

// 0.27.2 binaries record local snap builds. Never infer equivalence from
// version arithmetic or matching dependencies.
const SNAP_SOURCE = 'f5da9476802a1b58b6566d3e7f4cd37debc29fec';
const UNPUBLISHED_BUILDS = new Map([
  ['f036f355de3580c85ce04b30d4cf284e928b8afb', {
    tag: 'v1.33.2', tagCommit: SNAP_SOURCE, evidence: '0.27.2 linux/amd64 Go build metadata and the v1.33.2 snap recipe'
  }],
  ['aa4f38dbfabd329a0b7367bd9768c035be790786', {
    tag: 'v1.33.2', tagCommit: SNAP_SOURCE, evidence: '0.27.2 linux/arm64 Go build metadata and the v1.33.2 snap recipe'
  }]
]);

export async function pebbleSource({ commit, moduleVersion }, get = request) {
  const archive = 'https://codeload.github.com/canonical/pebble/tar.gz/';
  const url = archive + (commit ?? 'refs/tags/' + moduleVersion);
  const download = await get(url);
  if (download) return { url, download };

  const mapping = UNPUBLISHED_BUILDS.get(commit);
  if (!mapping) {
    throw Error('Pebble: missing source at ' + url +
      '. Verify the binary revision, published source and build recipe before adding an evidenced mapping to UNPUBLISHED_BUILDS.');
  }
  const { tag, tagCommit, evidence } = mapping;
  const recipe = 'https://github.com/canonical/pebble/blob/' + tagCommit + '/.github/workflows/snap.yml';
  const note = 'Pebble records build commit ' + commit + ', which is not published upstream (HTTP 404). ' +
    'This archive uses tag ' + tag + ' at commit ' + tagCommit + '. Evidence comes from ' + evidence + '. ' +
    'According to the recipe, the difference is the generated cmd/VERSION file. ' +
    'This was not confirmed by a rebuild. See ' + recipe;
  const source = await get(archive + tagCommit);
  if (!source) throw Error('Pebble: missing source at ' + archive + tagCommit);
  return { url: archive + tagCommit, download: source, fallback: { buildCommit: commit, tag, tagCommit, recipe, note } };
}

async function pebble(builds, root, work, docker, get, archives) {
  const build = builds[0];
  const { url, download, fallback } = await pebbleSource(build, get);
  const commit = fallback?.tagCommit ?? build.commit;
  const version = fallback?.tag ?? build.moduleVersion;
  const identity = fallback ? 'published-commit' : build.identity;
  const record = { buildCommit: build.commit, moduleVersion: build.moduleVersion, fallback };
  const directory = 'pebble_' + (commit ?? version);
  const modules = join(work, directory + '.txt');
  const existing = archives.get(directory);
  if (existing) {
    download.destroy();
    existing.builds.push(record);
  } else {
    const file = await vendorArchive(directory, root, work, docker, url, download, modules);
    archives.set(directory, { package: 'pebble', version, commit, identity, builds: [record],
      goImage: GO_IMAGE, directory, files: [file] });
  }
  const vendored = readFileSync(modules, 'utf8');
  for (const binary of builds) {
    checkVendor(binary.dependencies, vendored);
    // These records become the per-platform entries in manifest.json.
    binary.buildCommit = binary.commit;
    binary.buildIdentity = binary.identity;
    binary.commit = commit;
    binary.identity = identity;
  }
}

async function vendorArchive(directory, root, work, docker, url, download, modules) {
  const dir = join(root, directory);
  mkdirSync(dir);
  const name = directory + '.tar.gz';
  const input = join(work, name);
  const upstream = await savePayload(download, input, undefined, 512 << 20);
  // No host mounts, credentials, VCS commands, module toolchain downloads or builds.
  const id = docker('create', '--memory', '2g', '--pids-limit', '256', '--user', '65534:65534', '--cap-drop=ALL',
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
    docker('cp', id + ':/tmp/pebble/vendor/modules.txt', modules);
    docker('cp', id + ':/tmp/output.tar.gz', output);
  } finally {
    docker('rm', '-v', id);
  }
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(output)) hash.update(chunk);
  return {
    name, url, upstreamSha256: upstream.sha256,
    dependencies: 'https://proxy.golang.org (see vendor/modules.txt and go.sum)',
    size: statSync(output).size, sha256: hash.digest('hex')
  };
}

export function publication(expected, current, existing, overwrite) {
  if (!expected || expected !== current) throw Error('Runtime digest changed during collection');
  if (existing === expected) return 'skip';
  if (existing !== null && !overwrite) throw Error('Existing companion has a different runtime digest. Refusing to overwrite.');
  return 'push';
}

export async function checkPublication(env, docker = runDocker, http = fetch) {
  const { REPO, VERSION, DIGEST, OVERWRITE } = env;
  const runtime = REPO + ':' + VERSION;
  const inspect = (...args) => docker('buildx', 'imagetools', 'inspect', ...args);
  const current = inspect(runtime).match(/^Digest:\s+(\S+)/m)?.[1];
  const auth = await http('https://auth.docker.io/token?service=registry.docker.io&scope=repository:' + REPO + ':pull');
  if (!auth.ok) throw Error('Registry authentication failed: ' + auth.status);
  const { token } = await auth.json();
  if (!token) throw Error('Missing Docker Hub pull token');
  const { status } = await http('https://registry-1.docker.io/v2/' + REPO + '/manifests/' + VERSION + '-sources', {
    method: 'HEAD',
    headers: {
      Authorization: 'Bearer ' + token,
      Accept: ['application/vnd.oci.image.index.v1+json', 'application/vnd.oci.image.manifest.v1+json',
        'application/vnd.docker.distribution.manifest.list.v2+json', 'application/vnd.docker.distribution.manifest.v2+json'].join(', ')
    }
  });
  let label = null;
  if (status === 200) {
    const image = JSON.parse(inspect(runtime + '-sources', '--format', '{{json .Image}}'));
    label = (image['linux/amd64'] ?? image).config?.Labels?.['io.debugmcp.runtime.digest'] ?? '';
  } else if (status !== 404) {
    throw Error('Cannot inspect companion: HTTP ' + status);
  }
  return publication(DIGEST, current, label, OVERWRITE === 'true');
}

export async function main(image, destination, { docker = runDocker, get = request } = {}) {
  if (!destination || !image || image.startsWith('-')) throw Error('Usage: node scripts/image-sources.mjs IMAGE NEW_DIRECTORY');
  const root = resolve(destination);
  const work = mkdtempSync(root + '-work-');
  try {
    const manifest = inventory(image, work, docker);
    mkdirSync(root);
    const expected = union(manifest.platforms.map(p => p.packages));
    const archives = new Map();
    const groups = Map.groupBy(manifest.platforms.map(p => p.pebble), p => p.commit ?? p.moduleVersion);
    for (const builds of groups.values()) {
      await pebble(builds, root, work, docker, get, archives);
    }
    const packages = [...archives.values()];
    const queue = [...expected];
    const failures = [];
    async function worker() {
      while (queue.length) {
        const key = queue.shift();
        try {
          const pkg = await collect(key, root, get);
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
      ...packages.flatMap(pkg => (pkg.builds ?? []).flatMap(b => b.fallback ? [b.fallback.note, ''] : []))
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
    if (process.argv[2] === '--publication') {
      const decision = await checkPublication(process.env);
      if (decision === 'skip') console.error('Companion already matches the runtime digest. Skipping publication.');
      console.log(decision);
    } else {
      await main(process.argv[2], process.argv[3]);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
