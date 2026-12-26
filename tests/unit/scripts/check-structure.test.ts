/**
 * The structure check, on a miniature repository that mirrors the real anchors: the policy
 * contract with its descriptor getters, engine policies behind a registry, core code that reads
 * them, and an ESLint config that runs the real language-branch rule.
 *
 * The contract probes of the reviews are here: their false alarms must stay green, their blind
 * spots must be counted. So are the third review's ways of silencing the comment policy from
 * inside a source file, each of which must now fail the check.
 */
import { afterAll, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import {
  BASELINE_FILE,
  compareItems,
  measure,
  parseBaseline,
  run,
  StructureError
} from '../../../scripts/check-structure.mjs';
import type { Measurement, MeasureId } from '../../../scripts/check-structure.mjs';

// ---------------------------------------------------------------------------
// The fixture
// ---------------------------------------------------------------------------

const REPO = fileURLToPath(new URL('../../..', import.meta.url));

const BASE: Record<string, string> = {
  // A lint script of the shape the check reads, pinning the root configuration.
  'package.json': JSON.stringify({ type: 'module', scripts: { lint: 'eslint --config eslint.config.js "src/**/*.ts" "packages/*/src/**/*.ts"' } }),
  // The repo's language rule and parser, wired the way eslint.config.js wires them.
  'eslint.config.js': `import { createRequire } from 'module';
import structure from ${JSON.stringify(pathToFileURL(path.join(REPO, 'scripts/eslint-plugin-structure.mjs')).href)};
const tseslint = createRequire(${JSON.stringify(path.join(REPO, 'package.json'))})('typescript-eslint');
export const languageBranchExempt = [
  'packages/shared/src/interfaces/adapter-policy-java.ts',
  'packages/shared/src/interfaces/adapter-policy-map.ts',
  'packages/shared/src/interfaces/adapter-policy-mock.ts',
  'packages/shared/src/interfaces/adapter-policy-python.ts',
  'packages/shared/src/interfaces/adapter-policy-ruby.ts',
  'packages/shared/src/interfaces/common-policy-shared.ts'
];
export default [
  { ignores: ['**/*.d.ts'] },
  {
    files: ['src/**/*.ts', 'packages/shared/src/**/*.ts'],
    ignores: languageBranchExempt,
    languageOptions: { parser: tseslint.parser, parserOptions: { project: './tsconfig.typecheck.json', tsconfigRootDir: import.meta.dirname } },
    linterOptions: { reportUnusedDisableDirectives: 'error' },
    plugins: { structure },
    rules: { 'structure/language-branch': ['error', { enumFile: import.meta.dirname + '/packages/shared/src/models/index.ts', enumName: 'DebugLanguage' }] }
  }
];
`,
  'tsconfig.typecheck.json': JSON.stringify({
    compilerOptions: {
      strict: true,
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'Bundler',
      lib: ['ES2022'],
      types: [],
      noEmit: true,
      skipLibCheck: true,
      paths: { '@debugmcp/*': ['./packages/*/src/index.ts'] }
    },
    include: ['src/**/*', 'packages/*/src/**/*']
  }),
  'src/globals.d.ts': 'declare const process: { readonly platform: string };\n',

  'packages/shared/src/index.ts': `export { DebugLanguage } from './models/index.js';
export type { AdapterPolicy } from './interfaces/adapter-policy.js';
export type { DapClientBehavior } from './interfaces/dap-client-behavior.js';
export { getPolicyForLanguage } from './interfaces/adapter-policy-map.js';
`,
  'packages/shared/src/models/index.ts': `export enum DebugLanguage { PYTHON = 'python', RUBY = 'ruby', JAVA = 'java', MOCK = 'mock' }
`,
  'packages/shared/src/interfaces/dap-client-behavior.ts': `export interface DapClientBehavior {
  mirrorBreakpoints?: boolean;
  childTimeout?: number;
}
`,
  'packages/shared/src/interfaces/adapter-policy.ts': `import type { DapClientBehavior } from './dap-client-behavior.js';
export interface AdapterPolicy {
  name: string;
  supportsFunctionBreakpoints?: boolean;
  quirk?(): string;
  describe(): { type: string; extra?: boolean };
  format(text: string): { short?: string };
  getInitBehavior(): { deferConfig?: boolean; stopOnEntry?: boolean; filters?: { all?: string[] } };
  getClientBehavior(): DapClientBehavior;
}
export const DefaultAdapterPolicy: AdapterPolicy = {
  name: 'default',
  describe: () => ({ type: 'default' }),
  format: () => ({}),
  getInitBehavior: () => ({}),
  getClientBehavior: () => ({})
};
`,
  'packages/shared/src/interfaces/common-policy-shared.ts': `import type { DapClientBehavior } from './dap-client-behavior.js';
export function sharedClient(): DapClientBehavior {
  return { childTimeout: 5000, mirrorBreakpoints: false };
}
`,
  'packages/shared/src/interfaces/adapter-policy-python.ts': `import type { AdapterPolicy } from './adapter-policy.js';
import { sharedClient } from './common-policy-shared.js';
export const PythonAdapterPolicy = {
  name: 'python',
  supportsFunctionBreakpoints: true,
  describe: () => ({ type: 'debugpy' }),
  format: (text: string) => ({ short: text }),
  getInitBehavior: () => ({ deferConfig: false, stopOnEntry: false }),
  getClientBehavior: sharedClient
} satisfies AdapterPolicy;
`,
  'packages/shared/src/interfaces/adapter-policy-ruby.ts': `import type { AdapterPolicy } from './adapter-policy.js';
import { sharedClient } from './common-policy-shared.js';
export const RubyAdapterPolicy = {
  name: 'ruby',
  supportsFunctionBreakpoints: false,
  describe: () => ({ type: 'rdbg' }),
  format: () => ({}),
  getInitBehavior: () => ({ stopOnEntry: false }),
  getClientBehavior: () => sharedClient()
} satisfies AdapterPolicy;
`,
  'packages/shared/src/interfaces/adapter-policy-java.ts': `import type { AdapterPolicy } from './adapter-policy.js';
export const JavaAdapterPolicy = {
  name: 'java',
  supportsFunctionBreakpoints: true,
  quirk: () => 'jdwp',
  describe: () => ({ type: 'jdi' }),
  format: () => ({}),
  getInitBehavior: () => ({ deferConfig: true, filters: { all: ['uncaught'] } }),
  getClientBehavior: () => ({ mirrorBreakpoints: true })
} satisfies AdapterPolicy;
`,
  'packages/shared/src/interfaces/adapter-policy-mock.ts': `import type { AdapterPolicy } from './adapter-policy.js';
export const MockAdapterPolicy = {
  name: 'mock',
  quirk: () => 'mock',
  describe: () => ({ type: 'mock', extra: true }),
  format: () => ({}),
  getInitBehavior: () => ({ deferConfig: true }),
  getClientBehavior: () => ({ mirrorBreakpoints: true })
} satisfies AdapterPolicy;
`,
  'packages/shared/src/interfaces/adapter-policy-map.ts': `import type { AdapterPolicy } from './adapter-policy.js';
import { DefaultAdapterPolicy } from './adapter-policy.js';
import { PythonAdapterPolicy } from './adapter-policy-python.js';
import { RubyAdapterPolicy } from './adapter-policy-ruby.js';
import { JavaAdapterPolicy } from './adapter-policy-java.js';
import { MockAdapterPolicy } from './adapter-policy-mock.js';
import { DebugLanguage } from '../models/index.js';
export function getPolicyForLanguage(language: string): AdapterPolicy {
  switch (language) {
    case DebugLanguage.PYTHON: return PythonAdapterPolicy;
    case DebugLanguage.RUBY: return RubyAdapterPolicy;
    case DebugLanguage.JAVA: return JavaAdapterPolicy;
    case DebugLanguage.MOCK: return MockAdapterPolicy;
    default: return DefaultAdapterPolicy;
  }
}
`,
  'src/server/reads.ts': `import type { AdapterPolicy } from '@debugmcp/shared';
export function gates(policy: AdapterPolicy): string[] {
  const out: string[] = [];
  if (policy.supportsFunctionBreakpoints === false) out.push('function breakpoints refused');
  const init = policy.getInitBehavior();
  if (init.deferConfig) out.push('defer');
  if (typeof init.stopOnEntry === 'boolean') out.push('entry');
  if (policy.getClientBehavior().mirrorBreakpoints) out.push('mirror');
  if (policy.describe().extra) out.push('extra');
  return out;
}
`
};

type Edit = Record<string, string | null | ((text: string) => string)>;

/** Replace one occurrence, failing loudly when the fixture no longer has the text. */
function swap(from: string, to: string): (text: string) => string {
  return text => {
    if (!text.includes(from)) throw new Error(`fixture edit: '${from}' not found`);
    return text.replace(from, to);
  };
}

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function write(root: string, edit: Edit): void {
  for (const [file, change] of Object.entries(edit)) {
    const target = path.join(root, file);
    if (change === null) {
      fs.rmSync(target, { force: true });
      continue;
    }
    const before = fs.existsSync(target) ? fs.readFileSync(target, 'utf-8') : '';
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof change === 'function' ? change(before) : change);
  }
}

function tree(...edits: Edit[]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'check-structure-'));
  roots.push(root);
  fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
  write(root, BASE);
  for (const edit of edits) write(root, edit);
  return root;
}

async function measured(...edits: Edit[]): Promise<Measurement> {
  return measure(tree(...edits));
}

function keys(m: Measurement, id: MeasureId): string[] {
  return m.items[id].map(entry => entry.key).sort();
}

/** A baseline recorded on the fixture, then the edit, then the check. */
async function recordedThen(edit: Edit, argv: string[] = []) {
  const root = tree();
  const init = await run(root, ['--init']);
  expect(init.code, init.stderr).toBe(0);
  write(root, edit);
  return { root, result: await run(root, argv) };
}

const CONTRACT = 'packages/shared/src/interfaces/adapter-policy.ts';
const java = 'packages/shared/src/interfaces/adapter-policy-java.ts';
const ruby = 'packages/shared/src/interfaces/adapter-policy-ruby.ts';
const python = 'packages/shared/src/interfaces/adapter-policy-python.ts';
const mock = 'packages/shared/src/interfaces/adapter-policy-mock.ts';

const BASE_MEMBERS = [
  'describe', 'describe().extra', 'format', 'getClientBehavior', 'getClientBehavior().childTimeout',
  'getClientBehavior().mirrorBreakpoints', 'getInitBehavior', 'getInitBehavior().deferConfig',
  'getInitBehavior().filters', 'getInitBehavior().stopOnEntry', 'name', 'quirk', 'supportsFunctionBreakpoints'
];
const BASE_ONE_ADAPTER = [
  'getClientBehavior().mirrorBreakpoints [java]', 'getInitBehavior().deferConfig [java]',
  'getInitBehavior().filters [java]', 'quirk [java]'
];

/** A new optional member, set by the engines given. */
function newMember(...policies: string[]): Edit {
  const edit: Edit = { [CONTRACT]: swap('  quirk?(): string;', '  quirk?(): string;\n  newQuirk?(): string;') };
  for (const file of policies) edit[file] = swap('  describe:', "  newQuirk: () => 'new',\n  describe:");
  return edit;
}

// ---------------------------------------------------------------------------
// The contract and its one-adapter members
// ---------------------------------------------------------------------------

describe('AdapterPolicy members and their users', () => {
  it('reads the contract from the checker and the users from the real policy objects', async () => {
    const m = await measured();
    expect(keys(m, 'policyMembers')).toEqual(BASE_MEMBERS);
    expect(keys(m, 'oneAdapterMembers')).toEqual(BASE_ONE_ADAPTER);
    expect(m.contract.engines).toEqual(['python', 'ruby', 'java']);
    // ruby's supportsFunctionBreakpoints: false counts: the core reads it with === false.
    expect(m.contract.usersOf.get('supportsFunctionBreakpoints')).toEqual(['python', 'ruby', 'java']);
    // python's deferConfig: false does not: the core only tests its truth.
    expect(m.contract.usersOf.get('getInitBehavior().deferConfig')).toEqual(['java']);
    // stopOnEntry: false counts for both: the core reads it with typeof.
    expect(m.contract.usersOf.get('getInitBehavior().stopOnEntry')).toEqual(['python', 'ruby']);
    // the mock's describe().extra is not an engine's use.
    expect(m.contract.usersOf.get('describe().extra')).toEqual([]);
    expect(m.contract.falseIsAbsent).toEqual(expect.arrayContaining(['getInitBehavior().deferConfig', 'getClientBehavior().mirrorBreakpoints']));
  });

  it.each<[string, Edit]>([
    ['an unrelated module declaring its own DapClientBehavior', {
      'packages/shared/src/interfaces/documentation-example.ts': 'export interface DapClientBehavior { documentationExample?: string }\n'
    }],
    ['the descriptor interface extending an empty base', {
      'packages/shared/src/interfaces/dap-client-behavior.ts': swap('export interface DapClientBehavior {',
        'interface EmptyBase {}\nexport interface DapClientBehavior extends EmptyBase {')
    }],
    ['false written as !true', { [python]: swap('deferConfig: false', 'deferConfig: !true') }],
    ['a three-way switch flipped from false to true', { [ruby]: swap('getInitBehavior: () => ({ stopOnEntry: false })', 'getInitBehavior: () => ({ stopOnEntry: true })') }],
    ['satisfies (AdapterPolicy) in parentheses', { [java]: swap('} satisfies AdapterPolicy;', '} satisfies (AdapterPolicy);') }],
    ['a descriptor moved into a spread helper', {
      [java]: text => swap("  getInitBehavior: () => ({ deferConfig: true, filters: { all: ['uncaught'] } }),\n", '  ...javaInit,\n')(text)
        .replace('export const JavaAdapterPolicy', "const javaInit = { getInitBehavior: () => ({ deferConfig: true, filters: { all: ['uncaught'] } }) };\nexport const JavaAdapterPolicy")
    }],
    ['comments and formatting in a policy', { [java]: swap('  quirk: () => \'jdwp\',', '  // a comment\n  quirk:\n    () =>\n      \'jdwp\',') }]
  ])('a false alarm stays green: %s', async (_name, edit) => {
    const m = await measured(edit);
    expect(keys(m, 'policyMembers')).toEqual(BASE_MEMBERS);
    expect(keys(m, 'oneAdapterMembers')).toEqual(BASE_ONE_ADAPTER);
  });

  it('counts a switch one engine enables through a spread helper', async () => {
    const m = await measured({
      [python]: text => swap("  describe: () => ({ type: 'debugpy' }),\n", '  ...pythonDescribe,\n')(text)
        .replace('export const PythonAdapterPolicy', "const pythonDescribe = { describe: () => ({ type: 'debugpy', extra: true }) };\nexport const PythonAdapterPolicy")
    });
    expect(keys(m, 'oneAdapterMembers')).toEqual([...BASE_ONE_ADAPTER, 'describe().extra [python]'].sort());
  });

  it('counts an optional field added to a returned object that also has a required one', async () => {
    const m = await measured({
      [CONTRACT]: swap('describe(): { type: string; extra?: boolean };', 'describe(): { type: string; extra?: boolean; newQuirk?: boolean };'),
      [java]: swap("describe: () => ({ type: 'jdi' }),", "describe: () => ({ type: 'jdi', newQuirk: true }),")
    });
    expect(keys(m, 'policyMembers')).toContain('describe().newQuirk');
    expect(keys(m, 'oneAdapterMembers')).toContain('describe().newQuirk [java]');
  });

  it('counts the optional fields of an object-valued member, in whichever union variant declares them', async () => {
    const add = (value: string) => swap('  describe:', `  delivery: ${value},\n  describe:`);
    const m = await measured({
      [CONTRACT]: swap('  quirk?(): string;', '  quirk?(): string;\n  delivery?: { supported: false } | { supported: true; hold: string; toWire?(): string };'),
      [python]: add("{ supported: true, hold: 'none' }"),
      [ruby]: add('{ supported: false }'),
      [java]: add("{ supported: true, hold: 'engine', toWire: () => 'jdwp' }")
    });
    // hold is required where it is declared: part of the member's value, not a switch of its own.
    expect(keys(m, 'policyMembers')).toEqual([...BASE_MEMBERS, 'delivery', 'delivery.toWire'].sort());
    expect(keys(m, 'oneAdapterMembers')).toEqual([...BASE_ONE_ADAPTER, 'delivery.toWire [java]'].sort());
    expect(m.contract.outside).toEqual([]);
  });

  describe('object member fields', () => {
    function delivery(type: string, value: string, read?: string): Edit {
      const edit: Edit = {
        [CONTRACT]: swap('  quirk?(): string;', `  quirk?(): string;\n  delivery?: ${type};`),
        [java]: swap('  describe:', `  delivery: ${value},\n  describe:`)
      };
      if (read) edit['src/server/reads.ts'] = swap('  return out;', `  ${read}\n  return out;`);
      return edit;
    }

    it('rejects a field declaration shared by a getter and a direct member', async () => {
      const measurement = measured({
        [CONTRACT]: swap('  getClientBehavior(): DapClientBehavior;', '  getClientBehavior(): DapClientBehavior;\n  zDelivery?: DapClientBehavior;'),
        [python]: swap('  describe:', '  zDelivery: {},\n  describe:')
      });
      await expect(measurement).rejects.toThrow(StructureError);
      await expect(measurement).rejects.toThrow(
        'getClientBehavior() and zDelivery share DapClientBehavior.mirrorBreakpoints. Give each member its own type so reads can be attributed.'
      );
    });

    it('counts a hook alongside a numerically indexed union arm', async () => {
      const m = await measured(delivery(
        '{ mode: "hook"; hook?(): string } | { mode: "open"; [key: number]: unknown }',
        "{ mode: 'hook' as const, hook: () => 'jdwp' }"
      ));
      expect(m.contract.usersOf.get('delivery.hook')).toEqual(['java']);
      expect(m.contract.outside).toEqual([]);
    });

    it('reports outside keys even on objects with only required fields', async () => {
      const m = await measured(delivery('{ hold: string }', "{ hold: 'engine', ...{ typo: true } }"));
      expect(m.contract.outside).toEqual(['java: delivery.typo']);
    });

    it('allows string index keys while counting a named hook', async () => {
      const m = await measured(delivery(
        '{ hook?(): string; [key: string]: unknown }', "{ hook: () => 'jdwp', allowedKey: true }"
      ));
      expect(m.contract.usersOf.get('delivery.hook')).toEqual(['java']);
      expect(m.contract.outside).toEqual([]);
    });

    it('allows only matching template index keys on a required-only object', async () => {
      const m = await measured(delivery(
        '{ hold: string; [key: `data-${string}`]: unknown }',
        "{ hold: 'engine', 'data-ok': true, ...{ typo: true } }"
      ));
      expect(m.contract.outside).toEqual(['java: delivery.typo']);
    });

    it('counts a field once when optional in one arm and required in another', async () => {
      const m = await measured(delivery(
        '{ supported: false; flag?: boolean } | { supported: true; flag: boolean }',
        '{ supported: true, flag: false }'
      ));
      expect(keys(m, 'policyMembers').filter(key => key === 'delivery.flag')).toEqual(['delivery.flag']);
      expect(m.contract.usersOf.get('delivery.flag')).toEqual(['java']);
    });

    it('excludes switches on numerically indexed objects', async () => {
      const m = await measured(delivery('{ [key: number]: string; flag?: boolean }', "{ 0: 'item', flag: true }"));
      expect(keys(m, 'policyMembers')).toEqual([...BASE_MEMBERS, 'delivery'].sort());
      expect(m.contract.outside).toEqual([]);
    });

    it('recognizes a truth test narrowed to the first declaration of a shared field', async () => {
      const m = await measured(delivery(
        '{ mode: "first"; flag?: boolean } | { mode: "last"; flag?: boolean }',
        "{ mode: 'first' as const, flag: false }",
        "if (policy.delivery?.mode === 'first' && policy.delivery.flag) out.push('flag');"
      ));
      expect(m.contract.usersOf.get('delivery.flag')).toEqual([]);
    });

    it('counts false when a truth-tested field is boolean in only one arm', async () => {
      const m = await measured(delivery(
        '{ mode: "flag"; value?: boolean } | { mode: "text"; value?: string }',
        "{ mode: 'flag' as const, value: false }",
        "if (policy.delivery?.value) out.push('value');"
      ));
      expect(m.contract.usersOf.get('delivery.value')).toEqual(['java']);
    });
  });

  it('evaluates descriptors on every platform, so the result does not depend on the host', async () => {
    const m = await measured({ [python]: swap('deferConfig: false', "deferConfig: process.platform === 'linux'") });
    expect(m.contract.usersOf.get('getInitBehavior().deferConfig')).toEqual(['python', 'java']);
  });

  it('reads each platform while it is active, so a getter returning one shared, mutated object cannot hide a platform', async () => {
    // The review's probe: one descriptor object, mutated per call. Read after the loop, all
    // three platforms would show win32's value (false), and ruby's linux use would vanish.
    const m = await measured({
      [ruby]: text => swap('  getClientBehavior: () => sharedClient()', "  getClientBehavior: () => { shared.mirrorBreakpoints = process.platform === 'linux'; return shared; }")(text)
        .replace('export const RubyAdapterPolicy', "const shared: { mirrorBreakpoints?: boolean } = {};\nexport const RubyAdapterPolicy")
    });
    expect(m.contract.usersOf.get('getClientBehavior().mirrorBreakpoints')).toEqual(['ruby', 'java']);
    expect(keys(m, 'oneAdapterMembers')).not.toContain('getClientBehavior().mirrorBreakpoints [java]');
  });

  it('reads a top-level accessor on every platform too', async () => {
    const m = await measured({ [ruby]: swap('  supportsFunctionBreakpoints: false,', "  get quirk() { return process.platform === 'darwin' ? () => 'rdbg' : undefined; },\n  supportsFunctionBreakpoints: false,") });
    expect(m.contract.usersOf.get('quirk')).toEqual(['ruby', 'java']);
  });

  it('names a renamed member as a change, not as growth', async () => {
    const rename = (text: string) => text.replaceAll('quirk', 'peculiarity');
    const m = await measured({ [CONTRACT]: rename, [java]: rename, [mock]: rename });
    expect(compareItems(keys(m, 'policyMembers'), BASE_MEMBERS)).toMatchObject({ outcome: 'change', added: ['peculiarity'], removed: ['quirk'] });
  });

  it('an unread boolean switch: false is a use, so one engine setting it true does not make it one-adapter', async () => {
    // Nothing reads the switch, so the rule cannot tell false from absent and counts false
    // as a use (the review's skipConfigurationDone probe). Setting it true in one engine
    // changes no behaviour, and the measure says so by staying where it was.
    const m = await measured({
      'packages/shared/src/interfaces/dap-client-behavior.ts': swap('  childTimeout?: number;', '  childTimeout?: number;\n  unreadFlag?: boolean;'),
      'packages/shared/src/interfaces/common-policy-shared.ts': swap('mirrorBreakpoints: false', 'mirrorBreakpoints: false, unreadFlag: false'),
      [java]: swap('({ mirrorBreakpoints: true })', '({ mirrorBreakpoints: true, unreadFlag: true })')
    });
    expect(m.contract.unread).toContain('getClientBehavior().unreadFlag');
    expect(m.contract.usersOf.get('getClientBehavior().unreadFlag')).toEqual(['python', 'ruby', 'java']);
    expect(keys(m, 'oneAdapterMembers')).toEqual(BASE_ONE_ADAPTER);
  });

  it('a placeholder every other engine fills is a use (documented limit, issue #1356)', async () => {
    const add = (value: string) => swap('  describe:', `  placeholder: () => ${value},\n  describe:`);
    const m = await measured({
      [CONTRACT]: swap('  quirk?(): string;', '  quirk?(): string;\n  placeholder?(): boolean;'),
      [python]: add('false'), [ruby]: add('false'), [java]: add('true')
    });
    expect(m.contract.usersOf.get('placeholder')).toEqual(['python', 'ruby', 'java']);
  });

  it('reformatting, comments and line endings change no item', async () => {
    const before = await measured();
    const reformat: Edit = {};
    for (const file of Object.keys(BASE).filter(f => f.endsWith('.ts') && !f.endsWith('.d.ts'))) {
      reformat[file] = text => `// header: quirk?(): string;\r\n${text.split('\n').map(line => `  ${line}`).join('\r\n\r\n')}`;
    }
    const after = await measured(reformat);
    for (const id of ['policyMembers', 'oneAdapterMembers'] as MeasureId[]) expect(keys(after, id)).toEqual(keys(before, id));
  });
});

// ---------------------------------------------------------------------------
// The gate: four outcomes, and an update that only lowers
// ---------------------------------------------------------------------------

describe('run', () => {
  it('passes with one line per measure', async () => {
    const { result } = await recordedThen({});
    expect(result).toMatchObject({ code: 0, stderr: '' });
    expect(result.stdout.trimEnd().split('\n')).toEqual([
      'structure: AdapterPolicy members: 13',
      'structure: AdapterPolicy members used by one adapter: 4 (java 4)',
      'structure: language branches outside the policy files: 0, each with its own comment'
    ]);
  });

  it('growth fails, names the new item with its users, and says how to accept it', async () => {
    const { result } = await recordedThen(newMember(java));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('structure: AdapterPolicy members: 13 recorded, 14 now. It grew by 1.');
    expect(result.stderr).toContain('  new:  newQuirk  (used by: java)');
    expect(result.stderr).toContain('structure: AdapterPolicy members used by one adapter: 4 recorded, 5 now. It grew by 1.');
    expect(result.stderr).toContain('  new:  newQuirk: used only by java');
    expect(result.stderr).toContain('Express the behaviour through an existing member');
    expect(result.stderr).toContain('--accept-growth');
  });

  it('a reduction fails as progress and asks for a re-record', async () => {
    const { result } = await recordedThen({ [python]: swap('deferConfig: false', 'deferConfig: true') });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('structure: AdapterPolicy members used by one adapter: 4 recorded, 3 now. 1 fewer.');
    expect(result.stderr).toContain('  gone: getInitBehavior().deferConfig [java]');
    expect(result.stderr).toContain('Fewer items is progress.');
    expect(result.stderr).not.toContain('debt');
  });

  it('a rename with an unchanged total passes, saying plainly that nothing grew', async () => {
    const rename = (text: string) => text.replaceAll('quirk', 'peculiarity');
    const { result } = await recordedThen({ [CONTRACT]: rename, [java]: rename, [mock]: rename });
    expect(result.code).toBe(0);
    expect(result.stderr).toContain('structure: AdapterPolicy members: 13, unchanged. Nothing grew; 1 recorded item(s) were renamed or changed:');
    expect(result.stderr).toContain('  was: quirk');
    expect(result.stderr).toContain('Nothing grew. Re-record to keep the item lists current');
    expect(result.stderr).not.toContain('debt');
  });

  it('--update refuses growth and writes nothing, even beside a reduction', async () => {
    // A member every engine sets (growth) beside python taking up java's deferConfig (a reduction).
    const { root } = await recordedThen({
      ...newMember(ruby, java),
      [python]: text => swap('deferConfig: false', 'deferConfig: true')(swap('  describe:', "  newQuirk: () => 'new',\n  describe:")(text))
    });
    const before = fs.readFileSync(path.join(root, BASELINE_FILE), 'utf-8');
    const update = await run(root, ['--update']);
    expect(update.code).toBe(1);
    expect(update.stderr).toContain('structure: AdapterPolicy members: 13 recorded, 14 now. It grew by 1.');
    expect(update.stderr).toContain('nothing\nwas written');
    expect(fs.readFileSync(path.join(root, BASELINE_FILE), 'utf-8')).toBe(before);
  });

  it('--update --accept-growth records each accepted item with its reason, and the check then passes', async () => {
    const { root } = await recordedThen(newMember(java));
    const update = await run(root, ['--update', '--accept-growth', 'the JVM needs it (#1)']);
    expect(update.code, update.stderr).toBe(0);
    expect(update.stdout).toContain('  accepted: newQuirk  (used by: java)');
    const baseline = JSON.parse(fs.readFileSync(path.join(root, BASELINE_FILE), 'utf-8'));
    expect(baseline.policyMembers.accepted).toEqual([{ item: 'newQuirk', reason: 'the JVM needs it (#1)' }]);
    expect(baseline.oneAdapterMembers.accepted).toEqual([{ item: 'newQuirk [java]', reason: 'the JVM needs it (#1)' }]);
    expect((await run(root, [])).code).toBe(0);

    // When the accepted item goes, a plain --update drops its entry with it.
    write(root, { [CONTRACT]: swap('\n  newQuirk?(): string;', ''), [java]: swap("  newQuirk: () => 'new',\n", '') });
    expect((await run(root, ['--update'])).code).toBe(0);
    const after = JSON.parse(fs.readFileSync(path.join(root, BASELINE_FILE), 'utf-8'));
    expect(after.policyMembers.accepted).toEqual([]);
    expect(after.oneAdapterMembers.accepted).toEqual([]);
  });

  it('--accept-growth with a rename in the same measure records the reason on every new key, and says so', async () => {
    const rename = (text: string) => text.replaceAll('quirk', 'peculiarity');
    const grow = newMember(python, ruby, java);
    const { root } = await recordedThen({
      [CONTRACT]: text => rename((grow[CONTRACT] as (t: string) => string)(text)),
      [java]: text => rename((grow[java] as (t: string) => string)(text)),
      [python]: grow[python], [ruby]: grow[ruby], [mock]: rename
    });
    const update = await run(root, ['--update', '--accept-growth', 'a new hook (#2)']);
    expect(update.code, update.stderr).toBe(0);
    expect(update.stdout).toContain('1 recorded item(s) are gone in the same change, so 2 item(s) are new to');
    expect(update.stdout).toContain("delete its 'accepted' entry");
    const accepted = JSON.parse(fs.readFileSync(path.join(root, BASELINE_FILE), 'utf-8')).policyMembers.accepted;
    expect(accepted).toEqual([
      { item: 'newQuirk', reason: 'a new hook (#2)' },
      { item: 'peculiarity', reason: 'a new hook (#2)' }
    ]);
    expect((await run(root, [])).code).toBe(0);
  });

  it('--update re-records a reduction and a change', async () => {
    const { root } = await recordedThen({ [python]: swap('deferConfig: false', 'deferConfig: true') });
    expect((await run(root, ['--update'])).code).toBe(0);
    expect((await run(root, [])).code).toBe(0);
  });

  it.each([
    [['--accept-growth', 'why'], '--accept-growth only means something with --update'],
    [['--update', '--accept-growth', ' '], '--accept-growth needs a reason'],
    [['--fix'], 'Unknown argument: --fix'],
    [['--init', '--update'], 'Pick one']
  ])('refuses %j with exit 2', async (argv, message) => {
    const { result } = await recordedThen({}, argv);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(message);
  });

  it('refuses --accept-growth when nothing grew', async () => {
    const { result } = await recordedThen({}, ['--update', '--accept-growth', 'no reason needed']);
    expect(result).toMatchObject({ code: 2, stderr: expect.stringContaining('nothing grew') });
  });

  it('refuses --init over an existing baseline, and a missing one points to --init', async () => {
    const { result } = await recordedThen({}, ['--init']);
    expect(result.code).toBe(2);
    expect((await run(tree(), [])).stderr).toContain('--init');
  });

  it('a corrupt baseline is refused with exit 2 and a pointer to restore it', async () => {
    const { result } = await recordedThen({ [BASELINE_FILE]: '{ broken' });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('is not valid JSON');
    expect(result.stderr).toContain(`git checkout origin/main -- ${BASELINE_FILE}`);
  });
});

// ---------------------------------------------------------------------------
// Language branches: each site carries its own comment, whatever else the file says
// ---------------------------------------------------------------------------

describe('language branches: every site has its own comment, and no comment can silence the check', () => {
  const BRANCHES = 'src/server/branches.ts';
  const REASON = 'debugpy alone needs this check; a policy member would remove it';
  const COMMENT = `  // eslint-disable-next-line structure/language-branch -- ${REASON}\n`;
  const branches = (body: string): Edit => ({
    [BRANCHES]: `import { DebugLanguage } from '@debugmcp/shared';\nexport function f(language: DebugLanguage): boolean {\n${body}  return false;\n}\n`
  });
  const SITE = '  if (language === DebugLanguage.PYTHON) return true;\n';
  const IMPORT_LANGUAGE = "import { DebugLanguage } from '@debugmcp/shared';\n";

  it('passes when each site has its comment, and lists the site with its reason', async () => {
    const { result } = await recordedThen(branches(`${COMMENT}${SITE}`), ['--list']);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain(`  ${BRANCHES}:4  comparison  -- ${REASON}`);
    expect(result.stdout).toContain('structure: language branches outside the policy files: 1, each with its own comment');
  });

  const NO_COMMENT = 'the line above has no comment of exactly that form';
  it.each<[string, string, string]>([
    ['no comment', SITE, `${BRANCHES}:3  comparison: ${NO_COMMENT}`],
    ['a reason that is a token', `  // eslint-disable-next-line structure/language-branch -- legacy\n${SITE}`, 'the reason "legacy" is a token, not a sentence'],
    ['a block comment of the same text', `  /* eslint-disable-next-line structure/language-branch -- ${REASON} */\n${SITE}`, `${BRANCHES}:4  comparison: ${NO_COMMENT}`],
    ['a comment two lines above', `${COMMENT}  const unrelated = 1;\n${SITE}  void unrelated;\n`, `${BRANCHES}:5  comparison: ${NO_COMMENT}`],
    ['a comment after code on the line above', `  void 0; // eslint-disable-next-line structure/language-branch -- ${REASON}\n${SITE}`, `${BRANCHES}:4  comparison: ${NO_COMMENT}`],
    ['two sites on one commented line', `${COMMENT}  if (language === DebugLanguage.PYTHON || language === DebugLanguage.RUBY) return true;\n`,
      `${BRANCHES}:4  comparison: shares its line with another branch`],
    ['a comment that names another rule as well',
      `  // eslint-disable-next-line structure/language-branch, @typescript-eslint/no-explicit-any -- ${REASON}\n${SITE}`,
      `${BRANCHES}:4  comparison: ${NO_COMMENT}`],
    // The third review's ways of silencing the policy from inside a file: each fails.
    ['a bare /* eslint-disable */ at the top of the file', `/* eslint-disable */\n${SITE}`, `${BRANCHES}:4  comparison: ${NO_COMMENT}`],
    ['the rule switched off inline', `  /* eslint structure/language-branch: "off" */\n${SITE}`, `${BRANCHES}:4  comparison: ${NO_COMMENT}`],
    ['the rule set to warn inline', `  /* eslint structure/language-branch: "warn" */\n${SITE}`, `${BRANCHES}:4  comparison: ${NO_COMMENT}`]
  ])('fails on %s, naming the file, the line and the form the comment must take', async (_name, body, says) => {
    const { result } = await recordedThen(branches(body));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(says);
    expect(result.stderr).toContain('    // eslint-disable-next-line structure/language-branch -- <what it is for; what would remove it>');
  });

  // The fourth review's bypasses: text that only looks like the directive, under a blanket disable
  // that hides the site from the ordinary lint run.
  const LOOKS_LIKE = `// eslint-disable-next-line structure/language-branch -- ${REASON}`;
  const ADAPTER = 'packages/adapter-x/src/a.ts';
  const adapterBlock = "  { files: ['packages/adapter-x/src/**/*.ts'], languageOptions: { parser: tseslint.parser, parserOptions: { project: './tsconfig.typecheck.json', tsconfigRootDir: import.meta.dirname } }, plugins: { structure }, rules: { 'structure/language-branch': ['error', { enumFile: import.meta.dirname + '/packages/shared/src/models/index.ts', enumName: 'DebugLanguage' }] } }";
  it.each<[string, Edit, string]>([
    ['template data posing as the directive', {
      [BRANCHES]: `/* eslint-disable structure/language-branch */\nimport { DebugLanguage } from '@debugmcp/shared';\nexport function f(language: DebugLanguage): string {\n  return \`\n${LOOKS_LIKE}\n\${language === DebugLanguage.PYTHON}\n\`;\n}\n`
    }, `${BRANCHES}:6  comparison: ${NO_COMMENT}`],
    ['a // line inside a block comment posing as the directive', {
      [BRANCHES]: `/* eslint-disable structure/language-branch */\nimport { DebugLanguage } from '@debugmcp/shared';\nexport function f(language: DebugLanguage): boolean {\n  /*\n  ${LOOKS_LIKE}\n  */ if (language === DebugLanguage.PYTHON) return true;\n  return false;\n}\n`
    }, `${BRANCHES}:6  comparison: ${NO_COMMENT}`],
    ['a nested eslint.config.js that turns the rule off for its directory', {
      'src/server/eslint.config.js': "import root from '../../eslint.config.js';\nexport default [...root, { files: ['**/*.ts'], rules: { 'structure/language-branch': 'off' } }];\n",
      ...branches(SITE)
    }, `${BRANCHES}:3  comparison: ${NO_COMMENT}`],
    ['the rule turned on for an adapter file, whose comment gives a one-character reason', {
      'eslint.config.js': text => `${text.slice(0, text.lastIndexOf('\n];\n'))},\n${adapterBlock}${text.slice(text.lastIndexOf('\n];\n'))}`,
      [ADAPTER]: "import { DebugLanguage } from '@debugmcp/shared';\nexport function f(language: DebugLanguage): boolean {\n  // eslint-disable-next-line structure/language-branch -- x\n  return language === DebugLanguage.PYTHON;\n}\n"
    }, `${ADAPTER}:4  comparison: the reason "x" is a token, not a sentence`],
    ['an ignores entry that takes one core file out of the rule\'s block', {
      'eslint.config.js': text => text.replace('    ignores: languageBranchExempt,', "    ignores: [...languageBranchExempt, 'src/server/reads.ts'],"),
      // A second core file, so that src/**/*.ts still matches one (otherwise ESLint, and lint, refuse).
      'src/server/other.ts': 'export const other = 1;\n'
    }, "src/server/reads.ts  "]
  ])('fails on %s', async (_name, edit, says) => {
    const { result } = await recordedThen(edit);
    expect(result.code, result.stderr).toBe(1);
    expect(result.stderr).toContain(says);
    if (says === 'src/server/reads.ts  ') expect(result.stderr).toContain("the guard's scope was narrowed");
  });

  // The fifth review: scope comes from the TypeScript program and the exemption list, not names.
  const HELPER = `${IMPORT_LANGUAGE}export function isPython(language: DebugLanguage): boolean {\n  return language === DebugLanguage.PYTHON;\n}\n`;
  const ZIG = 'packages/shared/src/interfaces/adapter-policy-zig.ts';
  const ZIG_POLICY = `import type { AdapterPolicy } from './adapter-policy.js';\nimport { DebugLanguage } from '../models/index.js';\nexport const ZigAdapterPolicy = {\n  name: 'zig',\n  describe: () => ({ type: DebugLanguage.JAVA === DebugLanguage.JAVA ? 'zig' : 'none' }),\n  format: () => ({}),\n  getInitBehavior: () => ({}),\n  getClientBehavior: () => ({})\n} satisfies AdapterPolicy;\n`;
  it.each<[string, Edit, string]>([
    ['a file named like a policy that is not on the exemption list', {
      'packages/shared/src/interfaces/adapter-policy-structure-review.ts': HELPER.replace("'@debugmcp/shared'", "'../models/index.js'")
    }, 'packages/shared/src/interfaces/adapter-policy-structure-review.ts:3  comparison: the line above has no comment of exactly that form'],
    ['a .mts module under src/ that the lint script does not lint', {
      'src/server/helper.mts': HELPER
    }, "src/server/helper.mts  is not among the lint script's files: the guard's scope was narrowed"],
    ["a new adapter's policy file that is not on the list", { [ZIG]: ZIG_POLICY }, `${ZIG}:5  comparison: the line above has no comment of exactly that form`],
    ['an exempt path that is no file of the program', {
      'eslint.config.js': text => text.replace("  'packages/shared/src/interfaces/common-policy-shared.ts'\n", "  'packages/shared/src/interfaces/common-policy-shared.ts',\n  'packages/shared/src/interfaces/adapter-policy-gone.ts'\n")
    }, 'packages/shared/src/interfaces/adapter-policy-gone.ts  is listed in languageBranchExempt but is no source file of the TypeScript program']
  ])('fails on %s', async (_name, edit, says) => {
    const { result } = await recordedThen(edit);
    expect(result.code, result.stderr).toBe(1);
    expect(result.stderr).toContain(says);
  });

  it('passes a new policy file once it is on the exemption list', async () => {
    const { result } = await recordedThen({
      [ZIG]: ZIG_POLICY,
      'eslint.config.js': text => text.replace("  'packages/shared/src/interfaces/common-policy-shared.ts'\n", `  'packages/shared/src/interfaces/common-policy-shared.ts',\n  '${ZIG}'\n`)
    });
    expect(result.code, result.stderr).toBe(0);
  });

  it('exits 2 when the configuration does not export the exemption list', async () => {
    const { result } = await recordedThen({
      'eslint.config.js': text => text.replace('export const languageBranchExempt = [', 'const languageBranchExempt = [')
    });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('eslint.config.js must export languageBranchExempt');
  });

  it('passes directive-looking template data with no site under it: a stale comment is lint\'s to report, and this is not a comment', async () => {
    const { result } = await recordedThen({ 'src/server/doc.ts': `export const doc = \`\n${LOOKS_LIKE}\n\`;\n` });
    expect(result.code, result.stderr).toBe(0);
  });

  it.each<[string, Edit, string]>([
    ['a core file the ESLint parser cannot place in the project', {
      'tsconfig.typecheck.json': text => text.replace('"include":["src/**/*","packages/*/src/**/*"]', '"include":["src/**/*","packages/*/src/**/*"],"exclude":["src/server/outside.ts"]'),
      'src/server/outside.ts': 'export const outside = 1;\n'
    }, 'ESLint could not lint every file'],
    ['a config that does not turn the rule on', {
      'eslint.config.js': text => text.replace("'structure/language-branch': ['error'", "'structure/language-branch': ['off'")
    }, 'No file has structure/language-branch on as an error'],
    ['a rule that cannot find the language enum', {
      'eslint.config.js': text => text.replace("/packages/shared/src/models/index.ts'", "/packages/shared/src/models/moved.ts'")
    }, 'structure/language-branch could not run as configured'],
    ['a lint script that does not pin the configuration', {
      'package.json': text => text.replace('eslint --config eslint.config.js ', 'eslint ')
    }, 'it does not pin the configuration with --config eslint.config.js'],
    ['a lint script of a shape this check cannot read', {
      'package.json': text => text.replace('eslint --config eslint.config.js ', 'eslint --config eslint.config.js --max-warnings 0 ')
    }, 'it passes --max-warnings']
  ])('exits 2, never passes, on %s', async (_name, edit, says) => {
    const { result } = await recordedThen(edit);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(says);
  });
});

describe('the analysis refuses to guess', () => {
  it.each<[string, Edit, string]>([
    ['a source that does not parse', { 'src/server/broken.ts': 'export const broken = ;\n' }, 'does not parse'],
    ['a policy that does not parse', { [java]: text => `${text}\nexport const broken = ;\n` }, 'does not parse'],
    ['a type error', { 'src/server/broken.ts': 'export const n: number = "x";\n' }, 'type checker'],
    ['a contract exported under another name', {
      'packages/shared/src/index.ts': swap('export type { AdapterPolicy }', 'export type { AdapterPolicy as AdapterContract }'),
      'src/server/reads.ts': text => text.replaceAll('AdapterPolicy', 'AdapterContract')
    }, "does not export 'AdapterPolicy'"],
    ['a language with no policy', { 'packages/shared/src/interfaces/adapter-policy-map.ts': swap('    case DebugLanguage.JAVA: return JavaAdapterPolicy;\n', '') }, "answers 'java' with the fallback"],
    ['a descriptor that throws', { [java]: swap("getClientBehavior: () => ({ mirrorBreakpoints: true })", "getClientBehavior: () => { throw new Error('boom'); }") }, "java's getClientBehavior() threw"]
  ])('exits 2 on %s', async (_name, edit, message) => {
    const { result } = await recordedThen(edit);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(message);
  });

  it.each<[string, Edit, RegExp]>([
    ['a valid createRequire(import.meta.url), which the guard\'s own loader cannot run', {
      'src/globals.d.ts': text => `${text}interface ImportMeta { url: string }\ndeclare module 'module' { export function createRequire(path: string): (id: string) => unknown; }\n`,
      [java]: text => `import { createRequire } from 'module';\nconst probeRequire = createRequire(import.meta.url);\nexport const probeHasRequire = typeof probeRequire === 'function';\n${text}`
    }, /where: packages\/shared\/src\/interfaces\/adapter-policy-java\.ts:2\n/],
    ['a policy that throws while it loads', {
      [java]: text => `${text}throw new Error('probe: load');\n`
    }, /where: packages\/shared\/src\/interfaces\/adapter-policy-java\.ts:\d+\n {2}error: probe: load\n/]
  ])('a policy that does not load: %s, names the file, says nothing was measured and asks no one to accept anything', async (_name, edit, where) => {
    const { result } = await recordedThen(edit);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('The guard could not load the engine policies, so neither contract count was measured');
    expect(result.stderr).toMatch(where);
    expect(result.stderr).toContain("the cause is the guard's loader, not\nyour code");
    expect(result.stderr).not.toMatch(/accept|base64/);
  });
});

describe('parseBaseline', () => {
  const good = {
    policyMembers: { count: 1, items: ['a'], accepted: [{ item: 'a', reason: 'r' }] },
    oneAdapterMembers: { count: 0, items: [], accepted: [] }
  };

  it('accepts a well-formed baseline', () => {
    expect(parseBaseline(JSON.stringify(good))).toEqual(good);
  });

  it.each<[string, unknown, RegExp]>([
    ['a count that disagrees with the items', { ...good, oneAdapterMembers: { count: 2, items: [], accepted: [] } }, /count/],
    ['an accepted item the measure does not record', { ...good, oneAdapterMembers: { count: 0, items: [], accepted: [{ item: 'x', reason: 'r' }] } }, /names an item/],
    ['an accepted entry without a reason', { ...good, policyMembers: { count: 1, items: ['a'], accepted: [{ item: 'a', reason: '' }] } }, /accepted/],
    ['a missing measure', { ...good, oneAdapterMembers: undefined }, /missing oneAdapterMembers/],
    ['a measure this guard no longer records', { ...good, sessionStateWriters: { count: 0, items: [], accepted: [] } }, /unknown sessionStateWriters/]
  ])('refuses %s', (_name, value, message) => {
    expect(() => parseBaseline(JSON.stringify(value))).toThrow(StructureError);
    expect(() => parseBaseline(JSON.stringify(value))).toThrow(message);
  });
});
