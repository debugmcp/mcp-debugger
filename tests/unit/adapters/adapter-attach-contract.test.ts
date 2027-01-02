/**
 * Attach-addressing contract test (issue #903).
 *
 * Eleven adapter factories declare, on `getMetadata().modes`, how their attach works
 * (`attach`) and what an `attach_to_process` request may address (`attachBy`, with
 * `attachHints` for the forms it lacks). The core refuses the rest by name before any
 * session state changes (`classifyAttachAddressing`), so the table below is user-visible
 * behaviour: a language starting or stopping to accept a form should require editing this
 * table on purpose, not pass silently — the same reasoning as `adapter-policy-contract.test.ts`.
 *
 * These assertions run against the REAL factories (the `@debugmcp/adapter-*` vitest
 * aliases), plus the loader's static known-adapters list, which mirrors the declarations
 * for `list_supported_languages` before a factory is loaded and must agree with them.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { AdapterModes, AttachAddressing, AttachMechanism, GenericAttachConfig, IAdapterFactory } from '@debugmcp/shared';
import { MockAdapterFactory } from '@debugmcp/adapter-mock';
import { PythonAdapterFactory } from '@debugmcp/adapter-python';
import { RubyAdapterFactory } from '@debugmcp/adapter-ruby';
import { createMockAdapterDependencies } from '../../test-utils/helpers/adapter-dependencies.js';
import { JavascriptAdapterFactory, JavascriptDebugAdapter } from '@debugmcp/adapter-javascript';
import { RustAdapterFactory } from '@debugmcp/adapter-rust';
import { GoAdapterFactory } from '@debugmcp/adapter-go';
import { JavaAdapterFactory } from '@debugmcp/adapter-java';
import { DotnetAdapterFactory } from '@debugmcp/adapter-dotnet';
import { CppAdapterFactory } from '@debugmcp/adapter-cpp';
import { CobolAdapterFactory } from '@debugmcp/adapter-cobol';
import { DartAdapterFactory } from '@debugmcp/adapter-dart';
import { AdapterLoader } from '../../../src/adapters/adapter-loader.js';

interface PinnedAttach {
  attachAliases?: AdapterModes['attachAliases'];
  attach: AttachMechanism;
  attachBy: readonly AttachAddressing[] | undefined;
  /** adapterConfig keys whose commands choose the attach target themselves (#1654); undefined means none. */
  targetCommandKeys?: readonly string[];
  /** Which hints the declaration carries; a form the adapter lacks needs one. */
  hints: readonly ('processId' | 'port')[];
  /** The test-runner presets `start_debugging { testRunner }` accepts (issue #985); undefined means none. */
  testRunners: readonly string[] | undefined;
}

/**
 * What each language declares today. `attach: 'none'` languages declare no `attachBy`;
 * every other language names every form it accepts, and carries a hint for each of the
 * two top-level forms it does not accept, so the refusal can say what to do instead.
 */
const PINNED: Record<string, PinnedAttach> = {
  python: { attach: 'direct-connect', attachBy: ['port'], hints: ['processId'], testRunners: ['pytest'] },
  ruby: { attach: 'direct-connect', attachBy: ['port'], hints: ['processId'], testRunners: undefined },
  javascript: { attachAliases: { address: 'host', attachSimplePort: 'port', websocketAddress: 'uri' }, attach: 'spawn', attachBy: ['processId', 'port', 'adapterConfig'], hints: [], testRunners: undefined },
  java: { attach: 'spawn', attachBy: ['port'], attachAliases: { hostName: 'host' }, hints: ['processId'], testRunners: undefined },
  dotnet: { attach: 'spawn', attachBy: ['processId'], hints: ['port'], testRunners: undefined },
  cpp: { attachAliases: { pid: 'processId' }, attach: 'spawn', attachBy: ['processId'], targetCommandKeys: ['processCreateCommands'], hints: ['port'], testRunners: undefined },
  cobol: { attachAliases: { pid: 'processId' }, attach: 'spawn', attachBy: ['processId'], targetCommandKeys: ['processCreateCommands'], hints: ['port'], testRunners: undefined },
  dart: { attachAliases: { vmServiceUri: 'uri', vmServiceInfoFile: 'opaque', deviceId: 'discovery' }, attach: 'spawn', attachBy: ['port', 'adapterConfig'], hints: ['processId'], testRunners: undefined },
  go: { attach: 'spawn', attachBy: ['processId'], hints: ['port'], testRunners: undefined },
  rust: { attach: 'none', attachBy: undefined, hints: [], testRunners: undefined },
  mock: { attach: 'none', attachBy: undefined, hints: [], testRunners: undefined }
};

const FACTORIES: Record<string, () => IAdapterFactory> = {
  python: () => new PythonAdapterFactory(),
  ruby: () => new RubyAdapterFactory(),
  javascript: () => new JavascriptAdapterFactory(),
  java: () => new JavaAdapterFactory(),
  dotnet: () => new DotnetAdapterFactory(),
  cpp: () => new CppAdapterFactory(),
  cobol: () => new CobolAdapterFactory(),
  dart: () => new DartAdapterFactory(),
  go: () => new GoAdapterFactory(),
  rust: () => new RustAdapterFactory(),
  mock: () => new MockAdapterFactory()
};

const LANGUAGES = Object.keys(PINNED);

/** The languages whose package depends on the shared CodeLLDB package (issue #1654), read from package.json. */
const CODELLDB_LANGUAGES = new Set(LANGUAGES.filter((language) => {
  const manifest = path.resolve(__dirname, '../../../packages', `adapter-${language}`, 'package.json');
  if (!fs.existsSync(manifest)) return false;
  const { dependencies = {} } = JSON.parse(fs.readFileSync(manifest, 'utf8')) as { dependencies?: Record<string, string> };
  return '@debugmcp/codelldb-common' in dependencies;
}));

/** Whether the language's attach transform hands `key` to the engine unchanged, beside a PID. */
async function forwardedByAttachTransform(language: string, key: string): Promise<boolean> {
  const adapter = FACTORIES[language]().createAdapter(createMockAdapterDependencies());
  if (typeof adapter.transformAttachConfig !== 'function') return false;
  const commands = ['gdb-remote 127.0.0.1:1234'];
  // COBOL's transform builds a symbol manifest without manifestDirs; a directory keeps it quiet.
  const config = { request: 'attach', processId: 42, [key]: commands, manifestDirs: ['.'] } as unknown as GenericAttachConfig;
  const transformed = await adapter.transformAttachConfig(config) as Record<string, unknown>;
  return JSON.stringify(transformed[key]) === JSON.stringify(commands);
}

function modesOf(language: string): AdapterModes | undefined {
  return FACTORIES[language]().getMetadata().modes;
}

describe('attach-addressing contract (issue #903)', () => {
  it('pins every known language and nothing else', () => {
    expect(Object.keys(FACTORIES).sort()).toEqual(LANGUAGES.slice().sort());
  });

  it('shares the JavaScript launch keys with the adapter (#1659)', () => {
    const adapter = new JavascriptDebugAdapter(createMockAdapterDependencies());
    expect(modesOf('javascript')?.launchKeys).toBe(adapter.supportedLaunchKeys);
  });

  describe.each(LANGUAGES)('%s', (language) => {
    const pinned = PINNED[language];

    it('declares the pinned attach mechanism and addressing forms', () => {
      const modes = modesOf(language);
      expect(modes?.attach).toBe(pinned.attach);
      expect(modes?.attachBy).toEqual(pinned.attachBy);
      expect(modes?.attachAliases).toEqual(pinned.attachAliases);
      expect(modes?.attachTargetCommandKeys).toEqual(pinned.targetCommandKeys);
    });

    // Issue #1654: a key that can choose the target is one the attach transform
    // forwards to the engine, under the same name, and never a target alias.
    it('declares only target-command keys its attach transform forwards', async () => {
      const modes = modesOf(language);
      const keys = modes?.attachTargetCommandKeys ?? [];
      for (const key of keys) {
        expect(await forwardedByAttachTransform(language, key), key).toBe(true);
        expect(Object.keys(modes?.attachAliases ?? {}), key).not.toContain(key);
      }
    });

    // And the other way, for the adapters on the shared CodeLLDB engine, which
    // runs processCreateCommands instead of attaching to the PID (measured):
    // one whose attach transform forwards the key must declare it. Read off the
    // package's dependency and the transform's output, not a list kept here.
    it('declares processCreateCommands when it forwards it to CodeLLDB', async () => {
      const modes = modesOf(language);
      if (!CODELLDB_LANGUAGES.has(language) || modes?.attach === 'none') return;
      const forwards = await forwardedByAttachTransform(language, 'processCreateCommands');
      expect(forwards).toBe(true);
      expect(modes?.attachTargetCommandKeys ?? []).toContain('processCreateCommands');
    });

    it('declares exactly the target commands forwarded on launch to CodeLLDB', async () => {
      const declared = modesOf(language)?.launchTargetCommandKeys ?? [];
      const family = ['processCreateCommands', 'targetCreateCommands'];
      const keys = new Set([...declared, ...(CODELLDB_LANGUAGES.has(language) ? family : [])]);
      for (const key of keys) {
        const adapter = FACTORIES[language]().createAdapter(createMockAdapterDependencies());
        const config = { program: path.resolve(__dirname, '../../../package.json'), manifestDirs: ['.'], [key]: ['first', 'second'] };
        const transformed = await adapter.transformLaunchConfig(config);
        if (declared.includes(key)) {
          expect(family).toContain(key);
          expect(transformed[key]).toEqual(config[key]);
        } else {
          expect.soft(transformed, key).not.toHaveProperty(key);
        }
      }
    });

    // Issue #985: the runners a `start_debugging { testRunner }` preset may name,
    // refused by the core before any state changes when undeclared.
    it('declares the pinned test-runner presets', () => {
      expect(modesOf(language)?.testRunners).toEqual(pinned.testRunners);
    });

    it('declares attachBy exactly when attach is implemented', () => {
      const modes = modesOf(language);
      if (modes?.attach === 'none') {
        expect(modes.attachBy).toBeUndefined();
        expect(modes.attachHints).toBeUndefined();
      } else {
        expect(Array.isArray(modes?.attachBy)).toBe(true);
        expect(modes!.attachBy!.length).toBeGreaterThan(0);
        expect(new Set(modes!.attachBy).size).toBe(modes!.attachBy!.length);
      }
    });

    it('carries a remedy for each top-level form it does not accept', () => {
      const modes = modesOf(language);
      const hints = modes?.attachHints ?? {};
      if (language === 'go') expect(hints.port).toMatch(/not supported yet.*#1537/);
      expect(Object.keys(hints).sort()).toEqual(pinned.hints.slice().sort());
      for (const form of ['processId', 'port'] as const) {
        if (modes?.attach !== 'none' && !modes?.attachBy?.includes(form)) {
          expect(typeof hints[form]).toBe('string');
          expect(hints[form]!.length).toBeGreaterThan(20);
        }
      }
    });
  });

  it("mirrors the factories in the loader's known-adapters list", async () => {
    // Nothing is installed from the loader's point of view here; the static
    // declarations are what list_supported_languages shows before a load.
    const loader = new AdapterLoader(undefined, undefined, {
      isInstalled: async () => false
    });
    const known = await loader.listAvailableAdapters();
    expect(known.map((entry) => entry.name).sort()).toEqual(LANGUAGES.slice().sort());
    for (const entry of known) {
      const modes = modesOf(entry.name);
      expect(entry.attach, entry.name).toBe(modes?.attach);
      expect(entry.attachBy, entry.name).toEqual(modes?.attachBy);
      expect(entry.testRunners, entry.name).toEqual(modes?.testRunners);
    }
  });
});
