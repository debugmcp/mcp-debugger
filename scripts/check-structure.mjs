/**
 * Structure check: the adapter contract ratchet, and the comment each language branch carries.
 *
 * A review on 2026-11-24 counted how this codebase's structure had moved over eight weeks, and
 * every count had gone the wrong way while each change, read alone, looked careful. Two of
 * those counts are about the adapter contract: `AdapterPolicy` went from 73 members to 97, and
 * the members only one engine uses from 29 to 49. This script counts them, so a pull request
 * that adds one has to say so instead of slipping it in.
 *
 * Each fact is taken from the tool that is its authority:
 *   - the members of `AdapterPolicy` from the TypeScript checker's view of the type, over the
 *     program `tsconfig.typecheck.json` already type-checks;
 *   - which engine uses which member from the engines' real policy objects, loaded from source
 *     (esbuild, in memory) through the policy registry, with the descriptor getters called and
 *     their results read on every platform;
 *   - which places branch on a language from ESLint itself: the root eslint.config.js, named
 *     explicitly, over the files the `lint` script lints, with only the rule
 *     `structure/language-branch` on and inline configuration ignored, so no comment can take a
 *     site off the list. Each site must carry its own comment, read as a comment token by the
 *     parser ESLint uses and as a directive by ESLint's own directive parser
 *     (`checkBranchComments`). Each file of the scope must have the rule on, as ESLint resolves
 *     its configuration. A failure of either fails the check; there is no count to record.
 *
 * What this guard is, and exactly what it checks:
 *   - It exists so that structural debt is not added unnoticed. It is not a security boundary: its
 *     own files (the root eslint.config.js, this script, the plugin, the baseline) are the guard,
 *     and a change to one of them is reviewed as a change to the guard.
 *   - Sites: a site is what the rule reports when ESLint runs with inline configuration ignored.
 *     The rule recognises an operand whose type is the language type (the enum, one of its
 *     members, a union of its values as string literals), a nullable form of it, an
 *     intersection one of whose parts is it, or a type parameter constrained to one of these.
 *     A union counts only when every member of it is a language value (null, undefined and
 *     void aside): one that mixes the language type with another type
 *     (`DebugLanguage | number`) is not recognised. A language widened to a plain string (a
 *     parameter, a cast) is not recognised, and neither is a branch form outside the rule's
 *     list. The rule reads the type the checker resolves, so a mapped or conditional type
 *     counts when it resolves to the language type. Those are boundaries of the rule, not
 *     promises.
 *   - Scope: every source file of the TypeScript program under src/ and packages/shared/src/ is
 *     linted with the rule on, except the files listed by path in the configuration
 *     (`languageBranchExempt`). Declaration files and anything under a node_modules directory
 *     are not source files of the scope.
 *   - Comments: every site carries its own directive with a reason. No comment, no nested
 *     configuration and no ignore file removes a site from the list.
 *   - The audited result is `npm run lint` and `npm run structure:check`; a bare
 *     `npx eslint <file>` run from a subdirectory looks its configuration up from there and can
 *     differ.
 *
 * A session's state is not guarded here in any form (a direct assignment, a call of the store's
 * setter, a new call of the state gate); that is tracked in #1362.
 *
 * Measures:
 *   AdapterPolicy members   the contract every adapter is written against
 *   one-adapter members     members exactly one engine's policy uses
 *
 * A check reports one of four things per measure, and only the first is called debt:
 *   growth     the count went up: exit 1, names the new items. `--update` refuses it; it is
 *              recorded only with `--update --accept-growth "<reason>"`, which writes each
 *              accepted item and the reason into the baseline, so the diff shows both.
 *   reduction  the count went down: exit 1 until `--update` re-records it (progress).
 *   change     same count, different items (a rename): passes, with a notice; `--update`
 *              re-records it.
 *   (exit 2)   the analysis could not be done: a source that does not parse or type-check,
 *              a policy that could not be loaded or throws, an anchor that could not be
 *              resolved, a corrupt baseline, a lint script this check cannot read or that does
 *              not pin eslint.config.js, an ESLint run that failed or found no file the
 *              language rule is on for.
 * A language branch without its own comment, or a file of the minimum scope without the rule,
 * fails with exit 1 in the default mode (the baseline modes do not run that check). A stale
 * comment is the lint run's to report (`reportUnusedDisableDirectives`).
 *
 * Modes:
 *   (default)                      compare the tree with tests/structure-baseline.json, and
 *                                  check every language branch's comment
 *   --update [--accept-growth why] re-record reductions and changes; growth only with a reason
 *   --init                         write a first baseline (refused when one exists)
 *   --list                         print every member and its users and every branch with its
 *                                  reason, then check as usual
 *
 * Exit codes: 0 clean (notices allowed), 1 growth, reduction, a branch without its comment or a
 * narrowed scope, 2 the check could not be run.
 */
import fs from 'fs';
import path from 'path';
import { createRequire, SourceMap } from 'module';
import { fileURLToPath, pathToFileURL } from 'url';
import { isMain } from './lib/is-main.mjs';

/** Recorded counts and items, relative to the repo root (beside the test-typing baseline). */
export const BASELINE_FILE = 'tests/structure-baseline.json';

/** The program the analysis reads: the one `npm run typecheck` already checks. */
export const CONFIG_FILE = 'tsconfig.typecheck.json';

const UPDATE_COMMAND = 'pnpm run structure:update';
const ACCEPT_COMMAND = `${UPDATE_COMMAND} -- --accept-growth "<why the contract must grow>"`;
const RESTORE_BASELINE =
  `--update needs the recorded counts to know what grew, so it cannot repair a broken baseline. ` +
  `Restore it and re-run: git checkout origin/main -- ${BASELINE_FILE}`;

/** The core: the server's own sources and the shared package, where the contract is read. */
const SOURCE_ROOTS = ['src', 'packages/shared/src'];

/** Where the anchors are exported from. Each is resolved through the checker, never by text. */
const SHARED_INDEX = 'packages/shared/src/index.ts';

/**
 * The mock adapter's language. Its policy is the test infrastructure's stand-in, not an
 * engine: a member it shares with one engine is still that engine's quirk.
 */
const TEST_DOUBLE_LANGUAGE = 'mock';

export const MEASURES = [
  {
    id: 'policyMembers',
    label: 'AdapterPolicy members',
    advice:
      'A new member widens the contract every adapter is written against. Express the behaviour ' +
      'through an existing member if one fits.'
  },
  {
    id: 'oneAdapterMembers',
    label: 'AdapterPolicy members used by one adapter',
    advice:
      "A member that only one engine's policy uses is that engine's quirk entering the core's " +
      'contract. Express it through an existing member, or keep it inside the adapter.'
  }
];

/** A check that cannot be run: reported with exit code 2, never as a ratchet result. */
export class StructureError extends Error {}

/**
 * Is this repo-relative, forward-slash path a core source? Hand-written TypeScript under the
 * source roots; tests and generated files are not shipped source.
 */
function isSourcePath(file) {
  if (!SOURCE_ROOTS.some(root => file.startsWith(`${root}/`))) return false;
  if (!file.endsWith('.ts') || file.endsWith('.d.ts')) return false;
  if (/\.(test|spec)\.ts$/.test(file)) return false;
  return !file.split('/').some(part => ['node_modules', 'dist', 'tests', '__tests__'].includes(part));
}

// ---------------------------------------------------------------------------
// The program
// ---------------------------------------------------------------------------

const require = createRequire(import.meta.url);
let typescript;

/** The TypeScript compiler API, from the repo's own devDependency. */
function tsApi() {
  if (!typescript) {
    try {
      typescript = require('typescript');
    } catch (error) {
      throw new StructureError(`Cannot load typescript -- run 'pnpm install' first.\n${describe(error)}`);
    }
  }
  return typescript;
}

/**
 * Parsed lib files, shared between programs in one process (the unit tests build many). A
 * parsed and bound lib file does not depend on the program that loaded it, which is how the
 * language service's document registry shares them too.
 */
const libCache = new Map();

function formatDiagnostics(ts, diagnostics, root, limit = 10) {
  const lines = diagnostics.slice(0, limit).map(d => {
    const text = ts.flattenDiagnosticMessageText(d.messageText, ' ');
    if (!d.file || d.start === undefined) return `  ${text}`;
    const { line } = d.file.getLineAndCharacterOfPosition(d.start);
    return `  ${relative(root, d.file.fileName)}:${line + 1}  ${text}`;
  });
  if (diagnostics.length > limit) lines.push(`  ... and ${diagnostics.length - limit} more`);
  return lines.join('\n');
}

function relative(root, fileName) {
  return path.relative(root, fileName).split(path.sep).join('/').replace(/\\/g, '/');
}

/**
 * The checker's program over `tsconfig.typecheck.json`, refused when the core does not parse
 * or does not type-check: the rules below read types, and on a program tsc rejects they would
 * be guesses.
 */
function createAnalysisProgram(root) {
  const ts = tsApi();
  const configPath = path.join(root, CONFIG_FILE);
  if (!fs.existsSync(configPath)) throw new StructureError(`Missing ${CONFIG_FILE}: the analysis reads that program.`);

  const configErrors = [];
  const parsed = ts.getParsedCommandLineOfConfigFile(configPath, {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: diagnostic => configErrors.push(diagnostic)
  });
  if (!parsed || configErrors.length > 0 || parsed.errors.length > 0) {
    throw new StructureError(`${CONFIG_FILE} could not be read:\n${formatDiagnostics(ts, [...configErrors, ...(parsed?.errors ?? [])], root)}`);
  }

  const host = ts.createCompilerHost(parsed.options, true);
  const libDir = path.dirname(require.resolve('typescript')).split(path.sep).join('/');
  const readSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) => {
    const normalized = fileName.split(path.sep).join('/');
    if (!normalized.startsWith(`${libDir}/`)) return readSourceFile(fileName, languageVersion, onError, shouldCreate);
    const key = `${normalized}|${JSON.stringify(languageVersion)}`;
    if (!libCache.has(key)) libCache.set(key, readSourceFile(fileName, languageVersion, onError, shouldCreate));
    return libCache.get(key);
  };

  const program = ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options, host });
  const files = new Map();
  for (const sf of program.getSourceFiles()) files.set(relative(root, sf.fileName), sf);
  const scope = [...files.entries()].filter(([file]) => isSourcePath(file)).map(([, sf]) => sf);

  const syntax = scope.flatMap(sf => program.getSyntacticDiagnostics(sf));
  if (syntax.length > 0) {
    throw new StructureError(`A source does not parse, so nothing in it can be counted:\n${formatDiagnostics(ts, syntax, root)}`);
  }
  const semantic = [
    ...program.getOptionsDiagnostics(),
    ...program.getGlobalDiagnostics(),
    ...scope.flatMap(sf => program.getSemanticDiagnostics(sf))
  ];
  if (semantic.length > 0) {
    throw new StructureError(
      `The analysis reads the type checker, and it reports errors in the files the analysis reads. ` +
      `Fix them first (pnpm run typecheck):\n${formatDiagnostics(ts, semantic, root)}`
    );
  }
  return { ts, program, checker: program.getTypeChecker(), root, files, scope };
}

/** An export of a module, resolved through the checker (aliases followed). */
function moduleExport(an, file, name, why) {
  const { ts, checker } = an;
  const sf = an.files.get(file);
  const moduleSymbol = sf && checker.getSymbolAtLocation(sf);
  const found = moduleSymbol && checker.getExportsOfModule(moduleSymbol).find(symbol => symbol.name === name);
  if (!found) {
    throw new StructureError(
      `${file} does not export '${name}', which ${why}. If it moved or was renamed, update the ` +
      'anchor in scripts/check-structure.mjs.'
    );
  }
  return found.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(found) : found;
}

function findAnchors(an) {
  const { checker } = an;
  const policySymbol = moduleExport(an, SHARED_INDEX, 'AdapterPolicy', 'the contract measures read');
  const registrySymbol = moduleExport(an, SHARED_INDEX, 'getPolicyForLanguage', 'the engines are loaded through');
  const languageSymbol = moduleExport(an, SHARED_INDEX, 'DebugLanguage', 'lists the engines');
  return {
    policyType: checker.getDeclaredTypeOfSymbol(policySymbol),
    registryFile: registrySymbol.valueDeclaration?.getSourceFile().fileName,
    languageFile: languageSymbol.valueDeclaration?.getSourceFile().fileName
  };
}

// ---------------------------------------------------------------------------
// The contract, and how the core reads it
// ---------------------------------------------------------------------------

function unwrap(ts, node) {
  while (
    node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) ||
      ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node))
  ) {
    node = node.expression;
  }
  return node;
}

function nameText(ts, name) {
  if (!name) return undefined;
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteral(name) ||
    ts.isNoSubstitutionTemplateLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  return undefined;
}

/** Is this expression on the receiving side of an assignment (directly or in a pattern)? */
function isAssignmentTarget(ts, node) {
  let child = node;
  for (let parent = node.parent; parent; child = parent, parent = parent.parent) {
    if (ts.isParenthesizedExpression(parent) || ts.isArrayLiteralExpression(parent) || ts.isSpreadElement(parent) ||
      ts.isSpreadAssignment(parent) || ts.isShorthandPropertyAssignment(parent)) continue;
    if (ts.isPropertyAssignment(parent) && parent.initializer === child) continue;
    if (ts.isObjectLiteralExpression(parent)) continue;
    if (ts.isBinaryExpression(parent)) {
      const kind = parent.operatorToken.kind;
      return kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment && parent.left === child;
    }
    if (ts.isForOfStatement(parent) || ts.isForInStatement(parent)) return parent.initializer === child;
    return false;
  }
  return false;
}

function isBooleanType(ts, type) {
  const parts = type.isUnion() ? type.types : [type];
  return parts.length > 0 && parts.every(part => part.flags & ts.TypeFlags.BooleanLike);
}

/**
 * The contract: every property of the `AdapterPolicy` type (inherited ones included), plus
 * every optional property of the object a descriptor getter returns, named `getter().field`.
 * A descriptor getter is a member callable with no arguments that returns an object. Its
 * optional properties are switches each engine sets or leaves out on its own, exactly like an
 * optional member of the interface; its required properties are the value every implementer
 * must give, counted once as the getter. The optional properties of an object-valued member are
 * switches in the same way, named `member.field` (`logpoints.toWire`), in whichever variant of a
 * union they are declared. Properties of a switch's value (`exceptionFilters.uncaught`) are that
 * value's shape, not further switches.
 */
function contractMembers(an, anchors) {
  const { ts, checker } = an;
  const properties = checker.getPropertiesOfType(anchors.policyType);
  if (properties.length === 0) throw new StructureError('The AdapterPolicy type has no members.');
  const members = [];
  // Keep owners even when all their fields are required, for the outside-keys report.
  members.owners = [];
  const addFields = (owner, objectType) => {
    const fields = new Map();
    const declared = new Set();
    let hasRecord = false;
    for (const part of objectType.isUnion() ? objectType.types : [objectType]) {
      if (!(part.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) ||
        part.getCallSignatures().length || part.getConstructSignatures().length) continue;
      // Collections can contribute legal keys to a union, but never switches.
      const record = !checker.getIndexInfoOfType(part, ts.IndexKind.Number);
      if (record) hasRecord = true;
      else owner.numberIndex = true;
      if (checker.getIndexInfoOfType(part, ts.IndexKind.String)) owner.stringIndex = true;
      for (const field of checker.getPropertiesOfType(part)) {
        declared.add(field.name);
        if (record) fields.set(field.name, [...(fields.get(field.name) ?? []), field]);
      }
    }
    if (!hasRecord) return;
    owner.declared = declared;
    members.owners.push(owner);
    for (const [name, symbols] of fields) {
      if (!symbols.some(symbol => symbol.flags & ts.SymbolFlags.Optional)) continue;
      members.push({
        key: `${owner.prefix}.${name}`,
        owner,
        field: name,
        decls: [...new Set(symbols.flatMap(symbol => symbol.declarations ?? []))],
        boolean: symbols.every(symbol => isBooleanType(ts, checker.getNonNullableType(checker.getTypeOfSymbol(symbol))))
      });
    }
  };
  for (const property of properties) {
    const type = checker.getNonNullableType(checker.getTypeOfSymbol(property));
    members.push({ key: property.name, name: property.name, decls: property.declarations ?? [], boolean: isBooleanType(ts, type) });
    addFields({ name: property.name, prefix: property.name, called: false }, type);
    const signatures = type.getCallSignatures();
    if (signatures.length !== 1) continue;
    const [signature] = signatures;
    if (signature.parameters.some(param => !param.valueDeclaration || !checker.isOptionalParameter(param.valueDeclaration))) continue;
    const returned = checker.getNonNullableType(signature.getReturnType());
    addFields({ name: property.name, prefix: `${property.name}()`, called: true }, returned);
  }
  return members;
}

/**
 * How the code reads each member, which decides what an explicit `false` means.
 *
 * A read is a *truth test* when only the value's truthiness can matter: an `if`/`while`/`?:`
 * condition, an operand of `!`, a comparison with `true`, or an operand of `&&`/`||` that is
 * itself in a truth test. For a boolean member whose every read is a truth test, `false`
 * behaves exactly as leaving the member out, so setting it `false` is not a use. Any other
 * read (`=== false`, `typeof … === 'boolean'`, `??`, passing the value on, destructuring) can
 * tell `false` from absent, and so can a member nothing reads: there `false` counts as a use.
 */
function classifyReads(an, members) {
  const { ts, checker } = an;
  const byDecl = new Map();
  for (const member of members) for (const decl of member.decls) {
    byDecl.set(decl, [...(byDecl.get(decl) ?? []), member]);
  }
  const names = new Set(members.map(member => member.field ?? member.name));
  const reads = new Map(members.map(member => [member.key, { reads: 0, valueReads: 0 }]));

  // A read through a policy constant (`JsDebugAdapterPolicy.matchesAdapter`, whose type
  // `satisfies` keeps literal) resolves to the policy literal's own property. Its contextual
  // type is the contract, so the contract member is one lookup away.
  const viaLiteral = new Map();
  const memberOfDeclaration = decl => {
    if (byDecl.has(decl)) return byDecl.get(decl);
    if (viaLiteral.has(decl)) return viaLiteral.get(decl);
    let member;
    if ((ts.isPropertyAssignment(decl) || ts.isShorthandPropertyAssignment(decl) || ts.isMethodDeclaration(decl)) &&
      ts.isObjectLiteralExpression(decl.parent)) {
      const contextual = checker.getContextualType(decl.parent);
      const name = nameText(ts, decl.name);
      const property = contextual && name && checker.getPropertyOfType(contextual, name);
      member = property?.declarations?.map(d => byDecl.get(d)).find(Boolean);
    }
    viaLiteral.set(decl, member);
    return member;
  };
  const candidatesOf = symbol => symbol?.declarations?.map(memberOfDeclaration).find(Boolean);
  const memberOf = (symbol, receiver) => {
    const candidates = candidatesOf(symbol);
    if (!candidates || candidates.length === 1) return candidates?.[0];
    // Several owners share this field declaration. Follow local aliases back to the
    // policy access, leaving ambiguous reads unattributed instead of guessing an owner.
    let source = unwrap(ts, receiver);
    const seen = new Set();
    while (source && ts.isIdentifier(source) && !seen.has(source)) {
      seen.add(source);
      const decl = checker.getSymbolAtLocation(source)?.valueDeclaration;
      if (!decl || !ts.isVariableDeclaration(decl)) break;
      source = unwrap(ts, decl.initializer);
    }
    if (!source) return;
    const called = ts.isCallExpression(source);
    const access = called ? unwrap(ts, source.expression) : source;
    const key = ts.isPropertyAccessExpression(access) ? access.name :
      ts.isElementAccessExpression(access) ? access.argumentExpression : access;
    const policyMember = candidatesOf(checker.getSymbolAtLocation(key))?.find(candidate => !candidate.owner);
    if (policyMember) return candidates.find(candidate =>
      candidate.owner?.name === policyMember.name && candidate.owner.called === called);
  };

  const truthTest = node => {
    let current = node;
    while (current.parent && (ts.isParenthesizedExpression(current.parent) || ts.isNonNullExpression(current.parent))) current = current.parent;
    const parent = current.parent;
    if (!parent) return false;
    if ((ts.isIfStatement(parent) || ts.isWhileStatement(parent) || ts.isDoStatement(parent)) && parent.expression === current) return true;
    if (ts.isForStatement(parent) && parent.condition === current) return true;
    if (ts.isConditionalExpression(parent) && parent.condition === current) return true;
    if (ts.isPrefixUnaryExpression(parent) && parent.operator === ts.SyntaxKind.ExclamationToken) return true;
    if (ts.isBinaryExpression(parent)) {
      const kind = parent.operatorToken.kind;
      if (kind === ts.SyntaxKind.AmpersandAmpersandToken || kind === ts.SyntaxKind.BarBarToken) return truthTest(parent);
      if (kind === ts.SyntaxKind.EqualsEqualsEqualsToken || kind === ts.SyntaxKind.ExclamationEqualsEqualsToken) {
        const other = parent.left === current ? parent.right : parent.left;
        return unwrap(ts, other).kind === ts.SyntaxKind.TrueKeyword;
      }
    }
    return false;
  };

  const record = (member, node, valueRead) => {
    const entry = reads.get(member.key);
    entry.reads += 1;
    if (valueRead || !truthTest(node)) entry.valueReads += 1;
  };

  for (const sf of an.scope) {
    const visit = node => {
      if (ts.isPropertyAccessExpression(node) && names.has(node.name.text) && !isAssignmentTarget(ts, node)) {
        const member = memberOf(checker.getSymbolAtLocation(node.name), node.expression);
        if (member) record(member, node, false);
      } else if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression) &&
        names.has(node.argumentExpression.text) && !isAssignmentTarget(ts, node)) {
        const member = memberOf(checker.getSymbolAtLocation(node.argumentExpression), node.expression);
        if (member) record(member, node, false);
      } else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
        const name = nameText(ts, node.propertyName ?? node.name);
        if (name && names.has(name)) {
          const member = memberOf(checker.getPropertyOfType(checker.getTypeAtLocation(node.parent), name), node.parent.parent.initializer);
          if (member) record(member, node, true);
        }
      }
      node.forEachChild(visit);
    };
    visit(sf);
  }
  return reads;
}

// ---------------------------------------------------------------------------
// The engines, and who uses what
// ---------------------------------------------------------------------------

/** The bundle's data: URL in an error message, with the "..." Node may cut it off with. */
const BUNDLE_URL = /data:text\/javascript;base64,[A-Za-z0-9+/=]+(?:\.\.\.)?/g;

/**
 * The message for a bundle that does not load. The bundle is the guard's, so the place is
 * mapped back to the source file through the bundle's map, the data: URL is not printed, and
 * the message says which side the failure is likely on without asking anyone to accept a count.
 */
function loadFailure(an, error, map) {
  const stack = error instanceof Error ? String(error.stack ?? error.message) : String(error);
  let where = 'a module the policy registry imports (the error carries no place in the bundle)';
  const frame = /data:text\/javascript;base64,[A-Za-z0-9+/=]+:(\d+):(\d+)/.exec(stack);
  if (frame && map) {
    try {
      const entry = new SourceMap(JSON.parse(map)).findEntry(Number(frame[1]) - 1, Number(frame[2]) - 1);
      if (entry?.originalSource) {
        const source = entry.originalSource.startsWith('file:') ? fileURLToPath(entry.originalSource) : path.resolve(an.root, entry.originalSource);
        where = `${relative(an.root, source)}:${entry.originalLine + 1}`;
      }
    } catch {
      // The place stays general; the error below still says what failed.
    }
  }
  return [
    'The guard could not load the engine policies, so neither contract count was measured and nothing was compared or recorded.',
    `  where: ${where}`,
    `  error: ${describe(error).replace(BUNDLE_URL, "<the data: URL of the guard's bundle>")}`,
    "The guard runs the policies from its own in-memory bundle (esbuild, imported from a data: URL), not the way the build",
    'runs them, and code that is correct there can fail here: anything that reads import.meta.url while its module loads',
    "(createRequire, fileURLToPath) is handed a data: URL. If that is what happened, the cause is the guard's loader, not",
    'your code: report it so the loader can be changed. If the policy also fails when the server starts, fix it there.'
  ].join('\n');
}

/** Load the policy registry from source and evaluate it: the real objects the engines export. */
async function loadEnginePolicies(an, anchors) {
  let esbuild;
  try {
    esbuild = require('esbuild');
  } catch (error) {
    throw new StructureError(`Cannot load esbuild -- run 'pnpm install' first.\n${describe(error)}`);
  }
  if (!anchors.registryFile || !anchors.languageFile) throw new StructureError('Cannot locate the policy registry or DebugLanguage source.');
  const specifier = file => JSON.stringify(file.split(path.sep).join('/'));
  let code;
  let map;
  try {
    const result = esbuild.buildSync({
      stdin: {
        contents:
          `export { getPolicyForLanguage } from ${specifier(anchors.registryFile)};\n` +
          `export { DebugLanguage } from ${specifier(anchors.languageFile)};\n`,
        resolveDir: an.root,
        loader: 'ts',
        sourcefile: 'structure-policies.ts'
      },
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      write: false,
      logLevel: 'silent',
      tsconfig: path.join(an.root, CONFIG_FILE),
      // Nothing is written: the outfile only names the bundle, so its map can say where a load
      // failure is in the sources.
      outfile: path.join(an.root, 'structure-policies.js'),
      sourcemap: 'external'
    });
    code = result.outputFiles.find(output => output.path.endsWith('.js')).text.replace(/\n\/\/# sourceMappingURL=\S+\s*$/, '\n');
    map = result.outputFiles.find(output => output.path.endsWith('.js.map'))?.text;
  } catch (error) {
    throw new StructureError(
      `The guard could not bundle the engine policies from source, so neither contract count was measured and ` +
      `nothing was compared or recorded:\n${describe(error)}`
    );
  }

  let registry;
  try {
    registry = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
  } catch (error) {
    throw new StructureError(loadFailure(an, error, map));
  }

  const fallback = registry.getPolicyForLanguage('\u0000structure-guard:no-such-language');
  const engines = [];
  const seen = new Set();
  for (const language of Object.values(registry.DebugLanguage)) {
    if (typeof language !== 'string' || language === TEST_DOUBLE_LANGUAGE) continue;
    const policy = registry.getPolicyForLanguage(language);
    if (!policy || policy === fallback) {
      throw new StructureError(`The registry answers '${language}' with the fallback policy: that engine has no policy to count.`);
    }
    if (seen.has(policy)) continue;
    seen.add(policy);
    engines.push({ name: typeof policy.name === 'string' ? policy.name : language, language, policy });
  }
  if (engines.length === 0) throw new StructureError('The registry returned no engine policies.');
  return engines;
}

/**
 * The platforms an engine's members are read on. A getter may answer from the host
 * (`stopsOnUncaughtWithoutFilter: process.platform !== 'win32'`), and the recorded baseline
 * must not depend on which machine recorded it, so the members are read once per platform with
 * `process.platform` set to it, and a member set on any of them is used.
 */
const PLATFORMS = ['darwin', 'linux', 'win32'];

function onPlatform(platform, fn) {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...descriptor, value: platform });
  try {
    return fn();
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
  }
}

/**
 * What one engine's policy says on the platform that is active: each member's value and the
 * keys it sets, copied out while the platform is active. A getter that mutates and returns one
 * shared descriptor would otherwise show every platform its last platform's values.
 */
function readEngine(engine, members, platform) {
  const values = new Map();
  const keys = new Set(Object.keys(engine.policy));
  for (const member of members) if (!member.owner) values.set(member.key, engine.policy[member.name]);
  for (const owner of members.owners) {
    let result = engine.policy[owner.name];
    if (owner.called) {
      if (typeof result !== 'function') continue;
      try {
        result = result.call(engine.policy);
      } catch (error) {
        throw new StructureError(`${engine.name}'s ${owner.name}() threw when called with no arguments on ${platform}: ${describe(error)}`);
      }
    }
    if (result === null || typeof result !== 'object') continue;
    if (!owner.stringIndex) for (const key of Object.keys(result)) {
      if (owner.declared.has(key) || (owner.numberIndex && String(Number(key)) === key)) continue;
      keys.add(`${owner.prefix}.${key}`);
    }
    for (const member of members) if (member.owner === owner) values.set(member.key, result[member.field]);
  }
  return { values, keys };
}

/**
 * Who uses each member. An engine uses a member when its policy object (after every spread and
 * helper has been applied, because this is the object itself) has it set to a value other than
 * `undefined` on some platform; for a field, when the object the member holds or its getter
 * returns does. `false` is a use except where every read of a boolean member is a truth test
 * (`classifyReads`).
 */
function memberUsage(members, reads, engines) {
  const usersOf = new Map(members.map(member => [member.key, []]));
  const declared = new Set(members.filter(member => !member.owner).map(member => member.name));
  const isUse = (member, value) => {
    if (value === undefined) return false;
    const stat = reads.get(member.key);
    const falseIsAbsent = member.boolean && stat.reads > 0 && stat.valueReads === 0;
    return !(value === false && falseIsAbsent);
  };
  const outside = [];
  for (const engine of engines) {
    const views = PLATFORMS.map(platform => onPlatform(platform, () => readEngine(engine, members, platform)));
    for (const member of members) {
      if (views.some(view => isUse(member, view.values.get(member.key)))) usersOf.get(member.key).push(engine.name);
    }
    // Keys the engine sets that the contract does not declare: on the policy, in an object it
    // holds, or in what a descriptor getter returns.
    const keys = new Set(views.flatMap(view => [...view.keys]));
    outside.push(...[...keys].filter(key => !declared.has(key)).map(key => `${engine.name}: ${key}`));
  }
  return { usersOf, outside };
}

/**
 * Count everything.
 *
 * @param {string} root repo root
 */
export async function measure(root) {
  const an = createAnalysisProgram(root);
  const anchors = findAnchors(an);
  const members = contractMembers(an, anchors);
  const reads = classifyReads(an, members);
  const engines = await loadEnginePolicies(an, anchors);
  const { usersOf, outside } = memberUsage(members, reads, engines);
  const falseIsAbsent = member => member.boolean && reads.get(member.key).reads > 0 && reads.get(member.key).valueReads === 0;

  return {
    // Every source file of the program under the source roots, declaration files and anything
    // under node_modules aside, whatever its extension: the language-branch check's scope.
    sources: [...an.files.entries()]
      .filter(([file, sf]) => SOURCE_ROOTS.some(dir => file.startsWith(`${dir}/`)) && !sf.isDeclarationFile && !file.split('/').includes('node_modules'))
      .map(([file]) => file).sort(byText),
    items: {
      policyMembers: members.map(member => ({ key: member.key, users: usersOf.get(member.key) })),
      oneAdapterMembers: members.filter(member => usersOf.get(member.key).length === 1).map(member => {
        const [policy] = usersOf.get(member.key);
        return { key: `${member.key} [${policy}]`, member: member.key, policy };
      })
    },
    contract: {
      engines: engines.map(engine => engine.name),
      usersOf,
      unread: members.filter(member => reads.get(member.key).reads === 0).map(member => member.key),
      falseIsAbsent: members.filter(falseIsAbsent).map(member => member.key),
      falseIsAUse: members.filter(member => member.boolean && !falseIsAbsent(member)).map(member => member.key),
      outside
    }
  };
}

// ---------------------------------------------------------------------------
// Language branches: each one carries its own comment
// ---------------------------------------------------------------------------

/** The lint rule whose sites must each carry their own comment. */
const BRANCH_RULE = 'structure/language-branch';

/**
 * The one ESLint configuration. Both entry points name it, so neither looks one up from a file's
 * directory and a nested config cannot change what either sees: the `lint` script passes
 * `--config` with it (checked below), and the run here passes it as `overrideConfigFile`.
 */
const ESLINT_CONFIG = 'eslint.config.js';

/**
 * The guard's minimum scope: every source file of the TypeScript program under the source roots
 * (`measure().sources`), except the files the root configuration lists one by one in its export
 * `languageBranchExempt`. That list is the one copy: the configuration's rule block ignores it,
 * and this check reads it from there. The rule must be on as an error for each file in scope, in
 * the configuration ESLint resolves for it; it may be on for more.
 */
const EXEMPT_EXPORT = 'languageBranchExempt';

const BRANCH_COMMENT_FORM = '// eslint-disable-next-line structure/language-branch -- <what it is for; what would remove it>';

/**
 * A reason must be a sentence, not a token. Every reason in the tree says what the branch is for
 * and what would remove it, and the shortest is 78 characters. Four words and 24 characters
 * reject a token (`x`, `legacy`, `TODO`, `see #123`, `python only`) and ask for no prose.
 */
const REASON_MIN_WORDS = 4;
const REASON_MIN_LENGTH = 24;

/**
 * What the `lint` script lints, read from `package.json`: its patterns, and the configuration it
 * pins. The audit lints the same patterns, so a site anywhere the ordinary lint has the rule on
 * gets its comment checked. A script of any other shape is not read by guessing.
 */
function lintTargets(root) {
  const unreadable = why => new StructureError(
    `The lint script in package.json is not one this check can read (${why}), so it cannot audit what lint covers. ` +
    `It must be: eslint --config ${ESLINT_CONFIG} "<pattern>" ...`
  );
  let script;
  try {
    script = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf-8')).scripts?.lint;
  } catch (error) {
    throw unreadable(describe(error));
  }
  if (typeof script !== 'string') throw unreadable('there is no lint script');
  const words = [...script.matchAll(/"([^"]*)"|(\S+)/g)].map(match => match[1] ?? match[2]);
  if (words[0] !== 'eslint') throw unreadable(`it does not run eslint: ${script}`);
  let config;
  const patterns = [];
  for (let i = 1; i < words.length; i++) {
    if (words[i] === '--config' || words[i] === '-c') config = words[++i];
    else if (words[i].startsWith('--config=')) config = words[i].slice('--config='.length);
    else if (words[i].startsWith('-')) throw unreadable(`it passes ${words[i]}`);
    else patterns.push(words[i]);
  }
  if (config !== ESLINT_CONFIG) {
    throw unreadable(`it does not pin the configuration with --config ${ESLINT_CONFIG}, so lint and this check could resolve different ones`);
  }
  if (patterns.length === 0) throw unreadable('it names no files');
  return patterns;
}

/** The exemption list, imported from the root configuration (a fresh copy on every call). */
async function exemptFiles(root) {
  const unread = why => new StructureError(
    `${ESLINT_CONFIG} must export ${EXEMPT_EXPORT}, the files the language-branch rule does not cover, as an array of ` +
    `repo-relative paths (${why}), so the guard's scope is not known.`
  );
  let config;
  try {
    // The query keeps a configuration edited since the last import in this process from being
    // read from the module cache.
    config = await import(`${pathToFileURL(path.join(root, ESLINT_CONFIG)).href}?structure-check=${Date.now()}-${Math.random()}`);
  } catch (error) {
    throw unread(`it could not be imported: ${describe(error)}`);
  }
  const list = config[EXEMPT_EXPORT];
  if (!Array.isArray(list) || list.some(entry => typeof entry !== 'string' || entry === '' || entry !== entry.replace(/\\/g, '/'))) {
    throw unread('it is missing or not a list of forward-slash paths');
  }
  return new Set(list);
}

/**
 * Every language branch, as ESLint reports it with the root configuration, only the language rule
 * on, and inline configuration ignored: no `eslint-disable` of any kind, and no
 * `/* eslint structure/language-branch: "off" *\/`, can take a site off this list. Also every
 * file of the minimum scope that the configuration leaves without the rule.
 */
async function languageBranchSites(root, sources) {
  let ESLint;
  try {
    ({ ESLint } = require('eslint'));
  } catch (error) {
    throw new StructureError(`Cannot load eslint -- run 'pnpm install' first.\n${describe(error)}`);
  }
  const notListed = 'so the language branches were not listed';
  const patterns = lintTargets(root);
  if (!fs.existsSync(path.join(root, ESLINT_CONFIG))) throw new StructureError(`Missing ${ESLINT_CONFIG}, ${notListed}.`);
  const eslint = new ESLint({
    cwd: root,
    overrideConfigFile: path.join(root, ESLINT_CONFIG),
    allowInlineConfig: false,
    ruleFilter: ({ ruleId }) => ruleId === BRANCH_RULE,
    // typescript-eslint infers a "single run" from CI=true and then keeps its programs for the
    // life of the process; a second run in the same process (the unit tests, an editor host)
    // would read the first run's program. Every run here reads the tree as it is now.
    overrideConfig: { languageOptions: { parserOptions: { disallowAutomaticSingleRunInference: true } } }
  });
  let results;
  try {
    results = await eslint.lintFiles(patterns);
  } catch (error) {
    throw new StructureError(`ESLint could not run over the lint script's files, ${notListed}:\n${describe(error)}`);
  }
  const fatal = results.flatMap(result => result.messages.filter(message => message.fatal)
    .map(message => `  ${relative(root, result.filePath)}:${message.line ?? 0}  ${message.message}`));
  if (fatal.length > 0) throw new StructureError(`ESLint could not lint every file, ${notListed}:\n${fatal.slice(0, 10).join('\n')}`);
  // The rule's own setup messages (the language enum is not where its options say) are not sites.
  const setup = results.flatMap(result => result.messages.filter(message => message.ruleId === BRANCH_RULE && message.messageId !== 'branch')
    .map(message => `  ${relative(root, result.filePath)}:${message.line}  ${message.message}`));
  if (setup.length > 0) throw new StructureError(`${BRANCH_RULE} could not run as configured, ${notListed}:\n${setup.slice(0, 3).join('\n')}`);

  // ESLint is asked for each file's resolved configuration; it is never re-read here.
  const configOf = new Map();
  const resolved = async file => {
    if (!configOf.has(file)) configOf.set(file, await eslint.calculateConfigForFile(path.join(root, file)));
    return configOf.get(file);
  };
  const ruleOn = config => {
    const setting = config?.rules?.[BRANCH_RULE];
    const severity = Array.isArray(setting) ? setting[0] : setting;
    return severity === 2 || severity === 'error';
  };
  const linted = new Set(results.map(result => relative(root, result.filePath)));
  let on = 0;
  for (const file of linted) if (ruleOn(await resolved(file))) on += 1;
  if (on === 0) throw new StructureError(`No file has ${BRANCH_RULE} on as an error in ${ESLINT_CONFIG}, ${notListed}.`);

  const exempt = await exemptFiles(root);
  const narrowed = [];
  for (const file of [...exempt].filter(entry => !sources.includes(entry)).sort(byText)) {
    narrowed.push(`  ${file}  is listed in ${EXEMPT_EXPORT} but is no source file of the TypeScript program: remove it from the list`);
  }
  for (const file of sources.filter(source => !exempt.has(source))) {
    if (!linted.has(file)) narrowed.push(`  ${file}  is not among the lint script's files: the guard's scope was narrowed`);
    else if (!ruleOn(await resolved(file))) narrowed.push(`  ${file}  has no ${BRANCH_RULE} error in ${ESLINT_CONFIG}: the guard's scope was narrowed in the configuration`);
  }

  const sites = results.flatMap(result => result.messages.filter(message => message.ruleId === BRANCH_RULE && message.messageId === 'branch').map(message => ({
    file: relative(root, result.filePath),
    line: message.line,
    form: /specific language \((.+?)\) puts/.exec(message.message)?.[1] ?? 'branch'
  })));
  const parserOf = new Map();
  for (const file of new Set(sites.map(site => site.file))) parserOf.set(file, (await resolved(file))?.languageOptions?.parser);
  return { sites, narrowed, parserOf };
}

/**
 * Each site on line L must have, on line L-1, a comment token, taken from the parser ESLint uses
 * for the file, of the line kind and alone on its line, that ESLint's own directive parser reads
 * as `eslint-disable-next-line` naming exactly this rule, with a reason that is a sentence; and
 * one site per line. Text that only looks like a comment (a line of a template string, a `//`
 * inside a block comment) is not a token, so it is not a directive. A stale directive is the
 * ordinary lint run's to report.
 */
function checkBranchComments(root, { sites, parserOf }) {
  let directives;
  try {
    const { ConfigCommentParser } = createRequire(require.resolve('eslint'))('@eslint/plugin-kit');
    directives = new ConfigCommentParser();
  } catch (error) {
    throw new StructureError(`Cannot load ESLint's directive parser (@eslint/plugin-kit) -- run 'pnpm install' first.\n${describe(error)}`);
  }
  const parsed = new Map();
  const programOf = file => {
    if (parsed.has(file)) return parsed.get(file);
    const parser = parserOf.get(file);
    const code = fs.readFileSync(path.join(root, file), 'utf-8');
    // Comments, tokens and places only: no type information is needed to read a comment.
    const options = { comment: true, tokens: true, loc: true, range: true, ecmaVersion: 'latest', sourceType: 'module', filePath: path.join(root, file) };
    let program;
    try {
      program = parser?.parseForESLint ? parser.parseForESLint(code, options).ast : parser?.parse?.(code, options);
    } catch (error) {
      throw new StructureError(`The parser ESLint uses for ${file} could not read it, so its comments were not checked:\n${describe(error)}`);
    }
    if (!program?.comments || !program?.tokens) throw new StructureError(`The parser ESLint uses for ${file} gave no comments, so its comments were not checked.`);
    parsed.set(file, program);
    return program;
  };
  const onLine = (item, line) => item.loc.start.line <= line && item.loc.end.line >= line;

  const perLine = new Map();
  for (const site of sites) perLine.set(`${site.file}:${site.line}`, (perLine.get(`${site.file}:${site.line}`) ?? 0) + 1);
  const failures = [];
  const listed = [];
  for (const site of sites) {
    const program = programOf(site.file);
    const above = site.line - 1;
    const comments = program.comments.filter(comment => onLine(comment, above));
    const alone = comments.length === 1 && comments[0].type === 'Line' && !program.tokens.some(token => onLine(token, above));
    const directive = alone ? directives.parseDirective(comments[0].value) : undefined;
    const rules = directive?.value.split(',').map(rule => rule.trim()).filter(Boolean) ?? [];
    const reason = directive?.justification?.trim() ?? '';
    let problem;
    if (perLine.get(`${site.file}:${site.line}`) > 1) problem = 'shares its line with another branch; give each its own line and comment';
    else if (!directive || directive.label !== 'eslint-disable-next-line' || rules.length !== 1 || rules[0] !== BRANCH_RULE) {
      problem = 'the line above has no comment of exactly that form';
    } else if (reason.split(/\s+/).length < REASON_MIN_WORDS || reason.length < REASON_MIN_LENGTH) {
      problem = `the reason "${reason}" is a token, not a sentence`;
    }
    if (problem) failures.push(`  ${site.file}:${site.line}  ${site.form}: ${problem}`);
    else listed.push({ ...site, reason });
  }
  return { listed, failures: [...new Set(failures)].sort(byText) };
}

// ---------------------------------------------------------------------------
// Baseline
// ---------------------------------------------------------------------------

const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function counts(keys) {
  const map = new Map();
  for (const key of keys) map.set(key, (map.get(key) ?? 0) + 1);
  return map;
}

/** Items in `a` beyond those in `b`, as a multiset. */
function beyond(a, b) {
  const remaining = counts(b);
  const out = [];
  for (const key of a) {
    if ((remaining.get(key) ?? 0) > 0) remaining.set(key, remaining.get(key) - 1);
    else out.push(key);
  }
  return out;
}

/** The baseline record of one measure: its count, its items, and the growth accepted into it. */
function record(keys, accepted = []) {
  const items = [...keys].sort(byText);
  return { count: items.length, items, accepted };
}

/**
 * Parse and validate a baseline file's text.
 *
 * @throws {StructureError} for anything but a well-formed baseline
 */
export function parseBaseline(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new StructureError(`${BASELINE_FILE} is not valid JSON. ${RESTORE_BASELINE}\n${describe(error)}`);
  }
  const bad = detail => {
    throw new StructureError(`${BASELINE_FILE} ${detail}. ${RESTORE_BASELINE}`);
  };
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) bad('must be a JSON object');
  const expected = MEASURES.map(m => m.id);
  const extra = Object.keys(parsed).filter(key => !expected.includes(key));
  const missing = expected.filter(key => !(key in parsed));
  if (extra.length || missing.length) {
    bad(`must record exactly ${expected.join(', ')}${missing.length ? `; missing ${missing.join(', ')}` : ''}` +
      `${extra.length ? `; unknown ${extra.join(', ')}` : ''}`);
  }
  for (const id of expected) {
    const entry = parsed[id];
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) bad(`has a bad '${id}': expected { count, items, accepted }`);
    const keys = Object.keys(entry).sort();
    if (keys.join() !== 'accepted,count,items') bad(`has a bad '${id}': expected exactly count, items and accepted`);
    if (!Array.isArray(entry.items) || entry.items.some(key => typeof key !== 'string' || key === '')) bad(`has a bad '${id}.items'`);
    if (!Number.isInteger(entry.count) || entry.count !== entry.items.length) bad(`has a bad '${id}.count': it must equal the number of items`);
    if (!Array.isArray(entry.accepted) || entry.accepted.some(a => a === null || typeof a !== 'object' ||
      typeof a.item !== 'string' || typeof a.reason !== 'string' || a.reason.trim() === '' || Object.keys(a).length !== 2)) {
      bad(`has a bad '${id}.accepted': expected [{ item, reason }]`);
    }
    if (beyond(entry.accepted.map(a => a.item), entry.items).length > 0) bad(`has a bad '${id}.accepted': it names an item the measure does not record`);
  }
  return parsed;
}

/** One measure: tree against baseline. */
export function compareItems(currentKeys, recordedKeys) {
  const added = beyond(currentKeys, recordedKeys).sort(byText);
  const removed = beyond(recordedKeys, currentKeys).sort(byText);
  const delta = currentKeys.length - recordedKeys.length;
  const outcome = delta > 0 ? 'growth' : delta < 0 ? 'reduction' : added.length || removed.length ? 'change' : 'same';
  return { outcome, added, removed, delta };
}

function serialize(baseline) {
  return `${JSON.stringify(baseline, null, 2)}\n`;
}

// ---------------------------------------------------------------------------
// Reports
// ---------------------------------------------------------------------------

/** An item for a message: a member with its users, or a one-adapter member with its engine. */
function describeItem(m, measurement, key) {
  const entry = measurement.items[m.id].find(candidate => candidate.key === key);
  if (!entry) return key;
  if (m.id === 'policyMembers') return `${key}  (used by: ${entry.users.join(', ') || 'no engine'})`;
  return `${entry.member}: used only by ${entry.policy}`;
}

function summaryLine(m, measurement) {
  const items = measurement.items[m.id];
  if (m.id !== 'oneAdapterMembers') return `structure: ${m.label}: ${items.length}`;
  const split = {};
  for (const { policy } of items) split[policy] = (split[policy] ?? 0) + 1;
  const parts = Object.entries(split).sort((a, b) => b[1] - a[1] || byText(a[0], b[0]));
  return `structure: ${m.label}: ${items.length}${parts.length ? ` (${parts.map(([p, n]) => `${p} ${n}`).join(', ')})` : ''}`;
}

function report(m, measurement, comparison, recordedCount) {
  const { outcome, added, removed, delta } = comparison;
  const now = measurement.items[m.id].length;
  const lines = [];
  if (outcome === 'growth') {
    lines.push(`structure: ${m.label}: ${recordedCount} recorded, ${now} now. It grew by ${delta}.`);
    for (const key of added) lines.push(`  new:  ${describeItem(m, measurement, key)}`);
    for (const key of removed) lines.push(`  gone: ${key}`);
    lines.push(`  ${m.advice}`);
  } else if (outcome === 'reduction') {
    lines.push(`structure: ${m.label}: ${recordedCount} recorded, ${now} now. ${-delta} fewer.`);
    for (const key of removed) lines.push(`  gone: ${key}`);
    for (const key of added) lines.push(`  new:  ${describeItem(m, measurement, key)}`);
  } else if (outcome === 'change') {
    lines.push(`structure: ${m.label}: ${now}, unchanged. Nothing grew; ${added.length} recorded item(s) were renamed or changed:`);
    for (const key of removed) lines.push(`  was: ${key}`);
    for (const key of added) lines.push(`  now: ${describeItem(m, measurement, key)}`);
  }
  return lines;
}

function listing(measurement) {
  const lines = [];
  for (const m of MEASURES) {
    const items = measurement.items[m.id];
    lines.push(`${m.label} (${items.length}):`);
    for (const entry of items) lines.push(`  ${describeItem(m, measurement, entry.key)}`);
  }
  const { contract } = measurement;
  lines.push(`engines: ${contract.engines.join(', ')}`);
  lines.push(`members no read in the core resolves to (${contract.unread.length}): ${contract.unread.join(', ') || '-'}`);
  lines.push(`boolean members whose false behaves as absent (${contract.falseIsAbsent.length}): ${contract.falseIsAbsent.join(', ') || '-'}`);
  lines.push(`boolean members whose false is a use (${contract.falseIsAUse.length}): ${contract.falseIsAUse.join(', ') || '-'}`);
  lines.push(`policy keys outside the contract (${contract.outside.length}): ${contract.outside.join(', ') || '-'}`);
  return lines;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const options = { update: false, init: false, list: false, reason: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') continue;
    else if (arg === '--update') options.update = true;
    else if (arg === '--init') options.init = true;
    else if (arg === '--list') options.list = true;
    else if (arg === '--accept-growth') options.reason = argv[++i] ?? '';
    else if (arg.startsWith('--accept-growth=')) options.reason = arg.slice('--accept-growth='.length);
    else return { error: `Unknown argument: ${arg}` };
  }
  if (options.reason !== undefined && !options.update) return { error: '--accept-growth only means something with --update.' };
  if (options.reason !== undefined && options.reason.trim() === '') return { error: '--accept-growth needs a reason: --accept-growth "<why>".' };
  if (options.update && options.init) return { error: '--init writes a first baseline; --update changes an existing one. Pick one.' };
  return { options };
}

/**
 * Run the gate on a repo root. Never exits the process: the caller prints and exits.
 *
 * @param {string} root
 * @param {string[]} argv
 * @returns {Promise<{ code: 0 | 1 | 2, stdout: string, stderr: string }>}
 */
export async function run(root, argv) {
  const out = [];
  const err = [];
  const done = code => ({ code, stdout: out.length ? `${out.join('\n')}\n` : '', stderr: err.length ? `${err.join('\n')}\n` : '' });
  const fail = message => {
    err.push(`structure: ${message}`);
    return done(2);
  };

  const parsedArgs = parseArgs(argv);
  if (parsedArgs.error) {
    return fail(`${parsedArgs.error} Usage: node scripts/check-structure.mjs [--list] [--init | --update [--accept-growth "<why>"]]`);
  }
  const { options } = parsedArgs;
  const file = path.join(root, BASELINE_FILE);

  let measurement;
  try {
    measurement = await measure(root);
  } catch (error) {
    if (error instanceof StructureError) return fail(`the analysis could not be done. ${error.message}`);
    throw error;
  }
  if (options.list) out.push(...listing(measurement), '');

  const keysOf = id => measurement.items[id].map(entry => entry.key);

  if (options.init) {
    if (fs.existsSync(file)) return fail(`${BASELINE_FILE} exists; --init only writes a first one. Use --update.`);
    const baseline = Object.fromEntries(MEASURES.map(m => [m.id, record(keysOf(m.id))]));
    fs.writeFileSync(file, serialize(baseline));
    for (const m of MEASURES) out.push(summaryLine(m, measurement));
    out.push(`structure: first baseline recorded in ${BASELINE_FILE}.`);
    return done(0);
  }

  if (!fs.existsSync(file)) return fail(`Missing ${BASELINE_FILE}. A first one is written with: node scripts/check-structure.mjs --init`);
  let baseline;
  try {
    baseline = parseBaseline(fs.readFileSync(file, 'utf-8'));
  } catch (error) {
    if (error instanceof StructureError) return fail(error.message);
    throw error;
  }

  const comparisons = MEASURES.map(m => ({ m, ...compareItems(keysOf(m.id), baseline[m.id].items) }));
  const grown = comparisons.filter(c => c.outcome === 'growth');
  const reduced = comparisons.filter(c => c.outcome === 'reduction');
  const changed = comparisons.filter(c => c.outcome === 'change');

  if (options.update) {
    if (grown.length > 0 && options.reason === undefined) {
      err.push('');
      for (const c of grown) err.push(...report(c.m, measurement, c, baseline[c.m.id].count), '');
      err.push(
        `structure: --update records reductions and changes only, and the counts above grew, so nothing\n` +
        `was written. Growth is structural debt: remove it if you can. If it is unavoidable, accept it\n` +
        `with a reason; each accepted item and the reason are written into the baseline, so the pull\n` +
        `request's diff shows both:\n  ${ACCEPT_COMMAND}`
      );
      return done(1);
    }
    if (options.reason !== undefined && grown.length === 0) {
      return fail('--accept-growth was given, but nothing grew. Run --update without it.');
    }
    const next = {};
    for (const c of comparisons) {
      const current = keysOf(c.m.id);
      const kept = [];
      const available = counts(current);
      for (const accepted of baseline[c.m.id].accepted) {
        if ((available.get(accepted.item) ?? 0) > 0) {
          available.set(accepted.item, available.get(accepted.item) - 1);
          kept.push(accepted);
        }
      }
      const newlyAccepted = c.outcome === 'growth' ? c.added.map(key => ({ item: key, reason: options.reason.trim() })) : [];
      next[c.m.id] = record(current, [...kept, ...newlyAccepted].sort((a, b) => byText(a.item, b.item) || byText(a.reason, b.reason)));
      if (c.outcome !== 'same') {
        out.push(`structure: ${c.m.label}: ${baseline[c.m.id].count} -> ${current.length} (${c.outcome}).`);
        for (const accepted of newlyAccepted) out.push(`  accepted: ${describeItem(c.m, measurement, accepted.item)}\n    reason: ${accepted.reason}`);
        if (newlyAccepted.length > 0 && c.removed.length > 0) {
          out.push(
            `  note: ${c.removed.length} recorded item(s) are gone in the same change, so ${newlyAccepted.length} item(s) are new to\n` +
            `  the baseline for a growth of ${c.delta}. The count cannot tell a rename from a new item, so the reason\n` +
            `  is recorded against all of them; if one is only a rename, delete its 'accepted' entry.`
          );
        }
      }
    }
    fs.writeFileSync(file, serialize(next));
    if (grown.length + reduced.length + changed.length === 0) out.push('structure: nothing changed; the baseline is rewritten as it was.');
    out.push(`structure: baseline recorded in ${BASELINE_FILE}.`);
    return done(0);
  }

  let branches;
  try {
    const found = await languageBranchSites(root, measurement.sources);
    branches = checkBranchComments(root, found);
    branches.failures.unshift(...found.narrowed);
  } catch (error) {
    if (error instanceof StructureError) return fail(`the analysis could not be done. ${error.message}`);
    throw error;
  }
  if (options.list) {
    out.push(`language branches outside the policy files (${branches.listed.length}):`);
    for (const site of branches.listed) out.push(`  ${site.file}:${site.line}  ${site.form}  -- ${site.reason}`);
    out.push('');
  }

  for (const c of grown) err.push(...report(c.m, measurement, c, baseline[c.m.id].count), '');
  for (const c of reduced) err.push(...report(c.m, measurement, c, baseline[c.m.id].count), '');
  for (const c of changed) err.push(...report(c.m, measurement, c, baseline[c.m.id].count), '');
  if (branches.failures.length > 0) {
    err.push(
      `structure: language branches outside the policy files: ${branches.failures.length} problem(s): a branch without its own comment, or a file the guard no longer covers.`,
      ...branches.failures,
      '  Move the difference into the adapter\'s policy, and the branch and its comment both go. A branch that must',
      '  stay needs, on the line directly above it, exactly',
      `    ${BRANCH_COMMENT_FORM}`,
      `  with a reason of at least ${REASON_MIN_WORDS} words and ${REASON_MIN_LENGTH} characters, one branch per line. ESLint ran with inline`,
      '  configuration ignored, so no other comment takes a branch off this list. A file whose scope was narrowed must have the',
      `  rule back on as an error, and be linted, by ${ESLINT_CONFIG} and the lint script: every source file of the TypeScript`,
      `  program under ${SOURCE_ROOTS.join(' and ')} but the files listed in ${EXEMPT_EXPORT} is in scope.`,
      ''
    );
  }

  if (grown.length > 0) {
    err.push(
      `Growth is the one result that adds structural debt; the note under each measure says what to do\n` +
      `instead. If the growth is unavoidable, accept it with a reason, which is written into the baseline\n` +
      `beside the items so the pull request's diff shows both:\n  ${ACCEPT_COMMAND}`
    );
  }
  if (reduced.length > 0) {
    err.push(
      `${grown.length ? '\n' : ''}Fewer items is progress. Re-record it in this pull request so the recorded counts stay true:\n` +
      `  ${UPDATE_COMMAND}`
    );
  }
  if (grown.length > 0 || reduced.length > 0 || branches.failures.length > 0) return done(1);

  if (changed.length > 0) {
    err.push(`Nothing grew. Re-record to keep the item lists current: ${UPDATE_COMMAND}`);
  }
  for (const m of MEASURES) out.push(summaryLine(m, measurement));
  out.push(`structure: language branches outside the policy files: ${branches.listed.length}, each with its own comment`);
  return done(0);
}

function describe(error) {
  return error instanceof Error ? error.message : String(error);
}

if (isMain(import.meta.url)) {
  let result;
  try {
    result = await run(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), process.argv.slice(2));
  } catch (error) {
    // A crash is a check that could not run, never a ratchet result.
    result = { code: 2, stdout: '', stderr: `structure: the check crashed.\n${error instanceof Error ? error.stack : String(error)}\n` };
  }
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exit(result.code);
}
