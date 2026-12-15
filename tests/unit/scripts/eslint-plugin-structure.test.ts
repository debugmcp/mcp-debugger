/**
 * The language-branch lint rule, on a fixture program with its own language enum. The cases
 * are the language probes of the structure-guard reviews: their false alarms must pass, their
 * blind spots must be reported, and the boundary (an operand typed as a plain `string`, a
 * membership test through a function) is pinned as passing. That every reported site carries
 * its own comment is checked by `structure:check`, with inline configuration ignored
 * (tests/unit/scripts/check-structure.test.ts).
 */
import { afterAll, describe, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { RuleTester } from 'eslint';
import tseslint from 'typescript-eslint';
import plugin from '../../../scripts/eslint-plugin-structure.mjs';

RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'language-branch-'));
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
fs.writeFileSync(path.join(fixture, 'file.ts'), '');
fs.writeFileSync(path.join(fixture, 'no-enum.ts'), 'export const nothing = 1;\n');

const filename = path.join(fixture, 'file.ts');
const options = [{ enumFile: path.join(fixture, 'languages.ts'), enumName: 'DebugLanguage' }];
// typescript-eslint infers "single run" from CI=true and then type-checks the file as it is on
// disk (empty here), not the case's code; the cases must lint the code they show.
const languageOptions = {
  parser: tseslint.parser,
  parserOptions: { project: './tsconfig.json', tsconfigRootDir: fixture, disallowAutomaticSingleRunInference: true }
};
const PRELUDE = "import { DebugLanguage, type Session } from './languages.js';\n";

const ruleTester = new RuleTester({ languageOptions });

const valid = (name: string, code: string) => ({ name, code: `${PRELUDE}${code}\nexport const used = [DebugLanguage];`, filename, options });
const invalid = (name: string, code: string, ...forms: string[]) => ({
  ...valid(name, code),
  errors: forms.map(form => ({ message: new RegExp(`^A branch on a specific language \\(${form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)`) }))
});

ruleTester.run('language-branch', plugin.rules['language-branch'], {
  valid: [
    valid('an unrelated string compared with a language name', "export function isCoffee(flavour: string): boolean { return flavour === 'java'; }"),
    valid('an unrelated object indexed with a language name', "const coffees = { java: 'dark', mocha: 'light' };\nexport const roast = coffees['java'];"),
    valid('an in test on an unrelated object with a language name', "const coffees = { java: 'dark', mocha: 'light' };\nexport const known = 'java' in coffees;"),
    valid('two languages compared with each other', 'export function same(a: Session, b: Session): boolean { return a.language === b.language; }'),
    valid('a language compared with undefined', 'export function given(l?: DebugLanguage): boolean { return l !== undefined; }'),
    valid('an enum of the same name declared elsewhere',
      "import { DebugLanguage as Other } from './other.js';\nexport function f(x: Other): boolean { return x === Other.JAVA || [Other.PYTHON].includes(x); }"),
    valid('comments and strings', "// if (language === 'python')\nexport const s = \"language === 'python'\";\nexport const t = `language === 'python'`;"),
    valid('a substring search for a language id in a string', 'export function f(message: string, s: Session): boolean { return message.includes(s.language); }'),
    // The boundary: an operand typed as a plain string carries no language type, and a
    // membership test through a function is not a membership call.
    valid('boundary: a string parameter', "export function f(language: string): boolean { return ['python', 'ruby'].includes(language) || language === 'go'; }"),
    valid('boundary: a constant widened to string', "const engine: string = 'python';\nexport function f(s: Session): boolean { return s.language === engine; }"),
    valid('boundary: a language cast to string', "export function f(s: Session): boolean { return (s.language as string) === 'ruby'; }"),
    valid('boundary: Reflect.has(table, language)', 'const table = { python: 1 };\nexport function f(s: Session): boolean { return Reflect.has(table, s.language); }'),
    valid('a branded string that is not the language type', "type Id = string & { readonly brand: 'id' };\nexport function f(id: Id): boolean { return id === ('python' as Id); }")
  ],
  invalid: [
    invalid('a membership test on a literal list', "export function f(s: Session): boolean { return ['python', 'ruby'].includes(s.language); }", '.includes()'),
    invalid("a membership test written list['includes'](…)", "export function f(s: Session): boolean { return ['python', 'ruby']['includes'](s.language); }", '.includes()'),
    invalid("a membership test written set['has'](…)", "export function f(s: Session): boolean { return new Set([DebugLanguage.PYTHON])['has'](s.language); }", '.has()'),
    invalid('a membership test written with a template-literal key', 'export function f(s: Session): boolean { return [DebugLanguage.GO][`indexOf`](s.language) >= 0; }', '.indexOf()'),
    invalid('a lookup table indexed by a language-typed key',
      'export function f(s: Session): number | undefined { return ({ python: 1, ruby: 2 } as Record<string, number>)[s.language]; }', 'index'),
    invalid('a comparison inside switch (true)',
      "export function f(s: Session): boolean { switch (true) { case s.language === 'python': return true; default: return false; } }", 'comparison'),
    invalid('an aliased literal', "const engine = 'python';\nexport function f(s: Session): boolean { return s.language === engine; }", 'comparison'),
    invalid('an enum comparison on a plain string', 'export function f(requested: string): boolean { return requested === DebugLanguage.PYTHON; }', 'comparison'),
    invalid('cases under a language-typed switch',
      "export function f(s: Session): number { switch (s.language) { case 'python': return 1; case DebugLanguage.RUBY: return 2; default: return 0; } }", 'case', 'case'),
    invalid('enum-member cases under a string switch',
      'export function f(lang: string): number { switch (lang) { case DebugLanguage.PYTHON: return 1; default: return 0; } }', 'case'),
    invalid('an in test with a language-typed key', 'const table = { python: 1 };\nexport function f(s: Session): boolean { return s.language in table; }', 'in'),
    invalid('a set of languages', 'export function f(s: Session): boolean { return new Set([DebugLanguage.PYTHON]).has(s.language); }', '.has()'),
    invalid('an index by an enum member', 'const table: Record<string, number> = {};\nexport const n = table[DebugLanguage.PYTHON];', 'index'),
    invalid('a parameter typed as the union of the enum values', "export function note(language: `${DebugLanguage}`): string { return language === 'go' ? 'exe' : ''; }", 'comparison'),
    invalid('a parameter typed as a union of language literals', "export function f(l: 'python' | 'ruby'): boolean { return l === 'python'; }", 'comparison'),
    invalid('a type parameter constrained to the language type', "export function f<L extends DebugLanguage>(l: L): boolean { return l === 'python'; }", 'comparison'),
    // The fifth review: the language type inside an intersection is still the language type.
    invalid('a comparison on an intersection with the language type',
      "type ContextualLanguage = DebugLanguage & { readonly tag?: never };\nexport function f(language: ContextualLanguage): boolean { return language === 'python'; }\nexport function caller(language: DebugLanguage): boolean { return f(language); }", 'comparison'),
    invalid('a membership test on an intersection with the language type',
      "type ContextualLanguage = DebugLanguage & { readonly tag?: never };\nexport function f(language: ContextualLanguage): boolean { return ['python', 'ruby'].includes(language); }", '.includes()'),
    invalid('a type parameter constrained to an intersection with the language type',
      "type ContextualLanguage = DebugLanguage & { readonly tag?: never };\nexport function f<L extends ContextualLanguage>(l: L): boolean { return l === DebugLanguage.GO; }", 'comparison'),
    invalid('a test against data, reported because its comment must say so',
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
