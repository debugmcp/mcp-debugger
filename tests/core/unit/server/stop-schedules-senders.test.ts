import { existsSync, readFileSync, readdirSync } from 'node:fs';
import ts from 'typescript';
import { expect, it } from 'vitest';

// PR 3 review inventory. The scan matches selected property calls by name.
// It misses aliased or bare calls, element access, renamed wrappers and raw
// socket.write(encodeDapMessage(...)) writers. It doesn't classify setVariable
// or setExpression, both of which can execute code like evaluate.
//
// Manual inventory (repository paths at 13009f5c). Review these separately
// from the call counts below, including the direction of each transport.
// src/proxy/minimal-dap.ts:897,907              DAP request to adapter
// src/proxy/minimal-dap.ts:998,1001             generic DAP message to adapter
// src/proxy/cdp-proxy-client.ts:147             CDP method to engine
// src/proxy/dap-mirror-server.ts:425            outbound to mirror client
// packages/adapter-cobol/src/shim/engine-client.ts:133   DAP to engine
// packages/adapter-cobol/src/shim/client-connection.ts:144   DAP to client
// packages/adapter-dart/src/bridge/dap-stdio-bridge-core.ts:237   stdin relay
// packages/adapter-dotnet/src/utils/netcoredbg-bridge-core.ts:175 stdin relay
// packages/shared/src/interfaces/adapter-policy-js.ts:1584,1585
//   setVariable and setExpression route to the child through generic dispatch.
// packages/adapter-cobol/src/shim/router.ts:358,359,878
//   setVariable and setExpression forward unless rejected for COBOL data.
//
// Scanned inventory. Paths relative to src/, lines at 2c9a3934.
// Compare the multiset of calls, not line numbers: adding an import should
// not require touching this table. Include dynamic dispatch and implicit
// execution as well as explicit movers. The latter two need different
// treatment when deciding which writes actually advance the motion count.
const senders: [file: string, lines: number[], command: string][] = [
  // The three step verbs share one dispatch (options at 113/120/127).
  ['session/execution/execution-controller', [619], 'options.command'],
  ['session/execution/execution-controller', [747], 'continue'],
  ['session/session-manager-operations', [404, 415], 'continue'],
  ['server', [710], 'continue'],
  ['server/handlers/execution-tools', [106], 'continueExecution'],
  // Hidden entry or bookkeeping stop resumes via the same continue.
  ['session/session-manager-core', [2429], 'handleAutoContinue'],
  ['session/session-manager', [36], 'resumeUnseenStop'],
  ['session/execution/execution-controller', [880], 'requestPause'],
  ['session/attach/attach-controller', [428], 'requestPause'],
  ['session/execution/pause-coordinator', [164], 'pause'],
  ['session/execution/pause-coordinator', [249], 'evaluate'], // wake before pause
  ['session/inspection/expression-evaluator', [230, 232], 'evaluate'],
  ['session/launch/debug-launcher', [1161], 'restart'],
  // hotReload is named by packages/shared/src/interfaces/adapter-policy-dart.ts:200,223.
  ['session/live-update/live-update-controller', [84, 85], 'plan.command'],
  ['session/attach/target-release', [56], 'disconnect'],
  ['session/session-manager-core', [1306], 'disconnect'],
  ['session/session-manager-core', [1848], 'CHILD_RELEASE_COMMAND'],

  // Root, adopted children and program-target routing. Both direct and
  // queued worker paths converge on minimal-dap.ts:907 (socket.write).
  ['proxy/proxy-manager', [662], 'terminate'],
  ['proxy/proxy-manager', [729], 'command'],
  ['proxy/proxy-manager', [994], 'CHILD_RELEASE_COMMAND'],
  ['proxy/child-proxy-view', [152], 'CHILD_ADOPT_COMMAND'],
  ['proxy/child-proxy-view', [196], 'CHILD_CLOSE_COMMAND'],
  ['proxy/child-proxy-view', [229], 'command'],
  ['proxy/dap-proxy-worker', [2085, 2291, 2292, 2402, 2412, 2413], 'payload.dapCommand'],
  ['proxy/dap-proxy-worker', [2496], 'pause'],
  ['proxy/dap-proxy-worker', [2790], 'command'], // mirror incl. evaluate
  ['proxy/dap-mirror-server', [289], 'command'],
  ['proxy/minimal-dap', [762], 'command'],
  ['proxy/child-session-manager', [216], 'command'],
  ['proxy/child-session-manager', [784], 'configurationDone'],
  ['proxy/child-session-manager', [834], 'attachArgs.command'],
  ['proxy/child-session-manager', [974, 982], 'pause'],
  ['proxy/child-connections', [686, 706], 'command'],
  ['proxy/child-connections', [429, 629], 'disconnect'],
  ['proxy/throwaway-release', [86], 'configurationDone'],
  ['proxy/throwaway-release', [95], 'attach'],
  ['proxy/throwaway-release', [101], 'disconnect'],
  ['proxy/dap-proxy-connection-manager', [529], 'requestCommand'], // launch/attach
  ['proxy/dap-proxy-connection-manager', [541], 'attach'],
  ['proxy/dap-proxy-connection-manager', [594], 'configurationDone'],
  ['proxy/dap-proxy-connection-manager', [441], 'disconnect'],
  ['proxy/dap-proxy-worker', [2596, 2671, 2947], 'resumeBeforeDetach'],
  ['proxy/dap-proxy-worker', [2876], 'continue'], // stepped LLDB thread
  ['proxy/dap-proxy-worker', [2917], 'terminate'],
  ['proxy/dap-proxy-worker', [2604, 2685, 3319], 'disconnect'],

  // CDP goes through cdp-proxy-client.ts:147. Step verbs at js-stepper.ts:146.
  ['proxy/js-target-services', [53], 'command'],
  ['proxy/js-stepper', [590], 'command'],
  ['proxy/js-stepper', [846], 'Debugger.resume'],
  ['proxy/cdp-function-breakpoint-bridge', [336, 425, 490, 522, 829], 'Runtime.evaluate'],
  ['proxy/cdp-function-breakpoint-bridge', [821, 886], 'Debugger.evaluateOnCallFrame'],
  ['proxy/child-connections', [557], 'command'],
  ['proxy/child-session-manager', [348], 'command'],
  ['../packages/shared/src/interfaces/adapter-policy-js', [1056], 'configurationDone'],
  ['../packages/shared/src/interfaces/adapter-policy-js', [1197], 'attach'],
  ['../packages/shared/src/interfaces/adapter-policy-js', [1314], 'launch'],
  // COBOL's shim has its own engine below the worker's observation boundary.
  ['../packages/adapter-cobol/src/shim/router', [250], 'request'],
  ['../packages/adapter-cobol/src/shim/router', [960], "loop.plan?.escapeWatch ? 'next' : 'continue'"],
  ['../packages/adapter-cobol/src/shim/router', [1171], 'continue'],
  ['../packages/adapter-cobol/src/shim/router', [1218], 'evaluate'],
  ['../packages/adapter-cobol/src/shim/router', [1491], 'continuation'],
  ['../packages/adapter-cobol/src/shim/memory-reader', [197], 'evaluate'],
  ['../packages/adapter-cobol/src/shim/perform-escape', [27], 'evaluate'],
  ['../packages/adapter-cobol/src/shim/perform-frames', [36, 47, 55, 70], 'evaluate'],
  ['../packages/adapter-cobol/src/shim/runtime-message', [85], 'command'],
  ['../packages/adapter-cobol/src/shim/shim-core', [221], 'disconnect'],
  // Before attach, outside the worker's lifetime.
  ['../packages/adapter-javascript/src/utils/inspector-activation', [209], 'Runtime.evaluate']
];

const actions = new Set([
  'continue', 'next', 'stepIn', 'stepOut', 'pause', 'goto', 'restart', 'restartFrame',
  'reverseContinue', 'stepBack', 'terminate', 'disconnect', 'hotReload', 'evaluate',
  'configurationDone', 'launch', 'attach', 'Debugger.resume', 'Debugger.stepInto',
  'Debugger.stepOver', 'Debugger.stepOut', 'Debugger.evaluateOnCallFrame', 'Runtime.evaluate'
]);
const delegates = new Set(['continue', 'continueExecution', 'handleAutoContinue', 'resumeUnseenStop',
  'resumeBeforeDetach', 'requestPause', 'disconnect']);

function commandOf(call: ts.CallExpression, name: string): string | undefined {
  const arg = call.arguments[name === 'sendDapRequestAs' ? 1 : 0];
  if (!arg) return;
  if (delegates.has(name)) return name;
  if (name === 'forward' && call.expression.getText().endsWith('engine.forward')) return 'request';
  if (name === 'request' && /(?:engine|stepper)\??\.request$/.test(call.expression.getText())) {
    return ts.isStringLiteralLike(arg) ? actions.has(arg.text) ? arg.text : undefined : arg.getText();
  }
  if (!['sendRequest', 'sendDapRequest', 'sendDapRequestAs', 'forwardRequest', 'send'].includes(name)) return;
  if (ts.isStringLiteralLike(arg)) return actions.has(arg.text) ? arg.text : undefined;
  const expression = arg.getText();
  if (name === 'send') {
    // Exclude IPC messages and CDP barriers. Detect inline inspector commands.
    if (expression === 'command' && call.expression.getText().startsWith('cdp.')) return expression;
    return [...actions].find(action => expression.includes("'" + action + "'"));
  }
  if (!expression.startsWith('MIRROR_')) return expression;
}

it('inventories moving DAP and engine request sites, including child and hidden resumes', () => {
  const sites: string[] = [];
  const roots = ['src', ...readdirSync('packages').map(p => 'packages/' + p + '/src').filter(p => existsSync(p))];
  for (const root of roots) {
    for (const name of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
      if (!name.endsWith('.ts')) continue;
      const file = root + '/' + name.replaceAll('\\', '/');
      const text = readFileSync(file, 'utf8');
      if (!/send|request|forwardRequest|continue|Continue|resume|requestPause|disconnect/.test(text)) continue;
      const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
      function visit(node: ts.Node) {
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
          const command = commandOf(node, node.expression.name.text);
          if (command) sites.push(file + ' ' + command);
        }
        ts.forEachChild(node, visit);
      }
      visit(source);
    }
  }
  const expected = senders.flatMap(([file, lines, command]) =>
    lines.map(() => (file.startsWith('../') ? file.slice(3) : 'src/' + file) + '.ts ' + command));
  expect(sites.sort()).toEqual(expected.sort());
});
