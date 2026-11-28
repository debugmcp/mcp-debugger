/**
 * The structure lint rules, on a fixture program with its own language enum and session type.
 * The language cases are the language probes of both structure-guard reviews: their false
 * alarms must pass, their blind spots must be reported, and the boundary (an operand typed as a
 * plain `string`) is pinned as passing. The state-write cases pin what a direct write is, and
 * its boundary rows pass with nothing reported, named as boundaries.
 */
import { afterAll, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Linter, RuleTester } from 'eslint';
import tseslint from 'typescript-eslint';
import plugin from '../../../scripts/eslint-plugin-structure.mjs';

RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'structure-rules-'));
afterAll(() => fs.rmSync(fixture, { recursive: true, force: true }));
fs.writeFileSync(path.join(fixture, 'tsconfig.json'), JSON.stringify({
  compilerOptions: { strict: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', lib: ['ES2022'], types: [], noEmit: true },
  include: ['*.ts']
}));
fs.writeFileSync(path.join(fixture, 'languages.ts'), `export enum DebugLanguage { PYTHON = 'python', RUBY = 'ruby', JAVA = 'java', GO = 'go' }
export interface Session { language: DebugLanguage }
`);
// An unrelated enum with the same name, and values that are all language ids.
fs.writeFileSync(path.join(fixture, 'other.ts'), "export enum DebugLanguage { PYTHON = 'python', JAVA = 'java' }\n");
// The session type and the module that owns writes to its state, as in src/session.
const STORE = `export enum SessionState { RUNNING = 'running', PAUSED = 'paused' }
export interface DebugSessionInfo { id: string; state: SessionState }
export interface ManagedSession extends DebugSessionInfo { note?: string }
`;
fs.writeFileSync(path.join(fixture, 'session-store.ts'), STORE);
fs.writeFileSync(path.join(fixture, 'file.ts'), '');
fs.writeFileSync(path.join(fixture, 'no-enum.ts'), 'export const nothing = 1;\n');

const filename = path.join(fixture, 'file.ts');
const storeFile = path.join(fixture, 'session-store.ts');
const languageEnum = { enumFile: path.join(fixture, 'languages.ts'), enumName: 'DebugLanguage' };
const sessionState = { typeFile: storeFile, typeName: 'ManagedSession', property: 'state', ownerFile: storeFile };
// typescript-eslint infers "single run" from CI=true and then type-checks the file as it is on
// disk (empty here), not the case's code; the cases must lint the code they show.
const languageOptions = {
  parser: tseslint.parser,
  parserOptions: { project: './tsconfig.json', tsconfigRootDir: fixture, disallowAutomaticSingleRunInference: true }
};
const ruleTester = new RuleTester({ languageOptions });
const pattern = (text: string) => new RegExp(`^${text.replace(/[().]/g, '\\$&')}`);

// ---------------------------------------------------------------------------
// language-branch
// ---------------------------------------------------------------------------

const LANGUAGES = "import { DebugLanguage, type Session } from './languages.js';\n";
const branchValid = (name: string, code: string) => ({ name, code: `${LANGUAGES}${code}\nexport const used = [DebugLanguage];`, filename, options: [languageEnum] });
const branchInvalid = (name: string, code: string, ...forms: string[]) => ({
  ...branchValid(name, code),
  errors: forms.map(form => ({ message: pattern(`A branch on a specific language (${form})`) }))
});

ruleTester.run('language-branch', plugin.rules['language-branch'], {
  valid: [
    branchValid('an unrelated string compared with a language name', "export function isCoffee(flavour: string): boolean { return flavour === 'java'; }"),
    branchValid('an unrelated object indexed with a language name', "const coffees = { java: 'dark', mocha: 'light' };\nexport const roast = coffees['java'];"),
    branchValid('an in test on an unrelated object with a language name', "const coffees = { java: 'dark', mocha: 'light' };\nexport const known = 'java' in coffees;"),
    branchValid('two languages compared with each other', 'export function same(a: Session, b: Session): boolean { return a.language === b.language; }'),
    branchValid('a language compared with undefined', 'export function given(l?: DebugLanguage): boolean { return l !== undefined; }'),
    branchValid('an enum of the same name declared elsewhere',
      "import { DebugLanguage as Other } from './other.js';\nexport function f(x: Other): boolean { return x === Other.JAVA || [Other.PYTHON].includes(x); }"),
    branchValid('comments and strings', "// if (language === 'python')\nexport const s = \"language === 'python'\";\nexport const t = `language === 'python'`;"),
    branchValid('a substring search for a language id in a string', 'export function f(message: string, s: Session): boolean { return message.includes(s.language); }'),
    // The boundary: an operand typed as a plain string carries no language type.
    branchValid('boundary: a string parameter', "export function f(language: string): boolean { return ['python', 'ruby'].includes(language) || language === 'go'; }"),
    branchValid('boundary: a constant widened to string', "const engine: string = 'python';\nexport function f(s: Session): boolean { return s.language === engine; }"),
    branchValid('boundary: a language cast to string', "export function f(s: Session): boolean { return (s.language as string) === 'ruby'; }")
  ],
  invalid: [
    branchInvalid('a membership test on a literal list', "export function f(s: Session): boolean { return ['python', 'ruby'].includes(s.language); }", '.includes()'),
    branchInvalid('a lookup table indexed by a language-typed key',
      'export function f(s: Session): number | undefined { return ({ python: 1, ruby: 2 } as Record<string, number>)[s.language]; }', 'index'),
    branchInvalid('a comparison inside switch (true)',
      "export function f(s: Session): boolean { switch (true) { case s.language === 'python': return true; default: return false; } }", 'comparison'),
    branchInvalid('an aliased literal', "const engine = 'python';\nexport function f(s: Session): boolean { return s.language === engine; }", 'comparison'),
    branchInvalid('an enum comparison on a plain string', 'export function f(requested: string): boolean { return requested === DebugLanguage.PYTHON; }', 'comparison'),
    branchInvalid('cases under a language-typed switch',
      "export function f(s: Session): number { switch (s.language) { case 'python': return 1; case DebugLanguage.RUBY: return 2; default: return 0; } }", 'case', 'case'),
    branchInvalid('enum-member cases under a string switch',
      'export function f(lang: string): number { switch (lang) { case DebugLanguage.PYTHON: return 1; default: return 0; } }', 'case'),
    branchInvalid('an in test with a language-typed key', 'const table = { python: 1 };\nexport function f(s: Session): boolean { return s.language in table; }', 'in'),
    branchInvalid('a set of languages', 'export function f(s: Session): boolean { return new Set([DebugLanguage.PYTHON]).has(s.language); }', '.has()'),
    branchInvalid('an index by an enum member', 'const table: Record<string, number> = {};\nexport const n = table[DebugLanguage.PYTHON];', 'index'),
    branchInvalid('a parameter typed as the union of the enum values', "export function note(language: `${DebugLanguage}`): string { return language === 'go' ? 'exe' : ''; }", 'comparison'),
    branchInvalid('a parameter typed as a union of language literals', "export function f(l: 'python' | 'ruby'): boolean { return l === 'python'; }", 'comparison'),
    branchInvalid('a type parameter constrained to the language type', "export function f<L extends DebugLanguage>(l: L): boolean { return l === 'python'; }", 'comparison'),
    branchInvalid('a test against data, reported because its comment must say so',
      'export function f(supported: string[], s: Session): boolean { return supported.includes(s.language); }', '.includes()'),
    {
      name: 'an enum that is not where the options say',
      code: 'export const x = 1;',
      filename,
      options: [{ enumFile: path.join(fixture, 'no-enum.ts'), enumName: 'DebugLanguage' }],
      errors: [{ messageId: 'noEnum' }]
    }
  ]
});

// ---------------------------------------------------------------------------
// session-state-write
// ---------------------------------------------------------------------------

const SESSIONS = "import { SessionState, type ManagedSession } from './session-store.js';\n";
const writeValid = (name: string, code: string, file = filename) => ({ name, code: `${SESSIONS}${code}\nexport const used = SessionState;`, filename: file, options: [sessionState] });
const writeInvalid = (name: string, code: string, form = 'assignment') => ({
  ...writeValid(name, code),
  errors: [{ message: pattern(`A direct write to a session's state (${form})`) }]
});

ruleTester.run('session-state-write', plugin.rules['session-state-write'], {
  valid: [
    writeValid('an unrelated object with a state property', "export function reset(indicator: { state: string }): void { indicator.state = 'idle'; }"),
    writeValid('a local variable named state', 'export function f(): SessionState { let state = SessionState.RUNNING; state = SessionState.PAUSED; return state; }'),
    writeValid('a read of session.state', 'export function f(s: ManagedSession): boolean { const now = s.state; return now === SessionState.PAUSED; }'),
    {
      name: 'the same write inside the module that owns it',
      code: `${STORE}export function setState(session: ManagedSession, next: SessionState): void { session.state = next; }\n`,
      filename: storeFile,
      options: [sessionState]
    },
    // The boundary: no assignment the checker can attribute to the session's state.
    writeValid('boundary: Object.assign(session, { state })', 'export function f(s: ManagedSession): void { Object.assign(s, { state: SessionState.PAUSED }); }'),
    writeValid('boundary: a partial-update literal handed to a function',
      'declare function update(id: string, changes: Partial<ManagedSession>): void;\nexport function f(s: ManagedSession): void { update(s.id, { state: SessionState.PAUSED }); }'),
    writeValid('boundary: a write through any', 'export function f(s: ManagedSession): void { (s as any).state = SessionState.PAUSED; }')
  ],
  invalid: [
    writeInvalid('a direct assignment', 'export function f(s: ManagedSession): void { s.state = SessionState.PAUSED; }'),
    writeInvalid('an element assignment', "export function f(s: ManagedSession): void { s['state'] = SessionState.PAUSED; }"),
    writeInvalid('a destructuring target', 'export function f(s: ManagedSession): void { ({ state: s.state } = { state: SessionState.RUNNING }); }', 'destructuring'),
    writeInvalid('a logical assignment', 'export function f(s: ManagedSession): void { s.state ||= SessionState.RUNNING; }'),
    writeInvalid('a loop target', 'export function f(s: ManagedSession): void { for (s.state of [SessionState.RUNNING]) { /* each */ } }', 'loop target'),
    writeInvalid("a write through Pick<ManagedSession, 'state'>", "export function f(s: Pick<ManagedSession, 'state'>): void { s.state = SessionState.PAUSED; }"),
    writeInvalid('a write through a union that includes the session type',
      'export function f(s: ManagedSession | { state: SessionState; label: string }): void { s.state = SessionState.PAUSED; }'),
    writeInvalid('a write through a constrained generic', 'export function f<T extends ManagedSession>(s: T): void { s.state = SessionState.PAUSED; }'),
    {
      // The control for the owner's exemption: the same file, with another module named as owner.
      name: 'the same write in the store when another module owns the state',
      code: `${STORE}export function setState(session: ManagedSession, next: SessionState): void { session.state = next; }\n`,
      filename: storeFile,
      options: [{ ...sessionState, ownerFile: filename }],
      errors: [{ messageId: 'write' }]
    },
    {
      name: 'a session type that is not where the options say',
      code: 'export const x = 1;',
      filename,
      options: [{ ...sessionState, typeName: 'MissingSession' }],
      errors: [{ messageId: 'noAnchor' }]
    }
  ]
});

// ---------------------------------------------------------------------------
// disable-comment, with every rule on and stale directives as errors
// ---------------------------------------------------------------------------

describe('disable-comment, with every rule on and stale directives as errors', () => {
  const linter = new Linter({ cwd: fixture });
  const config: Linter.Config[] = [{
    files: ['**/*.ts'],
    languageOptions,
    linterOptions: { reportUnusedDisableDirectives: 'error' },
    plugins: { structure: plugin },
    rules: {
      'structure/language-branch': ['error', languageEnum],
      'structure/session-state-write': ['error', sessionState],
      'structure/disable-comment': ['error', { languageBranch: languageEnum, sessionStateWrite: sessionState }]
    }
  }];
  const HEADER = `${LANGUAGES}${SESSIONS}export const used = [DebugLanguage, SessionState];\n`;
  const lint = (body: string) => linter.verify(`${HEADER}${body}\n`, config, { filename })
    .map(message => `${message.line - 3}:${message.ruleId ?? 'eslint'}:${message.messageId ?? message.message}`);
  const branch = "export function f(s: Session): boolean { return s.language === 'python'; }";
  const write = 'export function g(s: ManagedSession): void { s.state = SessionState.PAUSED; }';

  it.each([
    ['a branch', 'structure/language-branch', branch],
    ['a state write', 'structure/session-state-write', write]
  ])('%s with its reason passes', (_name, rule, code) => {
    expect(lint(`// eslint-disable-next-line ${rule} -- what it is for; what would remove it\n${code}`)).toEqual([]);
  });

  it.each([
    ['a branch', 'structure/language-branch', branch, 'branch'],
    ['a state write', 'structure/session-state-write', write, 'write']
  ])('%s with no comment fails', (_name, rule, code, messageId) => {
    expect(lint(code)).toEqual([`1:${rule}:${messageId}`]);
  });

  it.each([
    ['a branch', 'structure/language-branch', branch],
    ['a state write', 'structure/session-state-write', write]
  ])('a comment on %s with no reason fails', (_name, rule, code) => {
    expect(lint(`// eslint-disable-next-line ${rule}\n${code}`)).toEqual(['1:structure/disable-comment:reason']);
  });

  it.each([
    ['branches', 'structure/language-branch', `${branch}\nexport const h = (s: Session) => s.language === 'ruby';`],
    ['state writes', 'structure/session-state-write', `${write}\nexport const h = (s: ManagedSession) => { s.state = SessionState.RUNNING; };`]
  ])('a block comment over several %s fails: one comment per item', (_name, rule, code) => {
    expect(lint(`/* eslint-disable ${rule} -- all of them */\n${code}`)).toEqual(['1:structure/disable-comment:perLine']);
  });

  it.each([
    ['branches', 'structure/language-branch', "export const g = (s: Session) => s.language === 'python' || s.language === 'ruby';"],
    ['state writes', 'structure/session-state-write', 'export const g = (a: ManagedSession, b: ManagedSession) => { a.state = b.state = SessionState.PAUSED; };']
  ])('two %s under one comment fail: each needs its own line and comment', (_name, rule, code) => {
    expect(lint(`// eslint-disable-next-line ${rule} -- one reason\n${code}`)).toEqual(['1:structure/disable-comment:oneItem']);
  });

  it('a directive that names no rule fails', () => {
    expect(lint(`// eslint-disable-next-line -- quiet\n${write}`)).toEqual(['1:structure/disable-comment:bare']);
  });

  it.each([
    ['a branch', 'structure/language-branch', "export const g = 'python';"],
    ['a state write', 'structure/session-state-write', 'export const g = (s: ManagedSession) => s.state;']
  ])('a comment whose %s is gone fails as a stale directive', (_name, rule, code) => {
    expect(lint(`// eslint-disable-next-line ${rule} -- gone\n${code}`))
      .toEqual([`1:eslint:Unused eslint-disable directive (no problems were reported from '${rule}').`]);
  });
});
