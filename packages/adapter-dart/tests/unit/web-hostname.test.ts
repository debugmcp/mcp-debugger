/**
 * A Flutter web session serves the app, its Dart source and the dwds endpoints. The Flutter tool
 * binds those to every interface unless it is given a host (issue #1391), so the adapter gives it
 * one on every `flutter run`, and leaves a host the user chose alone.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { GenericAttachConfig, GenericLaunchConfig } from '@debugmcp/shared';
import { createMockAdapterDependencies } from '../../../../tests/test-utils/helpers/adapter-dependencies.js';
import { DartDebugAdapter } from '../../src/dart-debug-adapter.js';
import { configuredWebHost } from '../../src/utils/web-hostname.js';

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

  it("leaves the project's own web_dev_config.yaml host alone and says which host is used", async () => {
    fs.writeFileSync(path.join(dir, 'web_dev_config.yaml'), 'server:\n  host: "0.0.0.0"\n  port: 8080\n');
    const { toolArgs, notes } = await launch({ deviceId: 'chrome' });
    expect(toolArgs).toEqual(['-d', 'chrome']);
    expect(notes.find((n) => n.key === 'webHostname')?.message).toMatch(/web_dev_config\.yaml.*0\.0\.0\.0/);
  });

  // `flutter run` moves to the nearest directory with a pubspec.yaml before it reads the file, and
  // the server's default cwd is the program's own directory (lib/).
  it('reads web_dev_config.yaml where the tool does: at the project root above cwd', async () => {
    fs.writeFileSync(path.join(dir, 'web_dev_config.yaml'), 'server:\n  host: my.test\n');
    expect((await launch({ deviceId: 'chrome', cwd: path.join(dir, 'lib') })).toolArgs).toEqual(['-d', 'chrome']);
    expect((await launch({ deviceId: 'chrome', cwd: path.join(dir, 'lib'), runner: 'flutter' })).toolArgs).toEqual(['-d', 'chrome']);
  });

  it('does not take a host from a web_dev_config.yaml the tool never reads', async () => {
    fs.writeFileSync(path.join(dir, 'lib', 'web_dev_config.yaml'), 'server:\n  host: any\n');
    expect((await launch({ deviceId: 'chrome', cwd: path.join(dir, 'lib') })).toolArgs).toContain(LOOPBACK);
  });

  it('says so when it overrides a host that it could not read', async () => {
    const file = path.join(dir, 'web_dev_config.yaml');
    fs.writeFileSync(file, 'server: {host: "192.168.1.10"}\n');
    const { toolArgs, notes } = await launch({ deviceId: 'chrome' });
    expect(toolArgs).toContain(LOOPBACK);
    expect(notes.find((n) => n.key === 'webHostname')?.message).toMatch(/web_dev_config\.yaml.*toolArgs/);
    fs.writeFileSync(file, 'server:\n  # host: any\n  port: 8080\n');
    expect((await launch({ deviceId: 'chrome' })).notes.map((n) => n.key)).not.toContain('webHostname');
  });

  it('still applies when web_dev_config.yaml names no host, or cannot be read', async () => {
    const file = path.join(dir, 'web_dev_config.yaml');
    fs.writeFileSync(file, 'server:\n  port: 8080\n');
    expect((await launch({ deviceId: 'chrome' })).toolArgs).toContain(LOOPBACK);
    fs.rmSync(file);
    fs.mkdirSync(file);
    expect((await launch({ deviceId: 'chrome' })).toolArgs).toContain(LOOPBACK);
  });
});

describe('configuredWebHost', () => {
  it.each([
    ['plain', 'server:\n  host: any\n', 'any'],
    ['after other keys, with comments', '# dev\nserver: # here\n  port: 80\n  # host: old\n  host: my.test # lan\n', 'my.test'],
    ['single quotes and CRLF', "server:\r\n    host: 'my.test'\r\n", 'my.test'],
    ['after a list at the same depth', 'server:\n  headers:\n  - name: a\n    value: b\n  host: my.test\n', 'my.test'],
  ])('reads server.host: %s', (_name, text, host) => {
    expect(configuredWebHost(text)).toBe(host);
  });

  // Flutter reads an absent or null host as "any", so these must not count as the user's choice.
  it.each([
    ['empty file', ''],
    ['no host', 'server:\n  port: 8080\n'],
    ['a commented host', 'server:\n  # host: any\n  port: 1\n'],
    ['an empty host', 'server:\n  host:\n'],
    ['an empty host with a comment', 'server:\n  host: # later\n'],
    ['a null host', 'server:\n  host: null\n'],
    ['a tilde host', 'server:\n  host: ~\n'],
    ['a host nested under another key', 'server:\n  https:\n    host: a\n'],
    ['a block scalar', 'server:\n  host: |\n    any\n'],
    ['a tagged null', 'server:\n  host: !!null x\n'],
    ['a line inside a quoted value', 'server:\n  base-href: "\n  host: a"\n'],
    ['a host outside server', 'other:\n  host: a\nserver:\n  port: 1\n'],
    ['a host after server ends', 'server:\n  port: 1\nother:\n  host: a\n'],
  ])('finds none in %s', (_name, text) => {
    expect(configuredWebHost(text)).toBeUndefined();
  });
});
