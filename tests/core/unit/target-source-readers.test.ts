/**
 * Syntax guard for host reads. It cannot see dynamic dispatch through computed
 * names or reads hidden in helpers outside the scanned trees.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const worker = 'src/proxy/dap-proxy-worker.ts';
const checker = 'src/session/breakpoints/build-staleness.ts';
const gateway = 'src/session/target-source.ts';

// Count each read, including additional calls in an already reviewed function.
const allowed = {
  [gateway + ':readForAnchors']: 1, // Fresh source for anchor replay, behind the locality check.
  [checker + ':firstProvedByMap']: 1, // Read a candidate source map after checking its size.
  [checker + ':gatherContext']: 2, // Locate tsconfig and the package boundary.
  [checker + ':readTsconfig']: 1, // Read compiler output settings.
  [checker + ':stamp']: 1, // Compare source and generated file timestamps.
  'src/session/launch/proxy-failure-diagnostics.ts:readProxyLogTail': 1, // Read the worker log.
  'src/session/launch/proxy-launcher.ts:prepareLaunchInputs': 1, // Check whether the launch script is a directory.
  'src/session/session-manager-core.ts:readTopFrameLine/readLine': 1, // JS entry classification only, JS launches are local today.
  'src/session/launch/spawn-command.ts:describeAdapterRuntime': 1, // Select the adapter working directory for the launch preview.
  [worker + ':startAdapterAndConnect']: 1, // Select the adapter working directory at spawn.
  [worker + ':resolveEntryBreakpointLine']: 1, // Dart entry scan only, Dart launches are local today.
  [worker + ':maybeSynthesizeExitedEvent']: 2 // Check and read the process exit marker.
};

function files(dir: string): string[] {
  return readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap(entry => {
    const rel = dir + '/' + entry.name;
    return entry.isDirectory() ? files(rel) : /(?<!\.d)\.ts$/.test(rel) ? [rel] : [];
  });
}

function scan(rel: string, text: string) {
  const source = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
  const violations = new Set<string>();
  const reads: string[] = [];
  const aliases = new Map<string, string>();
  const direct = /^(?:read|readSync|readFile|readFileSync|readTail|pathExists|exists|existsSync|stat|statSync|lstat|lstatSync|access|accessSync|createReadStream|open|openSync|realpath|realpathSync|fstat|fstatSync|readdir|readdirSync|readlink|readlinkSync)$/;
  const restricted = /^(?:lineReader|LineReader|createLineReader|buildStaleness|BuildStalenessChecker|createBuildStalenessChecker|getLineContext.*|getFileLines|checkExists)$/;

  function visit(node: ts.Node, scope: string): void {
    if ((ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node)) && node.name) scope = node.name.getText();
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isArrowFunction(node.initializer)) {
      scope = [scope, node.name.getText()].filter(Boolean).join('/');
    }
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isPropertyAccessExpression(node.initializer)) {
      aliases.set(node.name.getText(), node.initializer.name.text);
    }
    if (ts.isImportSpecifier(node) || ts.isBindingElement(node)) {
      aliases.set(node.name.getText(), (node.propertyName ?? node.name).getText());
    }
    const name = ts.isIdentifier(node) || ts.isStringLiteralLike(node) ? node.text : '';
    if (restricted.test(name) && rel !== gateway &&
        !(rel === checker && name.endsWith('BuildStalenessChecker')) &&
        !(rel === 'src/server.ts' && scope === 'startDebugging' && name === 'checkExists')) {
      violations.add(rel + ':' + scope + ':' + name);
    }
    // Count the reference itself, including .call, .apply, .bind and callbacks.
    const parent = node.parent;
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) ||
        (ts.isIdentifier(node) && (aliases.has(node.text) ||
          (ts.isCallExpression(parent) && (parent.expression === node || parent.arguments.includes(node))) ||
          (ts.isPropertyAccessExpression(parent) && parent.expression === node && ['call', 'apply', 'bind'].includes(parent.name.text))) &&
          !ts.isImportSpecifier(parent) && !ts.isBindingElement(parent) &&
          !(ts.isPropertyAccessExpression(parent) && parent.name === node) &&
          !(ts.isVariableDeclaration(parent) && parent.name === node))) {
      const expr = node;
      const method = ts.isPropertyAccessExpression(expr) ? expr.name.text :
        ts.isElementAccessExpression(expr) && ts.isStringLiteralLike(expr.argumentExpression) ? expr.argumentExpression.text :
        aliases.get(expr.getText()) ?? expr.getText();
      // Several policies accept a callback named read. Count bare read()
      // only when imported, destructured or assigned from a property.
      const callback = ts.isIdentifier(expr) && expr.text === 'read' && !aliases.has('read');
      // These methods consume the in-memory output ring.
      const ring = (rel === 'src/server/handlers/output-tools.ts' && ['buffer.read', 'buffer.readTail'].includes(expr.getText())) ||
        (rel === 'src/session/output-buffer.ts' && expr.getText() === 'this.read');
      // FileExistenceResult.exists is a boolean, never an fs.exists reference.
      const flag = ts.isPropertyAccessExpression(expr) && expr.getText() === 'fileCheck.exists';
      if (direct.test(method) && !callback && !ring && !flag) reads.push(rel + ':' + scope);
    }
    node.forEachChild(child => visit(child, scope));
  }
  visit(source, '');
  return { violations: [...violations], reads };
}

it('detects direct readers including an aliased fs import', () => {
  const found = scan('fixture.ts', `import { readFileSync as load, read } from 'node:fs';
    function bypass() { load(file); fs.stat(file); read(fd); reader['getLineContextResult'](file); }`);
  expect(found.reads).toEqual(['fixture.ts:bypass', 'fixture.ts:bypass', 'fixture.ts:bypass']);
  expect(found.violations).toEqual(['fixture.ts:bypass:getLineContextResult']);
});

it('counts indirect reads and readers passed as callbacks', () => {
  const found = scan('fixture.ts', `import { existsSync } from 'fs';
    function bypass() {
      fsp.readFile.call(null, file); fs.stat.apply(fs, args); fs.access.bind(fs);
      promise.then(fsp.readFile); files.filter(existsSync); readFile.call(fs, file);
    }`);
  expect(found.reads).toEqual(Array(6).fill('fixture.ts:bypass'));
});

it('routes target source through one module (#1667)', () => {
  const scanned = [...files('src/server'), ...files('src/session'), 'src/server.ts', worker]
    .map(rel => scan(rel, readFileSync(path.join(root, rel), 'utf8')));
  expect.soft(scanned.flatMap(s => s.violations)).toEqual([]);
  const counts: Record<string, number> = {};
  for (const key of scanned.flatMap(s => s.reads)) counts[key] = (counts[key] ?? 0) + 1;
  expect(counts).toEqual(allowed);
});
