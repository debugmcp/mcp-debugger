/**
 * Lint rules for the core's structure (`src/` and `packages/shared/src/`; wired in
 * eslint.config.js). Each reads the type checker, never names or spelling.
 *
 * `language-branch` reports a place where the core treats one language differently: a
 * comparison, a `switch` case, a membership test (`includes`, `has`, `indexOf`, `in`) or an
 * index whose operand has the language type. The language type is the `DebugLanguage` enum,
 * found where it is declared, or a union of its values as string literals (`${DebugLanguage}`,
 * `'python' | 'ruby'`); a type parameter is read through its constraint. Precisely:
 *   - a comparison (`===`, `!==`, `==`, `!=`), or a `case` against its `switch` value, is
 *     reported when one side is a `DebugLanguage` member, or when one side has the language
 *     type and the other is a single literal (one specific language). Two language values
 *     compared with each other single none out and are not reported;
 *   - a membership test or an index is reported when the value tested or the key has the
 *     language type. The collection's contents are not in its type, so a test against data
 *     (`supported.includes(language)`) is reported too, and its comment says so. A substring
 *     search (`message.includes(language)`, the receiver a string) is not a membership test.
 * An operand typed as a plain `string` is not reported: that is the rule's boundary. A
 * language that arrives as `string` is invisible to it until its parameter is typed. The policy
 * files, where engine differences belong, are outside its scope (eslint.config.js).
 *
 * `session-state-write` reports a direct write to a session's state outside the module that
 * owns it: an assignment (plain, compound or logical), an element-access write
 * (`session['state'] = …`), an update expression, or a destructuring or `for…of` target whose
 * target resolves to the `state` property of `ManagedSession`, found by its declaration. So a
 * session reached through `Pick<>`, a union or a constrained generic counts, and an unrelated
 * object with its own `state` does not. Its boundary: `Object.assign(session, { state })`, a
 * partial-update literal handed to a function, and a write through `any` are not assignments
 * the checker can attribute, and are not reported. The other way into the state, a call of the
 * state gate, is not this rule's to judge.
 *
 * A reported item that must stay carries its reason where it is written:
 *   // eslint-disable-next-line structure/<rule> -- <what it is for; what would remove it>
 * Those comments are the ratchet. A new item needs a new comment, visible in review where it is
 * written; a removed one leaves an unused directive, which eslint.config.js makes an error.
 * `disable-comment` keeps the comments one per item: a directive that names either rule must
 * be `eslint-disable-next-line` with a `-- reason`, over a line with one reported item on it,
 * and a directive that names no rule (which would hide an item without saying so) is refused.
 * It counts the items with the same detection, so it takes both rules' options.
 */
import path from 'path';
import { createRequire } from 'module';

const ts = createRequire(import.meta.url)('typescript');

const NOT_A_VALUE = ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void;
const EQUALITY = new Set(['===', '!==', '==', '!=']);
const MEMBERSHIP = new Set(['includes', 'has', 'indexOf']);

const FILE = { type: 'string', description: 'absolute, or relative to the working directory' };
const LANGUAGE_OPTIONS = {
  type: 'object',
  properties: { enumFile: FILE, enumName: { type: 'string' } },
  required: ['enumFile', 'enumName'],
  additionalProperties: false
};
const STATE_OPTIONS = {
  type: 'object',
  properties: { typeFile: FILE, typeName: { type: 'string' }, property: { type: 'string' }, ownerFile: FILE },
  required: ['typeFile', 'typeName', 'property', 'ownerFile'],
  additionalProperties: false
};

const toProgramPath = file => path.resolve(file).split(path.sep).join('/');
const sameFile = (a, b) => {
  const [x, y] = [path.resolve(a), path.resolve(b)];
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
};

/** One lookup per program and options: the anchor a rule is about, or `undefined`. */
const anchors = new WeakMap();
function anchor(program, key, find) {
  let byKey = anchors.get(program);
  if (!byKey) anchors.set(program, (byKey = new Map()));
  if (!byKey.has(key)) byKey.set(key, find());
  return byKey.get(key);
}

/** The language enum: its declaration and its string values. */
function languageEnum(program, { enumFile, enumName }) {
  return anchor(program, `enum|${enumFile}|${enumName}`, () => {
    const declaration = program.getSourceFile(toProgramPath(enumFile))?.statements
      .find(statement => ts.isEnumDeclaration(statement) && statement.name.text === enumName);
    if (!declaration) return undefined;
    const checker = program.getTypeChecker();
    return { declaration, values: new Set(declaration.members.map(m => checker.getConstantValue(m)).filter(v => typeof v === 'string')) };
  });
}

/** The declarations of the session type's state property (inherited ones included). */
function stateProperty(program, { typeFile, typeName, property }) {
  return anchor(program, `state|${typeFile}|${typeName}|${property}`, () => {
    const declaration = program.getSourceFile(toProgramPath(typeFile))?.statements
      .find(statement => (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) && statement.name.text === typeName);
    if (!declaration) return undefined;
    const checker = program.getTypeChecker();
    const found = checker.getPropertyOfType(checker.getTypeAtLocation(declaration.name), property);
    return found?.declarations?.length ? new Set(found.declarations) : undefined;
  });
}

function valueTypes(type) {
  return (type.isUnion() ? type.types : [type]).filter(part => !(part.flags & NOT_A_VALUE));
}

function servicesOf(context) {
  const services = context.sourceCode.parserServices;
  if (!services?.program) {
    throw new Error(`${context.id} reads types: give this file parserOptions.project (eslint.config.js).`);
  }
  return services;
}

/**
 * The visitor that finds language branches and hands each to `onBranch(node, form)`, or
 * `undefined` when the language enum is not where the options say.
 */
function branchVisitor(context, options, onBranch) {
  const services = servicesOf(context);
  const language = languageEnum(services.program, options);
  if (!language) return undefined;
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

  /** One `DebugLanguage` member: a specific language, spelled through the enum. */
  const languageMember = node => {
    const parts = valueTypes(typeOf(node));
    return parts.length === 1 && isMember(parts[0]);
  };
  /** The language type: enum members, or two or more of its values as string literals. */
  const languageTyped = node => {
    const parts = valueTypes(typeOf(node));
    if (parts.length === 0 || !parts.every(isLanguageValue)) return false;
    // A single string literal on its own is a constant ('java'), not a value of the language type.
    return parts.length > 1 || isMember(parts[0]);
  };
  /** One literal value: a specific language when the other side has the language type. */
  const single = node => {
    const parts = valueTypes(typeOf(node));
    return parts.length === 1 && Boolean(parts[0].flags & (ts.TypeFlags.StringLiteral | ts.TypeFlags.EnumLiteral));
  };
  const comparesOneLanguage = (a, b) =>
    languageMember(a) || languageMember(b) || (languageTyped(a) && single(b)) || (languageTyped(b) && single(a));
  const isString = node => valueTypes(typeOf(node)).every(part => part.flags & ts.TypeFlags.StringLike);

  return {
    BinaryExpression(node) {
      if (EQUALITY.has(node.operator)) {
        if (comparesOneLanguage(node.left, node.right)) onBranch(node, 'comparison');
      } else if (node.operator === 'in' && node.left.type !== 'PrivateIdentifier' && languageTyped(node.left)) {
        onBranch(node, 'in');
      }
    },
    SwitchCase(node) {
      if (node.test && comparesOneLanguage(node.parent.discriminant, node.test)) onBranch(node.test, 'case');
    },
    CallExpression(node) {
      const callee = node.callee;
      if (callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier' &&
        MEMBERSHIP.has(callee.property.name) && node.arguments.length > 0 && node.arguments[0].type !== 'SpreadElement' &&
        languageTyped(node.arguments[0]) && !isString(callee.object)) {
        onBranch(node, `.${callee.property.name}()`);
      }
    },
    MemberExpression(node) {
      if (node.computed && languageTyped(node.property)) onBranch(node, 'index');
    }
  };
}

/**
 * The visitor that finds direct writes to a session's state and hands each to
 * `onWrite(node, form)`; `{}` in the owning module; `undefined` when the session type or its
 * property is not where the options say.
 */
function stateWriteVisitor(context, options, onWrite) {
  const services = servicesOf(context);
  const declarations = stateProperty(services.program, options);
  if (!declarations) return undefined;
  if (sameFile(context.physicalFilename, options.ownerFile)) return {};
  const checker = services.program.getTypeChecker();

  const isState = target => {
    if (target?.type !== 'MemberExpression') return false;
    const node = services.esTreeNodeToTSNodeMap.get(target);
    const key = ts.isPropertyAccessExpression(node) ? node.name : ts.isElementAccessExpression(node) ? node.argumentExpression : undefined;
    const symbol = key && checker.getSymbolAtLocation(key);
    return Boolean(symbol?.declarations?.some(declaration => declarations.has(declaration)));
  };
  const writes = (target, form) => {
    if (!target) return;
    if (target.type === 'MemberExpression') {
      if (isState(target)) onWrite(target, form);
    } else if (target.type === 'ObjectPattern') {
      for (const property of target.properties) writes(property.type === 'RestElement' ? property.argument : property.value, 'destructuring');
    } else if (target.type === 'ArrayPattern') {
      for (const element of target.elements) writes(element?.type === 'RestElement' ? element.argument : element, 'destructuring');
    } else if (target.type === 'AssignmentPattern') {
      writes(target.left, form);
    }
  };
  return {
    AssignmentExpression(node) { writes(node.left, 'assignment'); },
    UpdateExpression(node) { writes(node.argument, 'update'); },
    'ForOfStatement, ForInStatement'(node) {
      if (node.left.type !== 'VariableDeclaration') writes(node.left, 'loop target');
    }
  };
}

const languageBranch = {
  meta: {
    type: 'suggestion',
    docs: { description: 'Report a branch on a specific language outside the adapter policy files' },
    schema: [LANGUAGE_OPTIONS],
    messages: {
      branch:
        'A branch on a specific language ({{form}}) puts engine knowledge in the core. Move the difference into the ' +
        "adapter's policy; if this branch must stay, say why above it: " +
        '// eslint-disable-next-line {{ruleId}} -- <what it is for; what would remove it>',
      noEnum: '{{ruleId}} cannot find enum {{enumName}} in {{enumFile}}, so it cannot tell a language from a string. Update its options in eslint.config.js.'
    }
  },
  create(context) {
    const visitor = branchVisitor(context, context.options[0], (node, form) => context.report({ node, messageId: 'branch', data: { form, ruleId: context.id } }));
    if (visitor) return visitor;
    const { enumName, enumFile } = context.options[0];
    return { Program(node) { context.report({ node, messageId: 'noEnum', data: { ruleId: context.id, enumName, enumFile } }); } };
  }
};

const sessionStateWrite = {
  meta: {
    type: 'problem',
    docs: { description: "Report a direct write to a session's state outside the module that owns it" },
    schema: [STATE_OPTIONS],
    messages: {
      write:
        "A direct write to a session's state ({{form}}) skips the state gate: its invariant (no PAUSED without lastStop) " +
        'and its listeners, so waiters and subscribers never hear of the change. Move the session through the gate ' +
        '(ctx.updateState from a collaborator); if this write must stay, say why above it: ' +
        '// eslint-disable-next-line {{ruleId}} -- <what it is for; what would remove it>',
      noAnchor: '{{ruleId}} cannot find {{typeName}}.{{property}} in {{typeFile}}, so it cannot tell a session from another object. Update its options in eslint.config.js.'
    }
  },
  create(context) {
    const visitor = stateWriteVisitor(context, context.options[0], (node, form) => context.report({ node, messageId: 'write', data: { form, ruleId: context.id } }));
    if (visitor) return visitor;
    const { typeName, property, typeFile } = context.options[0];
    return { Program(node) { context.report({ node, messageId: 'noAnchor', data: { ruleId: context.id, typeName, property, typeFile } }); } };
  }
};

const disableComment = {
  meta: {
    type: 'problem',
    docs: { description: 'Keep the comments that let a reported structure item stay: one per item, each with its reason' },
    schema: [{
      type: 'object',
      properties: { languageBranch: LANGUAGE_OPTIONS, sessionStateWrite: STATE_OPTIONS },
      required: ['languageBranch', 'sessionStateWrite'],
      additionalProperties: false
    }],
    messages: {
      perLine: 'Disable {{target}} with one eslint-disable-next-line comment per reported item, so a new one needs a new comment.',
      reason: 'Say why this stays: // eslint-disable-next-line {{target}} -- <what it is for; what would remove it>',
      oneItem: 'This comment covers {{count}} items {{target}} reports on the next line. Put each on its own line with its own comment, so a new one needs a new comment.',
      bare: 'Name the rules this directive disables: a directive that names none also hides a structure item without saying so.'
    }
  },
  create(context) {
    const prefix = context.id.replace(/disable-comment$/, '');
    const { languageBranch: languageOptions, sessionStateWrite: stateOptions } = context.options[0];
    const counted = new Map();
    const counter = target => node => {
      if (!counted.has(target)) counted.set(target, new Map());
      const lines = counted.get(target);
      lines.set(node.loc.start.line, (lines.get(node.loc.start.line) ?? 0) + 1);
    };
    const branches = `${prefix}language-branch`;
    const writes = `${prefix}session-state-write`;
    const visitors = [
      branchVisitor(context, languageOptions, counter(branches)) ?? {},
      stateWriteVisitor(context, stateOptions, counter(writes)) ?? {}
    ];
    const merged = {};
    for (const visitor of visitors) {
      for (const [selector, handler] of Object.entries(visitor)) {
        const previous = merged[selector];
        merged[selector] = previous ? node => { previous(node); handler(node); } : handler;
      }
    }
    return {
      ...merged,
      'Program:exit'() {
        for (const directive of context.sourceCode.getDisableDirectives().directives) {
          if (directive.type === 'enable') continue;
          const rules = directive.value.split(',').map(rule => rule.trim()).filter(Boolean);
          const loc = directive.node.loc;
          if (rules.length === 0) {
            context.report({ loc, messageId: 'bare' });
            continue;
          }
          for (const target of [branches, writes].filter(rule => rules.includes(rule))) {
            const count = counted.get(target)?.get(loc.end.line + 1) ?? 0;
            if (directive.type !== 'disable-next-line') context.report({ loc, messageId: 'perLine', data: { target } });
            else if (!directive.justification?.trim()) context.report({ loc, messageId: 'reason', data: { target } });
            else if (count > 1) context.report({ loc, messageId: 'oneItem', data: { count: String(count), target } });
          }
        }
      }
    };
  }
};

export default {
  meta: { name: 'structure' },
  rules: {
    'language-branch': languageBranch,
    'session-state-write': sessionStateWrite,
    'disable-comment': disableComment
  }
};
