// Linux arm64 probe. Both clients start at the beginning of the same recording.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

const [, , program, trace] = process.argv;
const rows = new Map(['initialize', 'capabilities', 'launch', 'failure stop', 'stack', 'locals',
  'counter', 'write watchpoint', 'reverseContinue', 'reverse stop', 'stepBack', 'step stop']
  .map(key => [key, { DAP: '-', MCP: '-' }]));
const host = '127.0.0.1';
const json = JSON.stringify;
let side;
function report(step, result, detail = '') {
  console.log(side, step, result, typeof detail === 'string' ? detail : json(detail));
  if (rows.has(step)) rows.get(step)[side] = result;
}

function bounded(promise, label) {
  let timer;
  const expiry = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label + ' timed out after 30s')), 30000);
  });
  return Promise.race([promise, expiry]).finally(() => clearTimeout(timer));
}

// Retain early events (including stops before a resume response). Only one
// reader at a time, even when launch and configurationDone are both in flight.
function inbox(input, output, dap) {
  let buffer = Buffer.alloc(0);
  let sequence = 0;
  let wake;
  let closed;
  const messages = [];
  function end(error) {
    closed = error;
    wake?.();
  }
  input.on('error', end).on('close', () => end(new Error('transport closed')));
  output.on('error', end);
  input.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    try {
      for (;;) {
        const split = buffer.indexOf(dap ? '\r\n\r\n' : '\n');
        if (split < 0) break;
        const start = dap ? split + 4 : 0;
        const size = dap ? Number(/Content-Length:\s*(\d+)/i.exec(buffer.toString('ascii', 0, split))[1]) : split;
        if (buffer.length < start + size) break;
        const msg = JSON.parse(buffer.toString('utf8', start, start + size));
        buffer = buffer.subarray(start + size + (dap ? 0 : 1));
        if (msg.event || msg.method) console.log(side, 'event', json(msg));
        messages.push(msg);
        wake?.();
      }
    } catch (error) {
      end(error);
    }
  });

  async function take(label, matches) {
    const read = async () => {
      for (;;) {
        const index = messages.findIndex(matches);
        if (index >= 0) return messages.splice(index, 1)[0];
        if (closed) throw closed;
        await new Promise(resolve => { wake = resolve; });
      }
    };
    return bounded(read(), label).catch(error => {
      report(label, 'FAIL', error.message);
      throw error;
    }).finally(() => { wake = undefined; });
  }
  function send(command, args = {}) {
    const id = ++sequence;
    const body = json(dap ? { seq: id, type: 'request', command, arguments: args }
      : { jsonrpc: '2.0', id, method: command, params: args });
    output.write(dap ? 'Content-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body : body + '\n');
    return id;
  }
  async function request(command, args, validate = () => true, label = command) {
    const id = send(command, args);
    const raw = await take(label, m => (dap ? m.request_seq : m.id) === id);
    const body = dap ? raw.body : raw.result;
    const ok = (dap ? raw.success : !raw.error) && validate(body);
    const detail = command === 'tools/list' && ok ? body.tools.map(t => t.name) : raw;
    report(label, ok ? 'PASS' : 'FAIL', detail);
    return ok ? body ?? {} : null;
  }
  // CodeLLDB can report one stop twice (seen at entry under an rr replay): a resume must not read the
  // duplicate as its own stop, so stops already queued are dropped before each resume.
  function dropStops() {
    for (let i = messages.length - 1; i >= 0; i--) if (messages[i].event === 'stopped') messages.splice(i, 1);
  }
  return { take, send, request, dropStops };
}

async function direct(socket, remote) {
  const { request, send, take, dropStops } = inbox(socket, socket, true);
  const caps = await request('initialize', {
    adapterID: 'lldb', clientID: 'rr-probe', pathFormat: 'path',
    linesStartAt1: true, columnsStartAt1: true, supportsVariableType: true
  });
  if (!caps) return;
  const flags = ['supportsStepBack', 'supportsDataBreakpoints']
    .map(k => k + '=' + (caps[k] ?? 'absent')).join(' ');
  report('capabilities', 'PASS', flags);
  rows.get('capabilities').DAP = flags;
  const launch = send('launch', {
    ...remote, targetCreateCommands: ['target create "' + program + '"'],
    stopOnEntry: true, terminal: 'console'
  });
  let reply = await take('initialized', m => m.event === 'initialized' || m.request_seq === launch);
  if (reply.type === 'response') {
    report('launch', reply.success ? 'PASS' : 'FAIL', reply);
    if (!reply.success) return;
    await take('initialized', m => m.event === 'initialized');
  }
  report('initialized', 'PASS');
  await request('configurationDone');
  if (reply.type !== 'response') {
    reply = await take('launch', m => m.request_seq === launch);
    report('launch', reply.success ? 'PASS' : 'FAIL', reply);
    if (!reply.success) return;
  }

  let threadId;
  async function stop(label) {
    const event = await take(label, m => ['stopped', 'terminated', 'exited'].includes(m.event));
    if (event.event !== 'stopped') {
      report(label, 'FAIL', event);
      throw new Error('replay ended');
    }
    threadId = event.body.threadId ?? (await request('threads'))?.threads[0]?.id;
    const stack = await request('stackTrace', { threadId, levels: 20 }, b => b?.stackFrames?.length,
      label === 'failure stop' ? 'stack' : label + ' stack');
    const frames = stack?.stackFrames ?? [];
    const top = frames[0];
    const location = top && (top.source?.path ?? top.source?.name ?? top.name) + ':' + top.line;
    const abort = /SIGABRT|abort|signal 6/i.test(json([event.body, frames.map(f => f.name)]));
    // A reverse step counts only when it lands in the program's own source: the first run answered the
    // reverse requests and stopped again on the same signal with the same counter, which proves nothing.
    const backwards = label === 'reverse stop' || label === 'step stop';
    const bad = (label === 'failure stop' && !abort) || (backwards && !/race\.c/.test(location ?? ''));
    report(label, bad ? 'FAIL' : 'PASS', { stop: event, location, top });
    if (rows.has(label)) rows.get(label).DAP += ' ' + event.body.reason + ' ' + (location ?? 'no frame');
    return { frames, abort };
  }
  const entry = await stop('entry');
  dropStops();
  if (!entry.abort && !await request('continue', { threadId })) return;
  if (entry.abort) {
    report('failure stop', 'PASS', 'already at abort on entry');
    rows.get('stack').DAP = entry.frames.length ? 'PASS' : 'FAIL';
  }
  const { frames } = entry.abort ? entry : await stop('failure stop');
  const frameId = (frames.find(f => f.source?.name === 'race.c' || f.name === 'main') ?? frames[0])?.id;
  const scopes = (await request('scopes', { frameId }))?.scopes ?? [];
  const locals = scopes.find(s => /local/i.test(s.name));
  if (locals) await request('variables', { variablesReference: locals.variablesReference }, undefined, 'locals');
  else report('locals', 'FAIL', scopes);
  const counter = (id, label = 'counter') => request('evaluate',
    { frameId: id, context: 'watch', expression: 'counter' }, undefined, label);
  await counter(frameId);
  const scope = scopes.find(s => /static/i.test(s.name)) ?? scopes.find(s => /global/i.test(s.name));
  const info = await request('dataBreakpointInfo', {
    name: 'counter', frameId, variablesReference: scope?.variablesReference ?? 0
  }, b => b?.dataId);
  let watch = info && await request('setDataBreakpoints', {
    breakpoints: [{ dataId: info.dataId, accessType: 'write' }]
  }, b => b?.breakpoints?.[0]?.verified);
  if (!watch) {
    watch = await request('evaluate', { context: 'repl', frameId, expression: 'watchpoint set variable counter' },
      b => !/error:|failed/i.test(b?.result), 'REPL watchpoint');
  }
  report('write watchpoint', watch ? 'PASS' : 'FAIL');
  await request('evaluate', { context: 'repl', frameId, expression: 'watchpoint list' }, undefined, 'REPL watchpoint list');
  await request('evaluate', { context: 'repl', frameId, expression: 'watchpoint delete' }, undefined, 'REPL watchpoint delete');
  await request('evaluate', { context: 'repl', frameId, expression: 'breakpoint set --file race.c --line 13' },
    b => /Breakpoint \d+/.test(b?.result ?? ''), 'REPL breakpoint race.c:13');
  dropStops();
  if (await request('reverseContinue', { threadId })) {
    const back = await stop('reverse stop');
    if (back.frames.length) await counter(back.frames[0].id, 'counter after reverse');
  }
  dropStops();
  if (await request('stepBack', { threadId })) await stop('step stop');
  await request('disconnect', { terminateDebuggee: false });
}

async function server(child, remote) {
  const { request } = inbox(child.stdout, child.stdin, false);
  if (!await request('initialize', {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'rr-probe', version: '1' }
  })) return;
  child.stdin.write(json({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const list = await request('tools/list');
  if (!list) return;
  const names = list.tools.map(t => t.name);
  for (const tool of list.tools) {
    if (/reverse|step_back|watchpoint|data_breakpoint|supportsStepBack|supportsDataBreakpoints/i.test(json(tool))) {
      console.log('MCP related tool', json(tool));
    }
  }
  for (const [step, pattern] of [
    ['write watchpoint', /watchpoint|data_breakpoint/],
    ['reverseContinue', /reverse_continue|continue_back/],
    ['stepBack', /step_back/]
  ]) {
    if (!names.some(name => pattern.test(name))) report(step, 'absent', 'tools/list');
  }
  let sessionId;
  async function call(name, args = {}, label = name, validate = () => true) {
    console.log('MCP call', name, json(args));
    let answer;
    const result = await request('tools/call', { name, arguments: { sessionId, ...args } }, raw => {
      if (raw?.isError) return false;
      try {
        answer = JSON.parse(raw.content.find(c => c.type === 'text').text);
        return answer.success !== false && validate(answer);
      } catch { return false; }
    }, label);
    return result ? answer : null;
  }
  const created = await call('create_debug_session', { language: 'cpp' }, undefined, b => b.sessionId);
  if (!created) return;
  sessionId = created.sessionId;
  // The cpp adapter maps scriptPath to program and forwards both remote keys.
  const launched = await call('start_debugging', {
    scriptPath: program, dapLaunchArgs: { ...remote, stopOnEntry: true }
  }, 'launch');
  const wait = () => call('wait_for_stop', { timeout: 25000 }, undefined, b => b.state === 'paused');
  let paused = await wait();
  const isAbort = value => /SIGABRT|\babort\b|signal 6/i.test(json(value));
  // An entry trap can itself be reported as an exception.
  if (paused && !isAbort(paused.lastStop) &&
      !isAbort(await call('get_stack_trace', { includeInternals: true }, 'entry stack'))) {
    if (await call('continue_execution')) paused = await wait();
  }
  const stack = await call('get_stack_trace', { includeInternals: true }, 'stack', b => b.stackFrames?.length);
  const abort = isAbort([paused?.lastStop, stack]);
  report('failure stop', abort ? 'PASS' : 'FAIL', paused ?? 'no confirmed pause');
  rows.get('failure stop').MCP += ' ' + (paused?.lastStop?.reason ?? stack?.stopReason?.reason ?? 'reason unreported');
  await call('get_local_variables', {}, 'locals');
  const main = stack?.stackFrames.find(f => f.file?.endsWith('race.c') || f.name === 'main');
  await call('evaluate_expression', { expression: 'counter', frameId: main?.id, timeout: 25000 }, 'counter');
  const visible = json([created, launched, paused, stack]).match(/supports(?:StepBack|DataBreakpoints)":(?:true|false)/g);
  report('capabilities', visible ? 'PASS' : 'unreported', visible ?? 'no DAP flags in successful session answers');
  if (visible) rows.get('capabilities').MCP = visible.join(' ');
  // v1.12.3 MANUAL.md#reverse-debugging documents DAP, no reverse LLDB
  // console command. Only invoke reverse operations advertised by this server.
  for (const [name, label, next] of [
    ['reverse_continue', 'reverseContinue', 'reverse stop'], ['step_back', 'stepBack', 'step stop']
  ]) {
    if (names.includes(name) && await call(name, {}, label)) {
      const stopped = await wait();
      report(next, stopped ? 'PASS' : 'FAIL', stopped);
      await call('get_stack_trace', { includeInternals: true });
    }
  }
  await call('close_debug_session');
}

async function run(mode, port) {
  side = mode;
  const children = [];
  let socket;
  let failed;
  function start(command, args, stdio = 'inherit') {
    const child = spawn(command, args, { detached: true, stdio });
    child.on('error', error => { failed = error; });
    child.on('exit', (code, signal) => { failed = new Error(command + ' exited ' + (signal ?? code)); });
    children.push(child);
    return child;
  }
  // A readiness connection would consume rr's debugger session.
  async function listening(p) {
    const address = '0100007F:' + p.toString(16).toUpperCase();
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      if (failed) throw failed;
      if (readFileSync('/proc/net/tcp', 'utf8').split('\n').some(line => {
        const fields = line.trim().split(/\s+/);
        return fields[1] === address && fields[3] === '0A';
      })) return;
      await delay(100);
    }
    throw new Error('no loopback listener on ' + p);
  }
  try {
    start('rr', ['replay', '-h', host, '-s', String(port), '-k', trace]);
    await listening(port);
    report('rr replay', 'PASS', port);
    const remote = { processCreateCommands: ['gdb-remote ' + host + ':' + port], reverseDebugging: true };
    if (mode === 'DAP') {
      const adapterPort = port + 1;
      delete process.env.PYTHONHOME;
      delete process.env.PYTHONPATH;
      delete process.env.CODELLDB_STARTUP;
      start(process.env.CODELLDB_PATH, ['--port', String(adapterPort)]);
      await listening(adapterPort);
      socket = connect(adapterPort, host);
      await bounded(new Promise((resolve, reject) => {
        socket.once('connect', resolve).once('error', reject);
      }), 'connect');
      report('CodeLLDB TCP', 'PASS');
      await direct(socket, remote);
    } else {
      await server(start(process.execPath, ['dist/index.js', 'stdio'], ['pipe', 'pipe', 'inherit']), remote);
    }
  } catch (error) {
    report('probe', 'FAIL', error.message);
    process.exitCode = 1;
  } finally {
    socket?.destroy();
    for (const child of children.reverse()) {
      child.stdin?.destroy();
      child.stdout?.destroy();
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch (error) {
          if (error.code !== 'ESRCH') console.error(error);
        }
      }
    }
  }
}

await run('DAP', 50505);
await run('MCP', 50507);
console.log('step | direct DAP | through the server');
for (const [key, row] of rows) console.log([key, row.DAP, row.MCP].join(' | '));

