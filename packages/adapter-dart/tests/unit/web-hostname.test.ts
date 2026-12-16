/**
 * A Flutter web session serves the app, its Dart source and the dwds endpoints. The Flutter tool
 * binds those to every interface unless it is given a host (issue #1391), so the adapter gives it
 * one on every `flutter run`, and only a host named in the launch replaces it.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { GenericAttachConfig, GenericLaunchConfig } from '@debugmcp/shared';
import { createMockAdapterDependencies } from '../../../../tests/test-utils/helpers/adapter-dependencies.js';
import { DartDebugAdapter } from '../../src/dart-debug-adapter.js';

const LOOPBACK = '--web-hostname=localhost';
let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-dart-web-host-'));
  fs.writeFileSync(path.join(dir, 'pubspec.yaml'), 'name: p\ndependencies:\n  flutter:\n    sdk: flutter\n');
  for (const file of ['lib/main.dart', 'test/widget_test.dart']) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), 'void main() {}\n');
  }
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function adapter(): DartDebugAdapter {
  return new DartDebugAdapter(createMockAdapterDependencies(), {
    platform: 'linux',
    nodeExe: '/usr/bin/node',
    bridgePath: '/bridge.js',
    locate: () => ({ dartExe: '/flutter/bin/dart', dartSdkRoot: '/flutter/bin/cache/dart-sdk', dartSource: 'env:DART_SDK', flutterRoot: '/flutter', flutterExe: '/flutter/bin/flutter', flutterSource: 'env:FLUTTER_ROOT', warnings: [] }),
  });
}

async function launch(extra: Record<string, unknown> = {}, program = 'lib/main.dart') {
  const a = adapter();
  const out = await a.transformLaunchConfig({ program: path.join(dir, program), cwd: dir, ...extra } as unknown as GenericLaunchConfig);
  return { toolArgs: out.toolArgs as string[] | undefined, notes: a.consumeLaunchConfigDiagnostics() };
}

describe('flutter run is given a loopback web host (issue #1391)', () => {
  it.each(['chrome', 'edge', 'web-server'])('for the %s device', async (deviceId) => {
    expect((await launch({ deviceId })).toolArgs).toEqual(['-d', deviceId, LOOPBACK]);
  });

  it('when no device is named, because the tool may pick a browser itself', async () => {
    expect((await launch()).toolArgs).toEqual([LOOPBACK]);
  });

  it('when the device comes through toolArgs, or as a prefix the tool completes', async () => {
    expect((await launch({ toolArgs: ['-d', 'chrome'] })).toolArgs).toEqual([LOOPBACK, '-d', 'chrome']);
    expect((await launch({ deviceId: 'chr' })).toolArgs).toEqual(['-d', 'chr', LOOPBACK]);
  });

  it.each([
    ['one token', ['--web-hostname=any']],
    ['two tokens', ['--web-hostname', '0.0.0.0']],
  ])("not when the caller's toolArgs carry a host (%s)", async (_form, toolArgs) => {
    expect((await launch({ deviceId: 'chrome', toolArgs })).toolArgs).toEqual(['-d', 'chrome', ...toolArgs]);
  });

  it('not for flutter test, which has no such option and serves on loopback already', async () => {
    expect((await launch({}, 'test/widget_test.dart')).toolArgs).toBeUndefined();
  });

  it('not for the dart runner', async () => {
    expect((await launch({ runner: 'dart' })).toolArgs).toBeUndefined();
  });

  it('not on attach: flutter attach has no such option', async () => {
    const out = await adapter().transformAttachConfig({ request: 'attach', __attachMode: true, cwd: dir, vmServiceUri: 'ws://127.0.0.1:1/ws', deviceId: 'chrome' } as unknown as GenericAttachConfig);
    expect(out.toolArgs).toEqual(['-d', 'chrome']);
  });

  describe("a host in the project's web_dev_config.yaml", () => {
    const write = (text: string, where = '.') => fs.writeFileSync(path.join(dir, where, 'web_dev_config.yaml'), text);
    const noteOf = (notes: readonly { key: string; message: string }[]) => notes.find((n) => n.key === 'webHostname')?.message;

    // The option beats the file in the Flutter tool. No spelling of the file may open the servers:
    // only the launch does that, so nothing here depends on how the YAML is read.
    it.each([
      ['block form', 'server:\n  host: any\n  port: 8080\n'],
      ['flow form', 'server: {host: "0.0.0.0"}\n'],
      ['quoted keys', '"server":\n  "host": any\n'],
      ['a line inside a quoted value', 'server:\n  base-href: "\n  host: any\n  "\n'],
      ['a line inside a flow list', 'server:\n  headers: [\n  host: any\n  ]\n'],
    ])('is overridden, and the answer says so and how to use it: %s', async (_form, text) => {
      write(text);
      const { toolArgs, notes } = await launch({ deviceId: 'chrome' });
      expect(toolArgs).toEqual(['-d', 'chrome', LOOPBACK]);
      expect(noteOf(notes)).toMatch(/web_dev_config\.yaml.*toolArgs/);
    });

    // `flutter run` moves to the nearest directory with a pubspec.yaml before it reads the file, and
    // the server's default cwd is the program's own directory (lib/).
    it('is looked for where the tool reads it: at the project root above cwd', async () => {
      const cwd = path.join(dir, 'lib');
      write('server:\n  host: any\n', 'lib');
      expect(noteOf((await launch({ cwd })).notes)).toBeUndefined();
      write('server:\n  host: any\n');
      expect(noteOf((await launch({ cwd })).notes)).toBeDefined();
    });

    it('is not mentioned when there is none, when it is a comment, or when the launch names one', async () => {
      write('server:\n  # host: any\n  port: 8080\n');
      expect(noteOf((await launch()).notes)).toBeUndefined();
      write('server:\n  host: any\n');
      expect(noteOf((await launch({ toolArgs: ['--web-hostname=any'] })).notes)).toBeUndefined();
    });

    it('does not matter when the file cannot be read', async () => {
      fs.mkdirSync(path.join(dir, 'web_dev_config.yaml'));
      expect((await launch()).toolArgs).toEqual([LOOPBACK]);
    });
  });
});
