/**
 * One record per stop (tracking issue #1362, stage "stop record"): every
 * write of a session's stop goes through src/session/stop-record.ts, which
 * mints the record with it, and no shipped code compares two stops by the
 * identity of their objects. Read from the sources of src/ and
 * packages/<name>/src with the TypeScript parser.
 *
 * What the scan sees, by name:
 * - a plain `=` assignment to `.lastStop`, `.stopRecord` or `.lastShownStop`
 *   on any receiver but `this` (the proxy worker keeps a `lastStop` of its
 *   own, the raw DAP body, on `this`). The writes of those names that are not
 *   a session's are listed below by file, receiver and field: an answer
 *   object carrying the emitted copy, and the transition shadow's own
 *   bookkeeping. A new one fails until it is named there;
 * - a call of `update`/`updateSession` whose object literal has one of those
 *   keys;
 * - an `===`/`!==` comparison with a `.lastStop` member access on either side
 *   (other than against `undefined` or `null`), and the same comparison of a
 *   `stopRef` (the provenance and diff-base field this stage removed);
 * - a call of the two stop readers, `describeStopLocation` and
 *   `composeStopSnapshot`, whose `pin` is optional for their own tests: in
 *   shipped code they are called by the pinned read, and the step's snapshot
 *   with a `pin` key, and nowhere else, so an answer that reads a landing
 *   without a pin fails here.
 * What it cannot see: a write through an alias, a bracket access
 * (`s['lastStop'] = …`), a compound or destructuring assignment, an object
 * spread or `Object.assign`, a write by key (`Reflect.set`), an identity
 * comparison of a `lastStop` value first copied into a local (`const a =
 * s.lastStop; … a === b`), `Object.is`, a `Map`/`WeakMap`/`Set` keyed by the
 * object, a stop reader called through an alias or a re-export, a stack read
 * that bypasses the two readers (`getStackTraceDetailed` called directly by
 * a new answer), and anything outside the shipped sources (tests write
 * around it: `setStopForTest` is their way in).
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'fs';
import path from 'path';
import ts from 'typescript';

const ROOT = path.resolve(__dirname, '../../../..');
const STOP_FIELDS = new Set(['lastStop', 'stopRecord', 'lastShownStop']);
const OWNER = 'src/session/stop-record.ts';

/** Writes of those names whose receiver is not a session, as `file receiver.field`. */
const NOT_A_SESSION = [
  'src/server/handlers/execution-tools.ts response.lastStop', // the wait_for_stop answer's emitted copy
  'src/server/handlers/session-tools.ts mappedSession.lastStop', // a list_debug_sessions row's emitted copy
  'src/session/machine/shadow.ts state.lastShownStop' // the shadow's own record of the last shown stop (twice)
];

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name !== 'node_modules' && name !== 'dist') out.push(...sourceFiles(full));
    } else if (full.endsWith('.ts') && !full.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

function shippedSources(): string[] {
  const files = sourceFiles(path.join(ROOT, 'src'));
  for (const name of readdirSync(path.join(ROOT, 'packages'))) {
    const src = path.join(ROOT, 'packages', name, 'src');
    if (statSync(path.join(ROOT, 'packages', name)).isDirectory() && existsSync(src)) {
      files.push(...sourceFiles(src));
    }
  }
  return files;
}

function isNullish(node: ts.Expression): boolean {
  return node.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(node) && node.text === 'undefined');
}

function memberNamed(node: ts.Expression, names: ReadonlySet<string>): boolean {
  let inner: ts.Expression = node;
  while (ts.isParenthesizedExpression(inner) || ts.isNonNullExpression(inner)) inner = inner.expression;
  return ts.isPropertyAccessExpression(inner) && names.has(inner.name.text);
}

interface Scan {
  /** Calls of the stop readers, as `file name pin|no-pin`. */
  readerCalls: string[];
  writes: string[];
  /** The writes listed in NOT_A_SESSION, as found. */
  named: string[];
  patches: string[];
  identityComparisons: string[];
}

function scanSource(relative: string, text: string): Scan {
  const scan: Scan = { readerCalls: [], writes: [], named: [], patches: [], identityComparisons: [] };
  const source = ts.createSourceFile(relative, text, ts.ScriptTarget.Latest, true);
  const where = (node: ts.Node) => `${relative}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
  const visit = (node: ts.Node): void => {
    if (
      ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(node.left) && STOP_FIELDS.has(node.left.name.text) &&
      node.left.expression.kind !== ts.SyntaxKind.ThisKeyword
    ) {
      const named = `${relative} ${node.left.expression.getText(source)}.${node.left.name.text}`;
      if (!NOT_A_SESSION.includes(named)) {
        scan.writes.push(where(node));
      } else {
        scan.named.push(named);
      }
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) &&
      ['describeStopLocation', 'composeStopSnapshot'].includes(node.expression.text)) {
      const pinned = node.arguments.some((argument) => ts.isIdentifier(argument) && argument.text === 'under') ||
        node.arguments.some((argument) => ts.isObjectLiteralExpression(argument) && argument.properties.some((property) =>
          (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) &&
          ts.isIdentifier(property.name) && property.name.text === 'pin'));
      scan.readerCalls.push(`${relative} ${node.expression.text} ${pinned ? 'pin' : 'no-pin'}`);
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
      ['update', 'updateSession'].includes(node.expression.name.text) &&
      node.arguments.some((argument) => ts.isObjectLiteralExpression(argument) && argument.properties.some((property) =>
        (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) &&
        ts.isIdentifier(property.name) && STOP_FIELDS.has(property.name.text)))) {
      scan.patches.push(where(node));
    }
    if (ts.isBinaryExpression(node) && [
      ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
      ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken
    ].includes(node.operatorToken.kind)) {
      const sides = [node.left, node.right];
      const compared = new Set(['lastStop', 'stopRef']);
      if (sides.some((side) => memberNamed(side, compared)) && !sides.some(isNullish)) {
        scan.identityComparisons.push(where(node));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return scan;
}

function scanAll(): Scan {
  const all: Scan = { readerCalls: [], writes: [], named: [], patches: [], identityComparisons: [] };
  for (const file of shippedSources()) {
    const relative = path.relative(ROOT, file).split(path.sep).join('/');
    const one = scanSource(relative, readFileSync(file, 'utf8'));
    if (relative !== OWNER) {
      all.writes.push(...one.writes);
      all.patches.push(...one.patches);
    }
    all.named.push(...one.named);
    all.readerCalls.push(...one.readerCalls);
    all.identityComparisons.push(...one.identityComparisons);
  }
  return all;
}

describe('the stop record is the one writer of a session\'s stop', () => {
  const found = scanAll();

  it('no shipped code outside stop-record.ts assigns lastStop, stopRecord or lastShownStop on a session', () => {
    expect(found.writes).toEqual([]);
  });

  it('every write of those names that is not a session\'s is still where it is listed', () => {
    expect([...new Set(found.named)].sort()).toEqual([...NOT_A_SESSION].sort());
  });

  it('no shipped code patches them in through update or updateSession', () => {
    expect(found.patches).toEqual([]);
  });

  it('compares stops by record id: the one object comparison is the record holding its own info', () => {
    expect(found.identityComparisons.filter((at) => !at.startsWith(`${OWNER}:`))).toEqual([]);
    expect(found.identityComparisons.filter((at) => at.startsWith(`${OWNER}:`))).toHaveLength(1);
  });

  it('the stop readers are called by the pinned read and the step\'s snapshot, each with its pin, and nowhere else', () => {
    expect([...found.readerCalls].sort()).toEqual([
      'src/session/execution/execution-controller.ts composeStopSnapshot pin',
      'src/session/inspection/pinned-stop-read.ts composeStopSnapshot pin',
      'src/session/inspection/pinned-stop-read.ts describeStopLocation pin'
    ]);
  });

  it('sees the forms it claims to see', () => {
    const probe = scanSource('probe.ts', [
      'session.lastStop = x;',
      'other.stopRecord = y;',
      'a.b.lastShownStop = z;',
      'this.lastStop = w;',
      'store.update(id, { lastStop: v });',
      'if (s.lastStop === before) {}',
      'if (before !== s.lastStop) {}',
      'if (p.stopRef === q) {}',
      'if (s.lastStop !== undefined) {}',
      'if (s.lastStop === null) {}',
      'describeStopLocation(ctx, id, tag);',
      'composeStopSnapshot(ctx, id, stack, tag, { pin });'
    ].join('\n'));
    expect(probe.writes).toEqual(['probe.ts:1', 'probe.ts:2', 'probe.ts:3']);
    expect(probe.patches).toEqual(['probe.ts:5']);
    expect(probe.identityComparisons).toEqual(['probe.ts:6', 'probe.ts:7', 'probe.ts:8']);
    expect(probe.readerCalls).toEqual(['probe.ts describeStopLocation no-pin', 'probe.ts composeStopSnapshot pin']);
  });
});
