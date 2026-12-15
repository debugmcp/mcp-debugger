/**
 * The lint rule for language branches in the core (`src/` and `packages/shared/src/`, the policy
 * files listed in eslint.config.js excluded). It reads the type checker, never names or
 * spelling.
 *
 * `language-branch` reports a place where the core treats one language differently: a
 * comparison, a `switch` case, a membership test (`includes`, `has`, `indexOf`, also written
 * `list['includes'](…)`, or `in`) or an index whose operand has the language type. The language
 * type is the `DebugLanguage` enum, found where it is declared, or a union of its values as
 * string literals (`${DebugLanguage}`, `'python' | 'ruby'`); a nullable form of it, an
 * intersection one of whose parts is it (`DebugLanguage & { tag?: never }`), and a type parameter
 * constrained to one of these, count as it. A union counts only when every member of it is a
 * language value (null, undefined and void aside): `DebugLanguage | number` is not recognised.
 * Precisely:
 *   - a comparison (`===`, `!==`, `==`, `!=`), or a `case` against its `switch` value, is
 *     reported when one side is a `DebugLanguage` member, or when one side has the language
 *     type and the other is a single literal (one specific language). Two language values
 *     compared with each other single none out and are not reported;
 *   - a membership test or an index is reported when the value tested or the key has the
 *     language type. The collection's contents are not in its type, so a test against data
 *     (`supported.includes(language)`) is reported too, and its comment says so. A substring
 *     search (`message.includes(language)`, the receiver a string) is not a membership test.
 * Its boundary: a language widened to a plain `string` (a parameter, a cast) is not recognised,
 * so it is invisible to the rule until it is typed; and a branch form outside the list above
 * (`Reflect.has(table, language)`, a method not listed) is not one. The rule reads the type the
 * checker resolves for the operand, so a mapped or conditional type counts when it resolves to
 * the language type.
 *
 * A branch that stays carries, on the line directly above it,
 *   // eslint-disable-next-line structure/language-branch -- <what it is for; what would remove it>
 * and those comments are the ratchet. An ESLint directive can silence the rule itself, so the
 * policy is not enforced here: `npm run structure:check` runs ESLint with inline configuration
 * ignored and only this rule on, which lists every site whatever the comments say, and fails on
 * a site without exactly that comment above it (scripts/check-structure.mjs).
 */
import path from 'path';
import { createRequire } from 'module';

const ts = createRequire(import.meta.url)('typescript');

const NOT_A_VALUE = ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void;
const EQUALITY = new Set(['===', '!==', '==', '!=']);
const MEMBERSHIP = new Set(['includes', 'has', 'indexOf']);

/** The language enum per program: its declaration and its string values. */
const enums = new WeakMap();

function languageEnum(program, { enumFile, enumName }) {
  let byOptions = enums.get(program);
  if (!byOptions) enums.set(program, (byOptions = new Map()));
  const cacheKey = `${enumFile}|${enumName}`;
  if (byOptions.has(cacheKey)) return byOptions.get(cacheKey);
  const sourceFile = program.getSourceFile(path.resolve(enumFile).split(path.sep).join('/'));
  const declaration = sourceFile?.statements.find(statement => ts.isEnumDeclaration(statement) && statement.name.text === enumName);
  let found;
  if (declaration) {
    const checker = program.getTypeChecker();
    const values = new Set(declaration.members.map(member => checker.getConstantValue(member)).filter(value => typeof value === 'string'));
    found = { declaration, values };
  }
  byOptions.set(cacheKey, found);
  return found;
}

function valueTypes(type) {
  return (type.isUnion() ? type.types : [type]).filter(part => !(part.flags & NOT_A_VALUE));
}

/** A member's name when it is written plainly or as a string-literal key, else `undefined`. */
function memberName(member) {
  const key = member.property;
  if (!member.computed) return key.type === 'Identifier' ? key.name : undefined;
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
  if (key.type === 'TemplateLiteral' && key.expressions.length === 0) return key.quasis[0].value.cooked;
  return undefined;
}

const languageBranch = {
  meta: {
    type: 'suggestion',
    docs: { description: 'Report a branch on a specific language outside the adapter policy files' },
    schema: [{
      type: 'object',
      properties: {
        enumFile: { type: 'string', description: 'The file that declares the language enum (absolute, or relative to the working directory)' },
        enumName: { type: 'string' }
      },
      required: ['enumFile', 'enumName'],
      additionalProperties: false
    }],
    messages: {
      branch:
        'A branch on a specific language ({{form}}) puts engine knowledge in the core. Move the difference into the ' +
        "adapter's policy; if this branch must stay, say why above it: " +
        '// eslint-disable-next-line {{ruleId}} -- <what it is for; what would remove it>',
      noEnum: '{{ruleId}} cannot find enum {{enumName}} in {{enumFile}}, so it cannot tell a language from a string. Update its options in eslint.config.js.'
    }
  },
  create(context) {
    const options = context.options[0];
    const services = context.sourceCode.parserServices;
    if (!services?.program) {
      throw new Error(`${context.id} reads types: give this file parserOptions.project (eslint.config.js).`);
    }
    const language = languageEnum(services.program, options);
    if (!language) {
      return {
        Program(node) {
          context.report({ node, messageId: 'noEnum', data: { ruleId: context.id, enumName: options.enumName, enumFile: options.enumFile } });
        }
      };
    }
    const checker = services.program.getTypeChecker();
    const typeOf = node => {
      const type = checker.getTypeAtLocation(services.esTreeNodeToTSNodeMap.get(node));
      return type.isTypeParameter() ? checker.getBaseConstraintOfType(type) ?? type : type;
    };

    // A member of the enum declared in `enumFile`, never of another enum that shares its name
    // or its values.
    const isMember = type => Boolean(type.flags & ts.TypeFlags.EnumLiteral) &&
      Boolean(type.symbol?.declarations?.some(declaration => declaration.parent === language.declaration));
    const isLanguageValue = type => isMember(type) ||
      (type.isStringLiteral() && !(type.flags & ts.TypeFlags.EnumLiteral) && language.values.has(type.value));
    /**
     * The value parts of a type, an intersection read as the language value it contains, as a
     * union is read as its members: `DebugLanguage & { tag?: never }` is still the language type
     * (the checker spreads it into one intersection per member).
     */
    const languageParts = node => valueTypes(typeOf(node))
      .map(part => (part.isIntersection() ? part.types.find(isLanguageValue) ?? part : part));

    /** One `DebugLanguage` member: a specific language, spelled through the enum. */
    const languageMember = node => {
      const parts = languageParts(node);
      return parts.length === 1 && isMember(parts[0]);
    };
    /** The language type: enum members, or two or more of its values as string literals. */
    const languageTyped = node => {
      const parts = languageParts(node);
      if (parts.length === 0 || !parts.every(isLanguageValue)) return false;
      // A single string literal on its own is a constant ('java'), not a value of the language type.
      return parts.length > 1 || isMember(parts[0]);
    };
    /** One literal value: a specific language when the other side has the language type. */
    const single = node => {
      const parts = languageParts(node);
      return parts.length === 1 && Boolean(parts[0].flags & (ts.TypeFlags.StringLiteral | ts.TypeFlags.EnumLiteral));
    };
    const comparesOneLanguage = (a, b) =>
      languageMember(a) || languageMember(b) || (languageTyped(a) && single(b)) || (languageTyped(b) && single(a));
    const isString = node => valueTypes(typeOf(node)).every(part => part.flags & ts.TypeFlags.StringLike);

    const report = (node, form) => context.report({ node, messageId: 'branch', data: { form, ruleId: context.id } });

    return {
      BinaryExpression(node) {
        if (EQUALITY.has(node.operator)) {
          if (comparesOneLanguage(node.left, node.right)) report(node, 'comparison');
        } else if (node.operator === 'in' && node.left.type !== 'PrivateIdentifier' && languageTyped(node.left)) {
          report(node, 'in');
        }
      },
      SwitchCase(node) {
        if (node.test && comparesOneLanguage(node.parent.discriminant, node.test)) report(node.test, 'case');
      },
      CallExpression(node) {
        const callee = node.callee;
        if (callee.type !== 'MemberExpression') return;
        const name = memberName(callee);
        if (name && MEMBERSHIP.has(name) && node.arguments.length > 0 && node.arguments[0].type !== 'SpreadElement' &&
          languageTyped(node.arguments[0]) && !isString(callee.object)) {
          report(node, `.${name}()`);
        }
      },
      MemberExpression(node) {
        if (node.computed && languageTyped(node.property)) report(node, 'index');
      }
    };
  }
};

export default {
  meta: { name: 'structure' },
  rules: {
    'language-branch': languageBranch
  }
};
