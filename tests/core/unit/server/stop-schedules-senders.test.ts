import { existsSync, readFileSync, readdirSync } from 'node:fs';
import ts from 'typescript';
import { expect, it } from 'vitest';

// PR 3 review inventory. The scan matches selected property calls by name.
// It rejects common raw DAP aliases. It misses computed keys, renamed wrappers and raw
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
// packages/adapter-cobol/src/shim/router.ts:415,416,1009
//   setVariable and setExpression forward unless rejected for COBOL data.
//
// Paths relative to src/. Moving sites at 2c9a3934, stop reads at row 7.
// Compare the multiset of calls, not line numbers: adding an import should
// not require touching this table. Include dynamic dispatch and implicit
// execution as well as explicit movers. The latter two need different
// treatment when deciding which writes actually advance the motion count.
const senders: [file: string, lines: number[], command: string][] = [
  // Raw stop reads. Only the bound reader composes inspection answers.
  ['session/inspection/bound-stop-reader', [120], 'view stackTrace'],
  ['session/inspection/bound-stop-reader', [121], 'view threads'],
  ['session/inspection/bound-stop-reader', [122], 'view scopes'],
  ['session/inspection/bound-stop-reader', [123], 'view variables'],
  ['session/inspection/bound-stop-reader', [124], 'view exceptionInfo'],
  ['session/inspection/bound-stop-reader', [125], 'view source'],
  // Control discovery and pre-publication classification.
  ['session/attach/attach-verification', [218], 'proxyManager threads'],
  ['session/execution/execution-controller', [1012, 1187], 'session.proxyManager threads'],
  ['session/session-manager-core', [2120], 'proxyManager stackTrace'], // reason policy before settle
  ['proxy/child-session-manager', [973], 'threads'], // pause adopted child
  ['proxy/dap-proxy-worker', [1579, 2573], 'threads'], // backfill and initial pause
  ['proxy/js-stepper', [814], 'stackTrace'], // decide whether to keep walking
  // These receivers are bound readers (or the narrower StopReadPort).
  ['server', [737], 'reader threads'],
  ['session/execution/execution-controller', [310], 'reader threads'],
  ['session/attach/attach-controller', [618], 'proxyManager stackTrace'],
  ['session/session-manager-core', [2553], 'enrichment exceptionInfo'],
  ['session/session-manager-data', [203], 'reader variables'],
  ['session/session-manager-data', [318], 'reader scopes'],
  ['session/inspection/frame-anchor-resolver', [461, 467, 472], 'proxyManager stackTrace'],
  ['session/inspection/frame-anchor-resolver', [814, 819], 'proxyManager threads'],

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
  ['session/execution/pause-coordinator', [253], 'proxyManager evaluate'], // wake before pause
  ['session/inspection/bound-stop-reader', [144], 'view! evaluate'],
  ['session/launch/debug-launcher', [1161], 'restart'],
  // hotReload is named by packages/shared/src/interfaces/adapter-policy-dart.ts:200,223.
  ['session/live-update/live-update-controller', [84, 85], 'plan.command'],
  ['session/attach/target-release', [56], 'disconnect'],
  ['session/session-manager-core', [1306], 'disconnect'],
  ['session/session-manager-core', [1848], 'CHILD_RELEASE_COMMAND'],

  // Root, adopted children and program-target routing. Both direct and
  // queued worker paths converge on minimal-dap.ts:907 (socket.write).
  ['proxy/proxy-manager', [662], 'terminate'],
  ['proxy/proxy-manager', [808], 'command'],
  ['proxy/proxy-manager', [994], 'CHILD_RELEASE_COMMAND'],
  ['proxy/child-proxy-view', [152], 'CHILD_ADOPT_COMMAND'],
  ['proxy/child-proxy-view', [196], 'CHILD_CLOSE_COMMAND'],
  ['proxy/child-proxy-view', [229], 'command'],
  ['proxy/dap-proxy-worker', [2192, 2511, 3127], 'payload.dapCommand'],
  ['proxy/dap-proxy-worker', [2496], 'pause'],
  ['proxy/dap-proxy-worker', [2790], 'command'], // mirror incl. evaluate
  ['proxy/dap-mirror-server', [289], 'command'],
  ['proxy/minimal-dap', [834, 835], 'command'],
  ['proxy/child-session-manager', [216], 'command'],
  ['proxy/child-session-manager', [784], 'configurationDone'],
  ['proxy/child-session-manager', [834], 'attachArgs.command'],
  ['proxy/child-session-manager', [974, 982], 'pause'],
  ['proxy/child-connections', [686, 706], 'command'],
  ['proxy/child-connections', [436], 'disconnect'],
  ['proxy/throwaway-release', [86], 'configurationDone'],
  ['proxy/throwaway-release', [95], 'attach'],
  ['proxy/throwaway-release', [101], 'disconnect'],
  ['proxy/dap-proxy-connection-manager', [529], 'requestCommand'], // launch/attach
  ['proxy/dap-proxy-connection-manager', [541], 'attach'],
  ['proxy/dap-proxy-connection-manager', [594], 'configurationDone'],
  ['proxy/dap-proxy-connection-manager', [441], 'disconnect'],
  ['proxy/dap-proxy-worker', [2999], 'resumeBeforeDetach'],
  ['proxy/dap-proxy-worker', [2876], 'continue'], // stepped LLDB thread
  ['proxy/dap-proxy-worker', [2917], 'terminate'],
  ['proxy/dap-proxy-worker', [3013], 'disconnect'],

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
  ['../packages/adapter-cobol/src/shim/router', [317], 'request'],
  ['../packages/adapter-cobol/src/shim/router', [1124], 'command'],
  ['../packages/adapter-cobol/src/shim/router', [1346], 'continue'],
  ['../packages/adapter-cobol/src/shim/router', [1385], 'evaluate'],
  ['../packages/adapter-cobol/src/shim/router', [1842], 'continuation'],
  ['../packages/adapter-cobol/src/shim/handlers/stack-trace', [52], 'evaluate'],
  ['../packages/adapter-cobol/src/shim/memory-reader', [197], 'evaluate'],
  ['../packages/adapter-cobol/src/shim/perform-escape', [27], 'evaluate'],
  ['../packages/adapter-cobol/src/shim/perform-frames', [36, 47, 55, 70], 'evaluate'],
  ['../packages/adapter-cobol/src/shim/runtime-message', [85], 'command'],
  ['../packages/adapter-cobol/src/shim/shim-core', [221], 'disconnect'],
  // Before attach, outside the worker's lifetime.
  ['../packages/adapter-javascript/src/utils/inspector-activation', [209], 'Runtime.evaluate']
];

const reads = new Set(['stackTrace', 'threads', 'scopes', 'variables', 'exceptionInfo', 'source']);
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
  if (ts.isStringLiteralLike(arg)) {
    if (name !== 'send' && reads.has(arg.text)) return arg.text;
    return actions.has(arg.text) ? arg.text : undefined;
  }
  const expression = arg.getText();
  if (name === 'send') {
    // Exclude IPC messages and CDP barriers. Detect inline inspector commands.
    if (expression === 'command' && call.expression.getText().startsWith('cdp.')) return expression;
    return [...actions].find(action => expression.includes("'" + action + "'"));
  }
  if (!['MIRROR_EXPOSE_COMMAND', 'MIRROR_UNEXPOSE_COMMAND'].includes(expression)) return expression;
}

it('inventories stop reads, moving DAP and engine request sites, including child and hidden resumes', () => {
  const sites: string[] = [];
  const records: Record<string, Record<string, number>> = {};
  const roots = ['src', ...readdirSync('packages').map(p => 'packages/' + p + '/src').filter(p => existsSync(p))];
  for (const root of roots) {
    for (const name of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
      if (!name.endsWith('.ts')) continue;
      const file = root + '/' + name.replaceAll('\\', '/');
      const text = readFileSync(file, 'utf8');
      if (!/send|request|forwardRequest|continue|Continue|resume|requestPause|disconnect|lastStop|stopAtRead|stopRef|resolveDirect|\bstop\b|publish|finalize|finish/.test(text)) continue;
      const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
      function visit(node: ts.Node) {
        // Record reads and output keys, including literal indexing, destructuring
        // and shorthand fields. Exclude worker replay and transport DTOs.
        if (root === 'src' && !/^src\/(proxy|dap-core)\//.test(file) &&
            (ts.isIdentifier(node) || ts.isStringLiteralLike(node))) {
          const key = node.text;
          const parent = node.parent;
          const member = ts.isPropertyAccessExpression(parent) && parent.name === node;
          // A same-count substitution (session.lastStop for data.lastStop)
          // in an untyped JSON response must not look like an identity check.
          const handlerMember = member && key === 'lastStop' && file.startsWith('src/server/handlers/');
          if (key === 'lastStop' || key === 'stopAtRead' || (member && (key === 'stopRef' || key === 'resolveDirect')) ||
              (key === 'stop' && (member || ts.isElementAccessExpression(parent) || ts.isBindingElement(parent)) &&
                !(ts.isCallExpression(parent.parent) && parent.parent.expression === parent)) ||
              ((['publish', 'publishRecord', 'finalize'].includes(key) || (member && key === 'finish')) &&
                ts.isCallExpression(member ? parent.parent : parent))) {
            const counts = records[file.slice(4, -3)] ??= {};
            const use = handlerMember ? parent.getText() : key;
            counts[use] = (counts[use] ?? 0) + 1;
          }
        }
        // A detached method, bracket access or destructured alias would
        // otherwise evade the command inventory below.
        if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) &&
            ['sendDapRequest', 'sendDapRequestAs'].includes(node.text)) {
          const parent = node.parent;
          if (ts.isElementAccessExpression(parent) || ts.isBindingElement(parent) ||
              (ts.isPropertyAccessExpression(parent) && (!ts.isCallExpression(parent.parent) || parent.parent.expression !== parent))) {
            sites.push(file + ' indirect ' + node.text);
          }
        }
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
          const command = commandOf(node, node.expression.name.text);
          if (command) {
            // Replacing a reader by session.proxyManager in the same file
            // must fail even if the command counts are unchanged.
            const direct = node.expression.name.text === 'sendDapRequest' &&
              (reads.has(command) || command === 'evaluate');
            const receiver = direct ? node.expression.expression.getText() + ' ' : '';
            sites.push(file + ' ' + receiver + command);
          }
        }
        ts.forEachChild(node, visit);
      }
      visit(source);
    }
  }
  const expected = senders.flatMap(([file, lines, command]) =>
    lines.map(() => (file.startsWith('../') ? file.slice(3) : 'src/' + file) + '.ts ' + command));
  expect.soft(sites.sort()).toEqual(expected.sort());
  // Keep the projection gates in the inventory too. A new use in a handler
  // or an omitted final check must fail even if the answer is an untyped object.
  expect(records).toEqual({
    server: { publish: 1, stopAtRead: 3 },
    'server/handlers/execution-tools': {
      'session.lastStop': 1, 'current.lastStop': 2, 'data?.lastStop': 3, 'data.lastStop': 2,
      'response.lastStop': 2, 'resultData.lastStop': 1, 'resultData?.lastStop': 1,
      lastStop: 2, publishRecord: 1, stop: 1
    },
    'server/handlers/inspection-tools': { lastStop: 3, stopAtRead: 1 },
    'server/handlers/session-tools': { 'session.lastStop': 2, 'mappedSession.lastStop': 1 },
    'server/tool-dispatch': { finish: 1 },
    'session/attach/attach-controller': { lastStop: 3 },
    'session/breakpoints/launch-warnings': { lastStop: 4 },
    'session/execution/execution-controller': { lastStop: 37, stopRef: 1, publish: 4, publishRecord: 1, stop: 13 },
    'session/execution/pause-coordinator': { lastStop: 7 },
    'session/inspection/arrival': { finalize: 3, lastStop: 2, publish: 1, stop: 7 },
    'session/inspection/bound-stop-reader': { lastStop: 3, stopRef: 2 },
    'session/inspection/expression-evaluator': { publish: 1 },
    'session/inspection/frame-anchor-resolver': { finalize: 1, lastStop: 12, stop: 1, stopAtRead: 1 },
    'session/inspection/stop-location': { stop: 1 },
    'session/inspection/stop-snapshot': { lastStop: 1, stop: 1, stopRef: 2 },
    'session/launch/debug-launcher': { lastStop: 1, publish: 1, stop: 4 },
    'session/live-update/live-update-controller': { stop: 2 },
    'session/machine/shadow': { lastStop: 3, stop: 2 },
    'session/machine/transition-table': { stop: 3 },
    'session/session-manager-core': { finalize: 1, lastStop: 14 },
    'session/session-manager-data': { publish: 1, resolveDirect: 2 },
    'session/session-store': { lastStop: 5 }
  });
});
