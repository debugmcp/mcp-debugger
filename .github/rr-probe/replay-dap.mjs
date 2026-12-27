// Linux arm64 probe. Each session starts from the same recording.
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

const [, , program, trace] = process.argv;
const source = fileURLToPath(new URL('./race.c', import.meta.url));
const rows = ['GDB reference', 'DAP reverse', 'Abort unwind', 'MCP stacks',
  '1. Both breakpoints', '2. CodeLLDB from main', '3. GDB DAP']
  .map(question => ({ question, result: 'FAIL', detail: 'no evidence' }));
function measure(index, ok, detail) {
  Object.assign(rows[index], { result: ok ? 'PASS' : 'FAIL', detail });
}
const host = '127.0.0.1';
const json = JSON.stringify;
let side;
function report(step, result, detail = '') {
  console.log(side, step, result, typeof detail === 'string' ? detail : json(detail));
}

let gdbComparison = 'no GDB observations';
let gdbMoved = false;
let gdbInitialized = false;
function reference(combined = false) {
  const phases = combined ? [
    ['abort', 'continue'],
    ['reverse1', 'break race.c:13', 'watch -l counter', 'info breakpoints', 'echo reversing\\n', 'reverse-continue'],
    ['reverse2', 'reverse-continue'],
    ['reverse3', 'reverse-continue']
  ] : [
    ['abort', 'continue'],
    ['break', 'break race.c:13', 'reverse-continue'],
    ['watch', 'delete breakpoints', 'watch -l counter', 'reverse-continue'],
    ['step', 'reverse-step']
  ];
  const commands = ['set pagination off', 'set confirm off', ...phases.flatMap(([name, ...actions]) =>
    ['echo >>> ' + name + '\\n', ...actions, 'printf "counter=%ld pc=%p\\n", counter, $pc', 'bt'])];
  const args = ['replay', trace, '--', '-batch', ...commands.flatMap(c => ['-ex', c])];
  console.log('GDB rr', json(args));
  const run = spawnSync('timeout', ['-k', '5', '180', 'rr', ...args], {
    encoding: 'utf8', env: { ...process.env, DEBUGINFOD_URLS: '' }
  });
  console.log(run.stdout, run.stderr, run.error ?? '', 'GDB exit', run.status);
  const observations = phases.map(([name]) => {
    const block = run.stdout?.split('>>> ' + name + '\n')[1]?.split('>>> ')[0] ?? '';
    const [, counter, pc] = /counter=(-?\d+) pc=(0x[\da-f]+)/i.exec(block) ?? [];
    const line = /^#0\s+.*race\.c:(\d+)/m.exec(block)?.[1];
    const reason = /SIGABRT|(?:Hardware )?(?:watchpoint|breakpoint) \d+[:,]/i
      .exec(block.split('reversing\n').at(-1))?.[0];
    return { name, block, counter, pc, line, reason };
  });
  const [abort, bp, watch, step] = observations;
  if (combined) {
    const setup = /Breakpoint \d+ .*race\.c, line 13/i.test(bp.block) &&
      /watchpoint \d+:.*counter/i.test(bp.block);
    const complete = observations.every(o => o.reason && o.pc && /^#0/m.test(o.block));
    gdbMoved = setup && complete && run.status === 0 && /SIGABRT/.test(abort.block) &&
      observations.slice(1).some(o => o.line && o.pc !== abort.pc || Number(o.counter) < Number(abort.counter));
    gdbComparison = 'GDB setup=' + setup + ' exit=' + run.status + ' ' + observations.map(o => {
      return o.name + ' ' + (o.reason ?? '?') + ' @' + (o.line ? 'race.c:' + o.line : o.pc ?? '?') +
        ' counter=' + (o.counter ?? '?');
    }).join(', ');
    measure(4, false, gdbComparison + ' / CodeLLDB no evidence');
    return;
  }
  const hit = bp.line === '13' && /Breakpoint \d+,/i.test(bp.block);
  const write = /watchpoint \d+:.*counter/i.test(watch.block) && /Old value =/.test(watch.block);
  const ok = /SIGABRT/.test(abort.block) && hit && write && step.line && step.pc !== watch.pc
    && observations.every(o => o.pc && /^#0/m.test(o.block));
  measure(0, ok, observations.map(o =>
    o.name + ' counter=' + (o.counter ?? '?') + ' @' + (o.line ? 'race.c:' + o.line : o.pc ?? '?')
  ).join(', ') + ' breakpoint hit=' + hit + ' watch hit=' + write + ' exit=' + run.status);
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
function inbox(input, output, dap, transcript = false) {
  let buffer = Buffer.alloc(0);
  let sequence = 0;
  let wake;
  let closed;
  const messages = [];
  const outputs = [];
  function end(error) {
    closed = error;
    wake?.();
  }
  input.on('error', end).on('close', () => end(new Error('transport closed')));
  output.on('error', end);
  input.on('data', chunk => {
    if (transcript) console.log('GDB DAP <<', chunk.toString());
    buffer = Buffer.concat([buffer, chunk]);
    try {
      for (;;) {
        // rr and GDB can print startup diagnostics before the first DAP header.
        if (transcript) {
          const header = buffer.indexOf('Content-Length:');
          if (header < 0) break;
          buffer = buffer.subarray(header);
        }
        const split = buffer.indexOf(dap ? '\r\n\r\n' : '\n');
        if (split < 0) break;
        const start = dap ? split + 4 : 0;
        const size = dap ? Number(/Content-Length:\s*(\d+)/i.exec(buffer.toString('ascii', 0, split))[1]) : split;
        if (buffer.length < start + size) break;
        const msg = JSON.parse(buffer.toString('utf8', start, start + size));
        buffer = buffer.subarray(start + size + (dap ? 0 : 1));
        if (msg.event || msg.method) console.log(side, 'event', json(msg));
        if (msg.event === 'output') outputs.push(msg.body);
        else messages.push(msg);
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
    const packet = dap ? 'Content-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body : body + '\n';
    if (transcript) console.log('GDB DAP >>', packet);
    output.write(packet);
    return id;
  }
  async function request(command, args, validate = () => true, label = command) {
    const id = send(command, args);
    const raw = await take(label, m => (dap ? m.request_seq : m.id) === id);
    const body = dap ? raw.body : raw.result;
    const ok = (dap ? raw.success : !raw.error) && validate(body);
    const detail = command === 'tools/list' && ok ? body.tools.map(t => t.name) : raw;
    report(label, ok ? 'ACK' : 'FAIL', detail);
    return ok ? body ?? {} : null;
  }
  // CodeLLDB can report one stop twice (seen at entry under an rr replay): a resume must not read the
  // duplicate as its own stop, so stops already queued are dropped before each resume.
  function dropStops() {
    for (let i = messages.length - 1; i >= 0; i--) if (messages[i].event === 'stopped') messages.splice(i, 1);
  }
  const hasStop = () => messages.some(m => m.event === 'stopped');
  return { take, send, request, dropStops, outputs, hasStop };
}

async function direct(input, output, remote, mode) {
  const gdb = mode === 'GDB DAP';
  const ordinary = mode === 'DAP main';
  const { request, send, take, dropStops, outputs, hasStop } = inbox(input, output, true, gdb);
  const caps = await request('initialize', {
    adapterID: gdb ? 'gdb' : 'lldb', clientID: 'rr-probe', pathFormat: 'path',
    linesStartAt1: true, columnsStartAt1: true, supportsVariableType: true
  });
  if (!caps) throw new Error('initialize rejected');
  const flags = ['supportsStepBack', 'supportsDataBreakpoints']
    .map(k => k + '=' + (caps[k] ?? 'absent')).join(' ');
  report('capabilities', 'PASS', flags);
  let setup;
  let configured;
  if (gdb) {
    gdbInitialized = true;
    setup = flags;
    measure(6, false, setup);
    const method = await request('attach', {}) ? 'attach' :
      await request('launch', { stopOnEntry: true }) ? 'launch' : 'both rejected';
    configured = await request('configurationDone');
    setup += ' ' + method + ' configured=' + Boolean(configured);
    measure(6, false, setup);
  } else {
    const launch = send('launch', {
      ...remote, targetCreateCommands: ['target create "' + program + '"'],
      stopOnEntry: true, terminal: 'console'
    });
    let reply = await take('initialized', m => m.event === 'initialized' || m.request_seq === launch);
    if (reply.type === 'response') {
      report('launch', reply.success ? 'PASS' : 'FAIL', reply);
      if (!reply.success) throw new Error('launch failed');
      await take('initialized', m => m.event === 'initialized');
    }
    report('initialized', 'PASS');
    await request('configurationDone');
    if (reply.type !== 'response') {
      reply = await take('launch', m => m.request_seq === launch);
      report('launch', reply.success ? 'PASS' : 'FAIL', reply);
      if (!reply.success) throw new Error('launch failed');
    }
  }

  // Serialize console commands and allow output delivered just after the response.
  // Keep the raw events above too, including any outside this capture window.
  async function repl(expression, frameId) {
    const start = outputs.length;
    const body = await request('evaluate', { context: 'repl', frameId, expression },
      undefined, 'REPL ' + expression);
    await delay(250);
    const events = outputs.slice(start);
    const text = [body?.result, events.filter(e => e.category !== 'telemetry')
      .map(e => e.output).join('')].filter(Boolean).join('\n').trim();
    const ok = body && text && !/\berror:|\bfailed\b/i.test(text);
    report('REPL text ' + expression, ok ? 'TEXT' : 'FAIL', { frameId, result: body?.result, events, text });
    return ok ? text : '';
  }

  let threadId;
  async function stop(label) {
    const event = await take(label, m => ['stopped', 'terminated', 'exited'].includes(m.event));
    if (event.event !== 'stopped') throw new Error('replay ended ' + json(event));
    const named = event.body.threadId;
    const threads = (await request('threads', {}, b => b?.threads?.length, label + ' threads'))?.threads ?? [];
    threadId = named ?? threads[0]?.id;
    const stacks = new Map();
    for (const id of new Set([threadId, ...threads.map(t => t.id)])) {
      if (id == null) continue;
      const stack = await request('stackTrace', { threadId: id, levels: ordinary ? 0 : 20 }, b => b?.stackFrames?.length,
        label + ' stack tid=' + id);
      stacks.set(id, stack?.stackFrames ?? []);
    }
    const frames = stacks.get(threadId) ?? [];
    const top = frames[0];
    const file = top?.source?.path ?? top?.source?.name;
    const location = top ? (file ?? top.name) + ':' + top.line : 'no frame';
    const abort = /SIGABRT|\babort\b|signal 6/i.test(json([event.body, frames.map(f => f.name)]));
    const main = frames.find(f => /\bmain\b/.test(f.name) && /race\.c$/.test(f.source?.path ?? f.source?.name));
    const counter = await request('evaluate', { frameId: gdb && main ? main.id : top?.id, context: 'watch', expression: 'counter' },
      b => /^-?\d+$/.test(b?.result?.trim()), label + ' counter');
    const value = counter ? Number(counter.result) : null;
    const reason = [event.body.reason, event.body.description, event.body.text].filter(Boolean).join(' ');
    const pc = top?.instructionPointerReference;
    const detail = reason + ' tid=' + (named ?? '?') + ' @' + location +
      (pc ? ' pc=' + pc : '') + ' counter=' + (value ?? '?');
    report(label, 'OBSERVED', detail);
    return { named, threads, stacks, frames, main, abort, detail, value, location, pc, reason,
      inSource: named != null && /(?:^|[\\/])race\.c$/.test(file ?? '') && top.line > 0 };
  }
  function breakpoint(line) {
    return request('setBreakpoints', {
      source: { path: source, name: 'race.c' }, breakpoints: [{ line }]
    }, b => b?.breakpoints?.[0]?.verified);
  }
  async function dataBreakpoint(frameId, variablesReference = 0) {
    const info = await request('dataBreakpointInfo', { name: 'counter', frameId, variablesReference }, b => b?.dataId);
    if (!info) {
      report('setDataBreakpoints', 'FAIL', 'no dataId for counter');
      return null;
    }
    return request('setDataBreakpoints', {
      breakpoints: [{ dataId: info.dataId, accessType: 'write' }]
    }, b => b?.breakpoints?.[0]?.verified);
  }
  let current;
  if (gdb) {
    // An already connected inferior need not produce a new entry event.
    const initial = await request('threads');
    threadId = initial?.threads?.[0]?.id ?? 1;
    if (hasStop()) current = await stop('GDB initial stop');
  } else {
    current = await stop('entry');
    if (ordinary) {
      const entryBreak = await breakpoint(24);
      setup = 'line24 verified=' + Boolean(entryBreak);
      measure(5, false, setup + ' entry ' + current.detail);
    }
  }
  if (!current?.abort) {
    dropStops();
    if (!await request('continue', { threadId })) return;
    current = await stop(ordinary ? 'after joins' : 'failure stop');
  }
  const origin = current;
  const attempts = [];
  let proved = false;
  let ready = false;
  let bp;
  if (ordinary || gdb) {
    const row = ordinary ? 5 : 6;
    const atMain = ordinary ? origin.inSource && origin.main === origin.frames[0] && origin.main.line === 24 &&
      !origin.abort : origin.abort && origin.main?.line === 26;
    bp = (setup ?? '') + ' start ' + origin.detail + ' depth=' + origin.frames.length +
      ' main=' + (origin.main?.line ?? '?');
    measure(row, false, bp);
    if (ordinary && !atMain) return;
    const set = await breakpoint(13);
    bp += ' line13=' + Boolean(set);
    if (gdb) {
      const watch = await dataBreakpoint(origin.main?.id ?? origin.frames[0]?.id);
      bp += ' write=' + Boolean(watch);
      ready = Boolean(watch && configured);
    } else {
      ready = true;
    }
    ready &&= Boolean(atMain && origin.threads.length && origin.value != null && set);
    summarize();
    for (let i = 1; i <= (ordinary ? 1 : 3); i++) {
      if (await reverse('reverseContinue', 'reverseContinue#' + i)) break;
    }
    await reverse('stepBack', 'stepBack');
    await request('disconnect', { terminateDebuggee: false });
    return;
  }
  report('abort', current.abort ? 'PASS' : 'FAIL', current.detail);
  const { frames, stacks, threads, named } = current;
  const frameId = frames[0]?.id;
  const mainIds = [...stacks].filter(([, fs]) => fs.some(f => /\bmain\b/.test(f.name))).map(([id]) => id);
  const other = named == null ? 'unknown' : mainIds.some(id => id !== named) ? 'yes'
    : mainIds.includes(named) || (threads.length === 1 && threads[0].id === named) ? 'no' : 'unknown';
  const unwind = 'stop tid=' + (named ?? '?') + ' frames by tid=' +
    [...stacks].map(([id, fs]) => id + '=' + fs.length).join(',') +
    ' main tids=' + (mainIds.join(',') || 'unseen') + ' main on different tid=' + other;
  report('unwind', 'OBSERVED', unwind);
  measure(2, false, unwind);
  const listing = await repl('thread list', frameId);
  const indexes = new Map([...listing.matchAll(/thread #(\d+):\s*tid = (0x[\da-f]+|\d+)/gi)]
    .map(([, index, tid]) => [Number(tid), index]));
  let diagnostics = 0;
  for (const [id, fs] of stacks) {
    const selectedFrame = fs[0]?.id;
    // LLDB thread select takes an index, which may differ from the DAP id.
    const selection = id === threadId || (indexes.has(id) && await repl('thread select ' + indexes.get(id)));
    console.log('DAP diagnostics tid=' + id, 'index=' + (indexes.get(id) ?? '?'), 'frame=' + selectedFrame);
    const images = await repl('image list', selectedFrame);
    const bt = await repl('thread backtrace all', selectedFrame);
    const registers = await repl('register read pc sp fp lr', selectedFrame);
    if (selection && fs.length && /\[\s*\d+\]/.test(images) && /frame #0/.test(bt) &&
        ['pc', 'sp', 'fp', 'lr'].every(r => new RegExp('\\b' + r + '\\s*=').test(registers))) diagnostics++;
  }
  if (indexes.has(threadId) && stacks.size > 1) await repl('thread select ' + indexes.get(threadId));
  measure(2, current.abort && other !== 'unknown' && threads.length && diagnostics === stacks.size,
    unwind + ' diagnostics=' + diagnostics + '/' + stacks.size);

  const scopes = (await request('scopes', { frameId }))?.scopes ?? [];
  const locals = scopes.find(s => /local/i.test(s.name));
  if (locals) await request('variables', { variablesReference: locals.variablesReference }, b => b?.variables?.length, 'locals');
  else report('locals', 'FAIL', scopes);
  const scope = scopes.find(s => /static/i.test(s.name)) ?? scopes.find(s => /global/i.test(s.name));
  const watch = await dataBreakpoint(frameId, scope?.variablesReference);
  if (!watch) await repl('watchpoint set variable counter', frameId);
  const watches = await repl('watchpoint list', frameId);
  report('write watchpoint', watch || /Watchpoint \d+:.*type = w/i.test(watches) ? 'PASS' : 'FAIL', watches);
  await repl('breakpoint set --file race.c --line 13', frameId);
  await repl('breakpoint list', frameId);
  const set = await breakpoint(13);
  const list = await repl('breakpoint list', frameId);
  const resolved = list.split('\n').some(line => /race\.c:13\b/.test(line) && /\bresolved\b/.test(line));
  const write = Boolean(watch || /Watchpoint \d+:.*type = w/i.test(watches));
  bp = 'DAP verified=' + Boolean(set) + ' LLDB resolved=' + resolved + ' write=' + write;
  ready = current.abort && current.value != null && resolved && write;
  report('breakpoint ' + source + ':13', resolved ? 'PASS' : 'FAIL', bp);

  function summarize() {
    const detail = bp + ', ' + attempts.map(a => a.text).join(', ');
    if (ordinary || gdb) {
      const step = attempts.at(-1);
      measure(ordinary ? 5 : 6, ready && step?.step && step.moved && attempts.every(a => a.complete) &&
        attempts.some(a => !a.step && a.moved), detail);
    } else {
      measure(1, proved, detail);
      const tries = attempts.slice(0, 3);
      measure(4, ready && gdbMoved && tries.length === 3 && tries.every(a => a.complete) && tries.some(a => a.moved),
        gdbComparison + ' / CodeLLDB ' + bp + ' abort ' + origin.detail + ', ' + tries.map(a => a.text).join(', '));
    }
  }
  summarize();
  async function reverse(command, label) {
    dropStops();
    if (!await request(command, { threadId })) {
      attempts.push({ text: label + ' rejected' });
      summarize();
      return false;
    }
    attempts.push({ text: label + ' no stop' });
    summarize();
    const previous = current;
    current = await stop(label);
    const changed = current.named !== previous.named || current.location !== previous.location ||
      (current.pc && previous.pc && current.pc !== previous.pc);
    const lower = current.value != null && previous.value != null && current.value < previous.value;
    const moved = Boolean((ordinary || origin.abort) && ((current.inSource && changed) || lower));
    report(label + ' reverse evidence', moved ? 'PASS' : 'FAIL', current.detail);
    attempts[attempts.length - 1] = {
      text: label + (moved ? ' proved ' : ' unproved ') + current.detail,
      moved, step: command === 'stepBack',
      complete: current.reason && current.threads.length && current.frames.length && current.value != null
    };
    proved ||= moved;
    summarize();
    return moved;
  }
  try {
    for (let i = 1; i <= 3; i++) {
      await reverse('reverseContinue', 'reverseContinue#' + i);
    }
    await reverse('stepBack', 'stepBack');
  } finally {
    // Raw packets bypass LLDB's execution state. Do this last and never score cached frames.
    try {
      await repl('process plugin packet send bc');
    } finally {
      await repl('thread backtrace all');
    }
  }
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
  const listed = await call('list_threads', {}, 'abort threads', b => b.threads?.length);
  const depths = [];
  for (const { id } of listed?.threads ?? []) {
    const trace = await call('get_stack_trace', { threadId: id, includeInternals: true },
      'abort stack tid=' + id, b => b.stackFrames?.length && (b.threadId == null || b.threadId === id));
    depths.push([id, trace?.stackFrames ?? []]);
  }
  measure(3, abort && depths.length && depths.every(([, fs]) => fs.length),
    'abort=' + abort + ' threads=' + (listed?.threads.length ?? '?') + ' ' +
    depths.map(([id, fs]) => 'tid=' + id + ' frames=' + fs.length + ' top=' + (fs[0]?.name ?? '?')).join(', '));
  await call('get_local_variables', {}, 'locals');
  const main = stack?.stackFrames.find(f => f.file?.endsWith('race.c') || f.name === 'main');
  await call('evaluate_expression', { expression: 'counter', frameId: main?.id, timeout: 25000 }, 'counter');
  const visible = json([created, launched, paused, stack]).match(/supports(?:StepBack|DataBreakpoints)":(?:true|false)/g);
  report('capabilities', visible ? 'PASS' : 'unreported', visible ?? 'no DAP flags in successful session answers');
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

async function run(mode, port, args) {
  side = mode;
  const children = [];
  let socket;
  let failed;
  let timer;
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
    if (mode === 'GDB DAP') {
      console.log(mode, 'rr', json(args));
      const child = start('rr', args, ['pipe', 'pipe', 'inherit']);
      timer = setTimeout(() => {
        report('deadline', 'FAIL', '180s');
        killGroup(child);
      }, 180000);
      await direct(child.stdout, child.stdin, undefined, mode);
      return;
    }
    start('rr', ['replay', '-h', host, '-s', String(port), '-k', trace]);
    await listening(port);
    report('rr replay', 'PASS', port);
    const remote = { processCreateCommands: ['gdb-remote ' + host + ':' + port], reverseDebugging: true };
    if (mode !== 'MCP') {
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
      await direct(socket, socket, remote, mode);
    } else {
      await server(start(process.execPath, ['dist/index.js', 'stdio'], ['pipe', 'pipe', 'inherit']), remote);
    }
  } catch (error) {
    report('probe', 'FAIL', error.message);
    if (mode === 'GDB DAP') {
      rows[6].detail += ' ' + error.message;
      return;
    }
    process.exitCode = 1;
  } finally {
    clearTimeout(timer);
    socket?.destroy();
    for (const child of children.reverse()) {
      child.stdin?.destroy();
      child.stdout?.destroy();
      killGroup(child);
    }
  }
}

function killGroup(child) {
  if (!child.pid) return;
  try { process.kill(-child.pid, 'SIGKILL'); } catch (error) {
    if (error.code !== 'ESRCH') console.error(error);
  }
}

process.env.DEBUGINFOD_URLS = '';
reference();
reference(true);
await run('DAP', 50505);
await run('DAP main', 50509);
await run('MCP', 50507);
for (const args of [
  ['replay', trace, '--', '-i', 'dap'],
  ['replay', trace, '--', '--interpreter=dap'],
  ['replay', '--debugger-option=--interpreter=dap', trace],
  ['replay', '--interpreter=dap', trace]
]) {
  await run('GDB DAP', undefined, args);
  if (gdbInitialized) break;
}
console.log('question | result | measurements');
for (const row of rows) console.log([row.question, row.result, row.detail].join(' | '));

