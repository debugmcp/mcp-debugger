import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import {
  SUPPORTED_PLATFORMS, checkPlatformNotices, nativeRows, checkBinary, renderThirdPartyNotices,
  compileSignatures, checkLicenses, validateNotice, checkSources, checkPython, reviewVersions
} from '../../../scripts/check-codelldb-notices.mjs';

const root = process.cwd();
const data = path.join(root, 'scripts/codelldb-notices');
const tree = (platform: string) => path.join(root, 'packages/codelldb-common/vendor/codelldb', platform);

describe('CodeLLDB notices', () => {
  it('records a raw source, tag and digest for every upstream input', () => {
    const sources = JSON.parse(fs.readFileSync(path.join(data, 'sources.json'), 'utf8'));
    for (const file of fs.readdirSync(data, { recursive: true, encoding: 'utf8' })) {
      if (file.endsWith('.json') || !fs.statSync(path.join(data, file)).isFile()) continue;
      const source = sources[file.split(path.sep).join('/')];
      expect(source.url).toMatch(/^https:\/\//);
      expect(source.tag).toBeTruthy();
      expect(source.sha256).toMatch(/^[a-f0-9]{64}$/);
    }
  });

  it('rejects an empty signature configuration before scanning', () => {
    expect(() => compileSignatures({})).toThrow(/empty signature/i);
  });

  it('rejects truncated Python versions even with the marker truncated too', () => {
    const row = nativeRows('linux-x64').find(r => r.name === 'Python')!;
    expect(checkBinary(row.file, Buffer.from('3.12.70'), [row]).join(' ')).toContain('Python');
    expect(checkBinary(row.file, Buffer.from('other-3.12.7-release'), [row]).join(' ')).toContain('Python');
    row.version = row.marker = '3';
    expect(checkBinary(row.file, Buffer.from('3.12.7'), [row]).join(' ')).toContain('Python');
  });

  it.each([['OpenSSL','MPL-2.0.txt'], ['libexpat','zlib-1.2.13-LICENSE']])(
    'rejects a license swap for %s', (name, file) => {
      const row = nativeRows('linux-x64').find(r => r.name === name)!;
      expect(checkLicenses([row])).toEqual([]);
      row.files = [file];
      expect(checkLicenses([row]).join(' ')).toContain(name);
    });

  it('checks the certifi license column against its recorded mapping', () => {
    const row = { name: 'certifi', license: 'MIT', files: ['pip-vendor/certifi__LICENSE', 'MPL-2.0.txt'] };
    expect(checkLicenses([row]).join(' ')).toContain('certifi');
    expect(renderThirdPartyNotices('linux-x64')).toContain('| certifi | 2024.02.02 | MPL-2.0 |');
  });

  it('fails closed on unlisted DLLs', () => {
    expect(checkBinary('lldb/bin/unlisted.dll', Buffer.from('unknown'), []).join(' ')).toContain('Unlisted DLL');
  });

  it('requires a vendor tree only when requested by the CLI', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'missing-vendor-'));
    try {
      for (const file of ['codelldb-common/vendor-manifest.json','codelldb-linux-x64/package.json','codelldb-linux-x64/THIRD-PARTY-NOTICES']) {
        const dest = path.join(dir, 'packages', file);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(path.join(root, 'packages', file), dest);
      }
      const run = (...args: string[]) => spawnSync(process.execPath,
        ['scripts/check-codelldb-notices.mjs','--root',dir,'--platform','linux-x64',...args],
        { encoding: 'utf8', windowsHide: true });
      expect(run().status).toBe(0);
      const strict = run('--require-vendor');
      expect(strict.status).toBe(1);
      expect(strict.stderr).toContain('Missing vendor');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(SUPPORTED_PLATFORMS)('checks %s against disk and independent native evidence', (platform) => {
    const text = renderThirdPartyNotices(platform);
    expect(checkPlatformNotices({ platform, root })).toEqual([]);
    expect(validateNotice(platform, text)).toEqual([]);
    const doc = fs.readFileSync(path.join(data, 'cpython-3.12.7-Doc-license.rst'), 'utf8');
    const appendix = doc.slice(doc.indexOf('Licenses and Acknowledgements for Incorporated Software'));
    expect(text.includes(appendix)).toBe(true);
    expect(text).toContain('consistent with release 20241016, exact release not established');
    expect(text).toContain('bzip2/libbzip2 version 1.0.8');
    expect(text).toContain('bzip2/libbzip2 version 1.0.6');
    expect(text).toContain('LICENSE.cpython.txt');
    const linux = platform.startsWith('linux');
    expect(text.includes('target.py:13')).toBe(linux);
    if (linux) expect(text).toContain('libc++abi');
    expect(text.includes('zstd-1.4.8-LICENSE')).toBe(linux);
    if (linux) {
      const zstd = nativeRows(platform).filter(row => row.name === 'zstd');
      expect(zstd.map(r => r.file).sort()).toEqual(['lldb/bin/lldb-server','lldb/lib/liblldb.so']);
      expect(checkBinary('new.so', Buffer.from(zstd[0].marker), []).join(' ')).toContain('zstd');
    }
    const rows = nativeRows(platform);
    const windows = platform === 'win32-x64';
    const python = platform.startsWith('linux') ? 'libpython312.so' : 'libpython312.dylib';
    for (const [name, version] of [['OpenSSL','3.0.15'], ['bzip2','1.0.8'], ['libffi','3.4.6'], ['liblzma','5.2.12'], ['libexpat','2.6.3'], ['libxml2','2.10.4']]) {
      const row = rows.find(r => r.name === name)!;
      expect(row.version).toContain(version);
      if (!windows && name !== 'libxml2') expect(row.file).toContain(python);
      expect(text).toContain('| ' + name + ' | ' + row.version + ' |');
      expect(row.files.length).toBeGreaterThan(0);
      for (const file of row.files) expect(text.includes(fs.readFileSync(path.join(data, 'licenses', file), 'utf8')), file).toBe(true);
      const bytes = Buffer.from(row.marker + (name === 'libxml2' ? ' xmlSAX2AttributeDecl(%s)' : ''), row.encoding);
      expect(checkBinary(row.file, bytes, rows.filter(r => r.name !== name)).join(' ')).toContain(name);
    }
    expect(text.split(fs.readFileSync(path.join(data, 'licenses/MPL-2.0.txt'), 'utf8'))).toHaveLength(2);
    if (fs.existsSync(tree(platform))) expect(checkPython(tree(platform), platform)).toEqual([]);
  });

  it('distinguishes the Windows zlib build pin from the two measured binaries', () => {
    const text = renderThirdPartyNotices('win32-x64');
    expect(text).toContain('lldb/bin/python312.dll contains zlib 1.2.13');
    expect(text).toContain('get_externals.bat pins zlib 1.3.1');
    expect(text).toContain('adapter/msdia140.dll (inflate 1.2.13)');
    expect(text).not.toContain('zlib 1.2.13 (zlib-1.3.1-LICENSE)');
    expect(text).toContain('lldb/DLLs/pyexpat.pyd (expat_2.6.3)');
    expect(text).not.toContain('_elementtree.pyd');
  });

  it('rejects changed native versions and missing or unexpected signatures', () => {
    const rows = nativeRows('linux-x64');
    const file = 'lldb/lib/libpython312.so';
    const bytes = Buffer.from(rows.filter(r => r.file === file).map(r => r.marker).concat('5.2.12').join('\0'));
    expect(checkBinary(file, bytes, rows)).toEqual([]);
    expect(checkBinary(file, bytes, rows.filter(r => r.name !== 'zlib')).join(' ')).toContain('zlib');
    expect(checkBinary(file, Buffer.from('bad'), rows).join(' ')).toContain('OpenSSL');
    expect(checkBinary('other.so', Buffer.from('OpenSSL 3.0.15 3 Sep 2024'), rows).join(' ')).toContain('OpenSSL');
    const openssl = rows.find(r => r.name === 'OpenSSL')!;
    openssl.version = '3.0.16';
    expect(checkBinary(file, bytes, rows).join(' ')).toContain('OpenSSL');
  });

  it.each(['SQLite format 3', 'libmpdec', 'Tcl_CreateInterp', 'Tk_MainLoop', 'ncurses 6.4', 'libedit.so', 'xmlSAX2AttributeDecl(%s)'])(
    'flags a new location for %s', marker => {
      expect(checkBinary('added.so', Buffer.from(marker), []).length).toBeGreaterThan(0);
    });

  it('requires the XML parser signature as well as the version digits', () => {
    const rows = nativeRows('darwin-arm64').filter(row => row.name === 'libxml2');
    expect(checkBinary(rows[0].file, Buffer.from('21004'), rows).join(' ')).toContain('libxml2');
  });

  it.each(['| OpenSSL |', '| zlib |', '| libexpat |', 'Mozilla Public License 2.0', 'unmodified',
    'Source Code Form', 'https://mozilla.org/MPL/2.0/', 'https://github.com/certifi/python-certifi'])(
    'rejects omission of %s independently of generated file equality', needle => {
      const text = renderThirdPartyNotices('linux-x64');
      const changed = text.replace(/^.*$/gm, line =>
        line.includes(needle) && (needle.startsWith('|') || /^(certifi is|A copy|The files|This package|Upstream source)/.test(line)) ? '' : line
      );
      expect(validateNotice('linux-x64', changed).length).toBeGreaterThan(0);
    });

  it('requires the exact certifi path, native version and entire LLVM block', () => {
    const text = renderThirdPartyNotices('linux-x64');
    const llvm = fs.readFileSync(path.join(data, 'licenses/llvm-22.1.8-llvm-LICENSE.TXT'), 'utf8');
    for (const target of [llvm, 'lldb/lib/python3.12/site-packages/pip/_vendor/certifi/', '| OpenSSL | 3.0.15 |']) {
      expect(validateNotice('linux-x64', text.replace(target, 'changed')).length).toBeGreaterThan(0);
    }
  });

  it('rejects a one-byte license edit even after regeneration', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'license-'));
    try {
      fs.cpSync(data, dir, { recursive: true });
      expect(checkSources(dir)).toEqual([]);
      const file = path.join(dir, 'licenses/openssl-3.0.15-LICENSE.txt');
      const bytes = fs.readFileSync(file);
      bytes[1] ^= 1;
      fs.writeFileSync(file, bytes);
      expect(renderThirdPartyNotices('linux-x64', dir).includes(bytes.toString())).toBe(true);
      expect(checkSources(dir).join(' ')).toContain('openssl-3.0.15');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports all tables together on a bump', () => {
    const problems = reviewVersions('9.9.9', 'win32-x64').join(' ');
    for (const key of ['nativeRows','OpenSSL','libexpat','Microsoft','PIP_COMPONENTS','certifi','CodeLLDB','LLVM','Python']) {
      expect(problems).toContain(key);
    }
  });

  it('detects extra Python components and changed versions without a download', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pip-'));
    try {
      for (const name of ['wheel','pip','pip/_vendor/newlib','pip/_vendor/requests']) {
        const pkg = path.join(dir, 'lldb/lib/python3.12/site-packages', name);
        fs.mkdirSync(pkg, { recursive: true });
        fs.writeFileSync(path.join(pkg, '__init__.py'), '__version__ = "99.0"');
      }
      const errors = checkPython(dir, 'linux-x64').join(' ');
      for (const key of ['wheel','newlib','requests','99.0','idna']) expect(errors).toContain(key);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
