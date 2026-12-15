import { afterEach, describe, expect, it } from 'vitest';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnCobc } from '../../../src/build/cobc-spawn.js';
import { findCobc, probeCobcVersion } from '../../../src/build/cobc-locator.js';
import { GnuCobolBuilder } from '../../../src/build/gnucobol-builder.js';

describe('compiler command spawning', () => {
  let dir: string | undefined;
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it('preserves native argv and environment without shell interpretation', async () => {
    const args = ['space here', '& (literal)', '"quoted"', '%PATH%', 'trailing\\'];
    const child = spawnCobc(process.execPath, ['-e', 'console.log(JSON.stringify([process.env.COBC_TEST, process.argv.slice(1)]))', ...args], {
      env: { ...process.env, COBC_TEST: 'configured' }, stdio: ['ignore', 'pipe', 'pipe']
    });
    let output = '';
    child.stdout!.on('data', chunk => { output += String(chunk); });
    const code = await new Promise<number | null>((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
    expect(code).toBe(0);
    expect(JSON.parse(output)).toEqual(['configured', args]);
  });

  it('ships compiler spawning without an installed dependency tree', async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'cobc-packaged-'));
    copyFileSync(new URL('../../../dist/build/cobc-spawn.js', import.meta.url), path.join(dir, 'cobc-spawn.js'));
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
    const script = path.join(dir, 'probe.mjs');
    writeFileSync(script, `
      import { spawnCobc } from './cobc-spawn.js';
      const child = spawnCobc(process.execPath, ['-e', 'console.log(process.argv[1])', 'packaged & working'], { stdio: 'inherit' });
      child.on('error', error => { throw error; });
      child.on('close', code => { process.exitCode = code ?? 1; });
    `);
    const child = spawnCobc(process.execPath, [script], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NODE_PATH: '' } });
    let output = '';
    let error = '';
    child.stdout!.on('data', chunk => { output += String(chunk); });
    child.stderr!.on('data', chunk => { error += String(chunk); });
    const code = await new Promise<number | null>((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
    expect(code, error).toBe(0);
    expect(output.trim()).toBe('packaged & working');
  });

  it.skipIf(process.platform !== 'win32').each(['cmd', 'bat'])('discovers and builds through a real .%s wrapper with spaces and metacharacters', async extension => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'cobc wrapper & (x86) test '));
    const cli = path.join(dir, 'compiler.cjs');
    const log = path.join(dir, 'argv.json');
    const fixtures = fileURLToPath(new URL('../../fixtures/cobc/3.2-linux/hello-dw4/', import.meta.url));
    writeFileSync(cli, `
      const fs = require('node:fs');
      const path = require('node:path');
      const args = process.argv.slice(2);
      if (args.includes('--version')) { console.log('cobc (GnuCOBOL) 3.2.0'); process.exit(0); }
      fs.writeFileSync(process.env.COBC_WRAPPER_LOG, JSON.stringify(args));
      if (args.includes('--fail')) { console.error('wrapper compile failed'); process.exit(7); }
      for (const file of ['hello.c', 'hello.c.h', 'hello.c.l.h']) fs.copyFileSync(path.join(process.env.COBC_WRAPPER_FIXTURES, file), file);
      fs.copyFileSync(path.join(process.env.COBC_WRAPPER_FIXTURES, 'hello-dw4.lst'), args[args.indexOf('-t') + 1]);
      if (args.includes('-o')) fs.writeFileSync(args[args.indexOf('-o') + 1], 'test binary');
    `);
    const wrapper = path.join(dir, `cobc.${extension}`);
    writeFileSync(wrapper, `@echo off\r\n"${process.execPath}" "${cli}" %*\r\nexit /b %errorlevel%\r\n`);
    const env = { ...process.env, COBC_PATH: wrapper, COBC_WRAPPER_LOG: log, COBC_WRAPPER_FIXTURES: fixtures };
    const cobc = await findCobc({ env });
    expect(cobc?.path).toBe(wrapper);
    expect(cobc?.version).toBe('3.2.0');
    const sourceDir = path.join(dir, 'source (space) & data');
    mkdirSync(sourceDir);
    const source = path.join(sourceDir, 'hello.cob');
    writeFileSync(source, '       PROGRAM-ID. HELLO.\n');
    // What cmd.exe would act on if the quoting let it through: a quote that could close the
    // argument, a backslash before a quote and at the end, %VAR%, !VAR!, and the operators.
    const flags = [
      '-DVALUE=hello & (world)',
      '-DQUOTED="quoted value"',
      '-DBREAKOUT=" & echo injected & "',
      '-DESCAPED=a\\"b',
      '-DDOUBLED=a\\\\"b\\\\',
      '-DTRAILING=C:\\dir with space\\',
      '-DPERCENT=%PATH%',
      '-DBANG=!PATH!',
      '-DOPERATORS=^&|<>',
      ''
    ];
    const builder = new GnuCobolBuilder({ cobc: cobc!, env });
    const result = await builder.build({ program: source, mode: 'executable', cobcFlags: flags, copybookDirs: [sourceDir] });
    expect(result.success, result.error).toBe(true);
    const received = JSON.parse(readFileSync(log, 'utf8'));
    expect(received).toEqual(result.argv);
    expect(received).toContain(source);
    expect(received).toEqual(expect.arrayContaining(flags));
    const failed = await builder.build({ program: source, mode: 'executable', cobcFlags: ['--fail'] });
    expect(failed.success).toBe(false);
    expect(failed.error).toMatch(/code 7.*wrapper compile failed/s);
    // cmd.exe cannot carry a line break inside an argument, so cross-spawn refuses to start
    // the wrapper. The build answers with that reason instead of throwing.
    const lineBreak = await builder.build({ program: source, mode: 'executable', cobcFlags: ['-DLINES=one\ntwo'] });
    expect(lineBreak.success).toBe(false);
    expect(lineBreak.error).toMatch(/Failed to start cobc.*line breaks/s);
    writeFileSync(wrapper, '@exit /b 9\r\n');
    expect(await probeCobcVersion(wrapper)).toBeNull();
  });
});
