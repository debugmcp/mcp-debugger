/**
 * Every place the JDI bridge lets a target thread run goes through one helper
 * per kind of resume, and each helper retires the ids of the threads it lets
 * run (issues #1547, #1295). A raw `resume()` or `dispose()` anywhere else
 * would hand an agent ids that outlive their stop, so the source is read and
 * any such call outside the helpers fails this test.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../packages/adapter-java/java/JdiDapServer.java'
);

/** The helpers allowed to call `resume()` / `dispose()` on JDI mirrors. */
const HELPERS = ['resumeAllThreads', 'resumeOneThread', 'resumeEventSet', 'disposeVm'];

/** Blank out comments and string/char literals, keeping offsets, so neither can hide or fake a call. */
function code(source: string): string {
  return source.replace(
    /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g,
    match => match.replace(/[^\n]/g, ' ')
  );
}

/** [start, end) of the body of the method declared with this name. */
function bodyOf(text: string, name: string): [number, number] {
  const declaration = new RegExp(`private\\s+[\\w<>\\[\\], ]+\\s+${name}\\s*\\(`).exec(text);
  if (!declaration) throw new Error(`helper ${name} is not declared in JdiDapServer.java`);
  const open = text.indexOf('{', declaration.index);
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++;
    if (text[i] === '}' && --depth === 0) return [open, i + 1];
  }
  throw new Error(`unbalanced body for ${name}`);
}

function lineAt(text: string, offset: number): number {
  return text.slice(0, offset).split('\n').length;
}

describe('JDI bridge resume sites (#1547)', () => {
  const text = code(fs.readFileSync(SOURCE, 'utf8'));

  it('calls resume() and dispose() only inside the helpers that retire ids', () => {
    // A missing helper counts as an empty body, so every raw call is listed.
    const bodies = HELPERS.flatMap(name => { try { return [bodyOf(text, name)]; } catch { return []; } });
    const raw: string[] = [];
    // A call, or a method reference (`vm::resume`), outside the helpers.
    for (const match of text.matchAll(/(?:\.|::)\s*(resume|dispose)\b/g)) {
      const at = match.index!;
      if (!bodies.some(([start, end]) => at >= start && at < end)) {
        raw.push(`line ${lineAt(text, at)}: ${match[0]}`);
      }
    }
    expect(raw, 'raw resume()/dispose() outside the id-retiring helpers').toEqual([]);
  });

  it('each helper retires ids before it lets anything run', () => {
    for (const name of HELPERS) {
      const [start, end] = bodyOf(text, name);
      const body = text.slice(start, end);
      const retire = body.search(/threadResumed\s*\(|allThreadsResumed\s*\(|retireAllIds\s*\(/);
      const run = body.search(/(?:\.|::)\s*(resume|dispose)\b/);
      expect(retire, `${name} retires ids`).toBeGreaterThanOrEqual(0);
      expect(run, `${name} resumes`).toBeGreaterThan(retire);
    }
  });

  it('only the all-threads path removes thread generations, so a thread\'s generation never goes back', () => {
    // generationOf(T) is max(allThreadsGeneration, threadGeneration[T]). An
    // entry may be dropped only where allThreadsGeneration has just taken a
    // new, higher value from the same sequence; dropping it anywhere else
    // rolls T back to an older generation that ids already in flight carry.
    const [allStart, allEnd] = bodyOf(text, 'allThreadsResumed');
    const allBody = text.slice(allStart, allEnd);
    const bump = allBody.search(/allThreadsGeneration\s*=\s*resumeSeq\.incrementAndGet\(\)\s*;/);
    const unexpected: string[] = [];
    for (const match of text.matchAll(/\bthreadGeneration\b\s*(\.\s*\w+)?/g)) {
      const at = match.index!;
      const tail = text.slice(at, at + 200);
      const ok =
        /^threadGeneration\s*=\s*new ConcurrentHashMap/.test(tail) ||
        /^threadGeneration\s*\.\s*get\s*\(/.test(tail) ||
        /^threadGeneration\s*\.\s*put\s*\([^;]*,\s*resumeSeq\.incrementAndGet\(\)\s*\)\s*;/.test(tail) ||
        (/^threadGeneration\s*\.\s*clear\s*\(\s*\)/.test(tail) && at > allStart + bump && at < allEnd && bump >= 0);
      if (!ok) unexpected.push(`line ${lineAt(text, at)}: ${tail.split('\n')[0].trim()}`);
    }
    expect(unexpected, 'threadGeneration used other than get / put(seq) / clear after the all-threads bump').toEqual([]);
    for (const match of text.matchAll(/\ballThreadsGeneration\s*=(?!=)\s*([^;]*);/g)) {
      expect.soft(match[1].trim(), `line ${lineAt(text, match.index!)}`).toMatch(/^(0|resumeSeq\.incrementAndGet\(\))$/);
    }
  });
});

/**
 * The record of a stop that survived a continue while its thread's call was
 * out (`callStop`, issue #1546) holds one thread, the last call's. Two
 * claimants would let one record overwrite the other, and the overwritten
 * thread stays suspended with nothing reported (the S2b review's B1). The
 * slot has one writer, which takes the call and writes its own thread; that
 * writer runs only for the call that is out; and no call starts while the
 * slot holds another thread (rule A).
 */
describe('JDI bridge callStop has one claimant (#1546, rule A)', () => {
  const text = code(fs.readFileSync(SOURCE, 'utf8'));
  const within = (at: number, name: string): boolean => {
    const [start, end] = bodyOf(text, name);
    return at >= start && at < end;
  };
  const callsOf = (name: string): number[] =>
    [...text.matchAll(new RegExp(`\\b${name}\\s*\\(`, 'g'))].map(match => match.index!)
      .filter(at => !/private\s+[\w<>\[\], ]+\s+$/.test(text.slice(Math.max(0, at - 80), at)));

  it('creates a callStop record only in claimCallStop, for the call\'s own thread', () => {
    const creations = [...text.matchAll(/\bnew\s+CallStop\s*\(/g)].map(match => match.index!);
    expect(creations.map(at => `line ${lineAt(text, at)}`)).toHaveLength(1);
    expect(within(creations[0], 'claimCallStop'), 'new CallStop outside claimCallStop').toBe(true);
    const [start, end] = bodyOf(text, 'claimCallStop');
    expect(text.slice(start, end)).toMatch(/callStop\s*=\s*new\s+CallStop\s*\(\s*call\.thread\s*,/);
  });

  it('assigns callStop only there, and to null only at the release site and when the session ends', () => {
    const unexpected: string[] = [];
    for (const match of text.matchAll(/\bcallStop\s*=(?!=)\s*([^;]*);/g)) {
      const at = match.index!;
      const value = match[1].trim();
      const ok = (within(at, 'claimCallStop') && /^new\s+CallStop\s*\(/.test(value))
        || (value === 'null' && (within(at, 'takeOwed') || within(at, 'forgetHolds')));
      if (!ok) unexpected.push(`line ${lineAt(text, at)}: ${match[0]}`);
    }
    expect(unexpected, 'callStop assigned outside its writer, its release site and forgetHolds').toEqual([]);
  });

  it('writes the slot only for the call that is out', () => {
    const claims = callsOf('claimCallStop');
    expect(claims.filter(at => !within(at, 'moveToCallStop') && !within(at, 'recordTimedOutCondition'))
      .map(at => `line ${lineAt(text, at)}`), 'claimCallStop called elsewhere').toEqual([]);
    // moveToCallStop is given the outstanding call: by name, or as takeOwed's `call`.
    const [takeStart, takeEnd] = bodyOf(text, 'takeOwed');
    expect(text.slice(takeStart, takeEnd)).toMatch(/Call\s+call\s*=\s*outstanding\s*;/);
    const moves = callsOf('moveToCallStop');
    expect(moves.length).toBeGreaterThan(0);
    for (const at of moves) {
      const argument = /^moveToCallStop\s*\(\s*(\w+)/.exec(text.slice(at))![1];
      const ok = argument === 'outstanding' || (argument === 'call' && at >= takeStart && at < takeEnd);
      expect(ok, `line ${lineAt(text, at)}: moveToCallStop(${argument}, …)`).toBe(true);
    }
    // recordTimedOutCondition runs only where its call is checked to be the one out, under the same lock.
    const records = callsOf('recordTimedOutCondition');
    expect(records).toHaveLength(1);
    const before = text.slice(Math.max(0, records[0] - 1200), records[0]);
    expect(before, 'recordTimedOutCondition outside the outstanding check').toMatch(
      /synchronized\s*\(\s*holdLock\s*\)\s*\{\s*(?:if\s*\(\s*callEnded\s*\(\s*conditionCall\s*\)\s*\)\s*throw\s+new\s+VMDisconnectedException\s*\(\s*\)\s*;\s*)?if\s*\(\s*outstanding\s*==\s*conditionCall\s*\)\s*\{[^{}]*$/);
  });

  it('starts no call while the slot holds another thread (rule A), in the section that marks the call out', () => {
    const [start, end] = bodyOf(text, 'startCall');
    const body = text.slice(start, end);
    const lock = body.search(/synchronized\s*\(\s*holdLock\s*\)/);
    const guard = body.search(/if\s*\(\s*callStop\s*!=\s*null\s*&&\s*!\s*callStop\.thread\.equals\s*\(\s*thread\s*\)\s*\)\s*\{\s*[^}]*throw\s+new\s+CallRefused/);
    const out = body.search(/outstanding\s*=\s*call\s*;/);
    expect(lock, 'startCall takes holdLock').toBeGreaterThanOrEqual(0);
    expect(guard, 'rule A guard in startCall').toBeGreaterThan(lock);
    expect(out, 'the guard comes before the call is marked out').toBeGreaterThan(guard);
    // Every `outstanding =` other than null is this one.
    const sets = [...text.matchAll(/\boutstanding\s*=(?!=)\s*([^;]*);/g)]
      .filter(match => match[1].trim() !== 'null').map(match => match.index!);
    expect(sets.filter(at => !within(at, 'startCall')).map(at => `line ${lineAt(text, at)}`)).toEqual([]);
  });
});

/**
 * An evaluate is answered exactly once (rule C): its request is recorded
 * where its call is marked out, so the session's end always finds it; and
 * the bound marks it answered only right before it answers.
 */
describe('JDI bridge evaluate answers (#1546, rule C)', () => {
  const text = code(fs.readFileSync(SOURCE, 'utf8'));

  it('records the evaluate request only in startCall', () => {
    const [start, end] = bodyOf(text, 'startCall');
    const writes = [...text.matchAll(/\.\s*evaluateSeq\s*=(?!=)/g)].map(match => match.index!);
    expect(writes.length).toBeGreaterThan(0);
    expect(writes.filter(at => at < start || at >= end).map(at => `line ${lineAt(text, at)}`)).toEqual([]);
  });

  it('sends the bound\'s answer right after marking it answered, with nothing that can throw between', () => {
    const [start, end] = bodyOf(text, 'evaluateBoundPassed');
    const body = text.slice(start, end);
    const between = /call\.answered\s*=\s*true\s*;([\s\S]*?)sendErrorResponse\s*\(/.exec(body);
    expect(between, 'evaluateBoundPassed marks and answers').not.toBeNull();
    expect(between![1].trim()).toMatch(/^(call\.boundPassed\s*=\s*true\s*;)?$/);
    expect(body.match(/call\.answered\s*=\s*true/g)).toHaveLength(1);
  });
});

/**
 * The session ends from the VM's side in one place (#1591): its holds end
 * first (an evaluate still out is answered at once, what was let run is
 * said), then exited and terminated. A path that sent terminated on its own
 * left an evaluate to be answered at its bound.
 */
describe('JDI bridge session end (#1591)', () => {
  const text = code(fs.readFileSync(SOURCE, 'utf8'));
  const within = (at: number, name: string): boolean => {
    const [start, end] = bodyOf(text, name);
    return at >= start && at < end;
  };

  it('sends terminated only from sessionEnded, after ending the holds', () => {
    // String literals are blanked in `text`: the terminated sends are found in the raw source.
    const raw = fs.readFileSync(SOURCE, 'utf8');
    const terminated = [...raw.matchAll(/sendEvent\s*\(\s*"terminated"/g)].map(match => match.index!);
    expect(terminated.map(at => `line ${lineAt(raw, at)}`)).toHaveLength(1);
    expect(within(terminated[0], 'sessionEnded'), 'terminated sent outside sessionEnded').toBe(true);
    const [start, end] = bodyOf(text, 'sessionEnded');
    const body = text.slice(start, end);
    const holds = body.search(/endHolds\s*\(/);
    expect(holds, 'sessionEnded ends the holds').toBeGreaterThanOrEqual(0);
    expect(terminated[0] - start, 'the holds end before terminated').toBeGreaterThan(holds);
  });

  it('every path of the event loop that ends the session goes through sessionEnded', () => {
    const [start, end] = bodyOf(text, 'startEventLoop');
    const body = text.slice(start, end);
    expect(body).not.toMatch(/endHolds\s*\(/);
    expect(body).not.toMatch(/maybeSendExitedEvent\s*\(/);
    // VMDeathEvent, VMDisconnectEvent, the disconnected catch and the catch-all.
    expect(body.match(/sessionEnded\s*\(/g)).toHaveLength(4);
  });

  it('every catch in the evaluator lets the VM\'s going away through, never as an expression error', () => {
    const declared = text.search(/class\s+ExprEvaluator\s*\{/);
    expect(declared).toBeGreaterThanOrEqual(0);
    const open = text.indexOf('{', declared);
    let close = open;
    for (let depth = 0, i = open; i < text.length; i++) {
      if (text[i] === '{') depth++;
      if (text[i] === '}' && --depth === 0) { close = i; break; }
    }
    const evaluator = text.slice(open, close);
    // A method call site, an overload filter, a type check: wherever the
    // evaluator catches Exception, the VM going away is rethrown first
    // (j3 review finding 3), so a call that failed with the VM says so.
    const invokes = evaluator.match(/\.\s*invokeMethod\s*\(\s*thread\b/g) ?? [];
    const catches = [...evaluator.matchAll(/catch\s*\(\s*Exception\s+\w+\s*\)/g)].map(match => match.index!);
    expect(invokes.length).toBeGreaterThan(0);
    const bare = catches.filter(at => !/catch\s*\(\s*VMDisconnectedException\s+\w+\s*\)\s*\{\s*throw\s+\w+\s*;\s*\}\s*$/
      .test(evaluator.slice(Math.max(0, at - 200), at)));
    expect(bare.map(at => `line ${lineAt(text, open + at)}`), 'a catch (Exception) with no VMDisconnectedException rethrow before it').toEqual([]);
  });
});

/**
 * Whether a call's session is over (the session or the VM ended, or the call
 * failed because the VM went away) is decided in one place, `callEnded`, and
 * every site that says anything about a call after the fact reads it (j3
 * review findings 1 and 2: two sites did not ask, and said a false line
 * before `terminated`). A method that refers to a call and sends something
 * must read the predicate, or be one of the sites that speak while the call
 * is out (named below with why); a new one fails here until it is decided.
 */
describe('JDI bridge: what is said about a call after the fact reads one predicate (#1591)', () => {
  const text = code(fs.readFileSync(SOURCE, 'utf8'));

  /** Every method: name, parameter list, body. */
  function methods(): Array<{ name: string; params: string; body: string; start: number; end: number }> {
    const out: Array<{ name: string; params: string; body: string; start: number; end: number }> = [];
    // Any access, package-private included (j4 review, Note 2): a line that
    // opens with modifiers and a return type, then a name and its parameters.
    const declaration = /^[ \t]*(?:(?:private|protected|public|static|final|synchronized|abstract)\s+)*[\w<>[\], .]+?\s+(\w+)\s*\(([^)]*)\)\s*(?:throws\s[^{;]*)?\{/gm;
    const keywords = new Set(['if', 'for', 'while', 'switch', 'catch', 'synchronized', 'return', 'new', 'else', 'try', 'do']);
    for (const match of text.matchAll(declaration)) {
      if (keywords.has(match[1])) continue;
      const open = text.indexOf('{', match.index! + match[0].length - 1);
      let depth = 0;
      for (let i = open; i < text.length; i++) {
        if (text[i] === '{') depth++;
        if (text[i] === '}' && --depth === 0) {
          out.push({ name: match[1], params: match[2], body: text.slice(open, i + 1), start: open, end: i + 1 });
          break;
        }
      }
    }
    return out;
  }

  /** Sites that speak about a call while it is out, at a request or an event: never after the fact. */
  const LIVE: Record<string, string> = {
    handleSuspensionState: 'the --debug probe',
    handleStackTrace: 'R3: a read on the thread while its call is out',
    refusedInsideCall: 'R3: a read on the thread while its call is out',
    handleContinue: 'answers a continue while the call is out (N1)',
    handleStep: 'answers a step while the call is out (D2)',
    sayCallKeepsStop: 'the continue\'s notice, while the call is out',
    handleEvaluate: 'D1 and the start of a call',
    letRunInsideCall: 'an event inside the call, while it is out',
    endHolds: 'the session\'s end itself: answers that the session ended'
  };
  const AFTER_THE_FACT = ['callReturned', 'answerEvaluate', 'evaluateBoundPassed', 'startEventLoop'];

  it('every method that refers to a call and says something reads callEnded, or speaks while the call is out', () => {
    const undecided: string[] = [];
    for (const method of methods()) {
      const refersToCall = /\bCall\s+\w+\s*(?:[,)=;]|$)/.test(method.params) || /\bCall\s+\w+\s*[,)=;]/.test(method.body)
        || /\boutstanding\b|\bconditionCall\b/.test(method.body);
      const says = /\bsend(?:Event|OutputEvent|ErrorResponse|Response|EvaluateResult|StoppedEvent)\s*\(/.test(method.body);
      if (!refersToCall || !says || method.name in LIVE) continue;
      if (!/\bcallEnded\s*\(/.test(method.body)) undecided.push(`${method.name} (line ${lineAt(text, method.start)})`);
    }
    expect(undecided, 'says something about a call without reading callEnded').toEqual([]);
    for (const name of AFTER_THE_FACT) {
      expect(methods().find(method => method.name === name)?.body ?? '', name).toMatch(/\bcallEnded\s*\(/);
    }
  });

  it('decides the predicate only in callEnded: no other site reads the epoch or vmGone', () => {
    const [start, end] = bodyOf(text, 'callEnded');
    const reads: string[] = [];
    for (const match of text.matchAll(/\b(?:sessionEpoch|vmGone)\b/g)) {
      const at = match.index!;
      if (at >= start && at < end) continue;
      const tail = text.slice(at, at + 40);
      const before = text.slice(Math.max(0, at - 40), at);
      const isWrite = /^(?:sessionEpoch\s*\+\+|vmGone\s*=(?!=))/.test(tail) // advanced, or set
        || /new\s+Call\s*\([^)]*$/.test(before)           // the call's epoch, taken when it is made
        || /(?:boolean|int)\s+$/.test(before)                // the declarations
        || /if\s*\(\s*$/.test(before) && /^vmGone\s*\)\s*call\.vmGone\s*=\s*true/.test(tail) // callReturned sets it, monotone
        || /,\s*$/.test(before) && /^vmGone\s*\)/.test(tail);
      if (!isWrite) reads.push(`line ${lineAt(text, at)}: ${text.slice(Math.max(0, at - 30), at + 20).replace(/\s+/g, ' ')}`);
    }
    expect(reads, 'the epoch or vmGone read outside callEnded').toEqual([]);
  });

  it('vmGone is monotone: nothing assigns it anything but true', () => {
    const writes = [...text.matchAll(/\.vmGone\s*=(?!=)\s*([^;]*);/g)];
    expect(writes.length).toBeGreaterThan(0);
    expect(writes.filter(match => match[1].trim() !== 'true').map(match => `line ${lineAt(text, match.index!)}: ${match[0]}`)).toEqual([]);
  });

  it('a catch that can see the VM going away, with a call in hand, sets vmGone, rethrows, or hands it on (j4 review, Minor 1)', () => {
    // A call is in hand where a Call parameter or local is in scope. A catch
    // there of a type the disconnect can arrive as must decide about it: set
    // vmGone (call.vmGone = true), rethrow, or hand the failure to
    // callReturned through vmDisconnected(...).
    const disconnectTypes = /\b(?:VMDisconnectedException|RuntimeException|Exception|Throwable|ExecutionException)\b/;
    const undecided: string[] = [];
    for (const method of methods()) {
      const scopes: Array<[number, number]> = [];
      if (/\bCall\s+\w+\s*(?:,|$)/.test(method.params)) scopes.push([0, method.body.length]);
      for (const local of method.body.matchAll(/\bCall\s+\w+\s*[;=]/g)) {
        // The local's block: from the declaration to the brace that closes its enclosing block.
        let depth = 0;
        let end = method.body.length;
        for (let i = local.index!; i < method.body.length; i++) {
          if (method.body[i] === '{') depth++;
          if (method.body[i] === '}' && --depth < 0) { end = i; break; }
        }
        scopes.push([local.index!, end]);
      }
      if (scopes.length === 0) continue;
      for (const clause of method.body.matchAll(/catch\s*\(([^)]*)\)\s*\{/g)) {
        const at = clause.index!;
        if (!scopes.some(([from, to]) => at >= from && at < to) || !disconnectTypes.test(clause[1])) continue;
        let depth = 0;
        let close = method.body.length;
        const open = at + clause[0].length - 1;
        for (let i = open; i < method.body.length; i++) {
          if (method.body[i] === '{') depth++;
          if (method.body[i] === '}' && --depth === 0) { close = i; break; }
        }
        const block = method.body.slice(open, close);
        const decided = /\.vmGone\s*=\s*true|\bthrow\b/.test(block)
          || (/\b(\w+)\s*=\s*\w+\s*;/.test(block) && /callReturned\s*\([^;]*vmDisconnected\s*\(/.test(method.body));
        if (!decided) undecided.push(`${method.name} (line ${lineAt(text, method.start + at)}): catch (${clause[1].trim()})`);
      }
    }
    expect(undecided, 'a catch with a call in hand that neither sets vmGone, rethrows, nor hands the failure on').toEqual([]);
  });

  it('a VMDisconnectedException met while the answer is formatted sets vmGone before the answer is decided', () => {
    const [start, end] = bodyOf(text, 'answerEvaluate');
    const body = text.slice(start, end);
    const caught = body.search(/vmDisconnected\s*\(\s*e\s*\)/);
    const set = body.search(/call\.vmGone\s*=\s*true/);
    const decided = body.lastIndexOf('callEnded(');
    expect(caught, 'answerEvaluate asks whether the failure is the VM going away').toBeGreaterThanOrEqual(0);
    expect(set, 'and sets vmGone').toBeGreaterThan(caught);
    expect(decided, 'before the answer reads the predicate').toBeGreaterThan(set);
  });
});

/**
 * Every DAP message leaves at once, in one write, on a socket with Nagle off
 * (#1582): a second write behind an unacknowledged one waited for the peer's
 * delayed ACK, about 40 ms a message on Linux.
 */
describe('JDI bridge DAP socket (#1582)', () => {
  const text = code(fs.readFileSync(SOURCE, 'utf8'));

  it('turns Nagle off on the client socket it accepts', () => {
    const [start, end] = bodyOf(text, 'run');
    const body = text.slice(start, end);
    const accepted = /(\w+)\s*=\s*serverSocket\.accept\s*\(\s*\)/.exec(body);
    expect(accepted, 'the client socket is accepted in run').not.toBeNull();
    // On the socket that accept() answered, not on any socket.
    const noDelay = body.search(new RegExp(`\\b${accepted![1]}\\.setTcpNoDelay\\s*\\(\\s*true\\s*\\)`));
    expect(noDelay, `${accepted![1]}.setTcpNoDelay(true) after accept`).toBeGreaterThan(accepted!.index);
  });

  it('writes each DAP message once: header and body together', () => {
    const [start, end] = bodyOf(text, 'sendDapMessage');
    const writes = text.slice(start, end).match(/clientOut\.write\s*\(/g) ?? [];
    expect(writes).toHaveLength(1);
    const elsewhere = [...text.matchAll(/clientOut\.write\s*\(/g)].filter(match => match.index! < start || match.index! >= end);
    expect(elsewhere.map(match => `line ${lineAt(text, match.index!)}`)).toEqual([]);
  });
});

/**
 * A hot reload re-plants a copy's breakpoints only after its redefine
 * succeeded, outside the redefine's try (the #1562 review): a re-plant that
 * fails cannot mark a redefined copy as not redefined. A VM that went away
 * ends the whole answer; any other re-plant failure is said on the copy.
 */
describe('JDI bridge hot reload re-plant (#1562)', () => {
  const source = fs.readFileSync(SOURCE, 'utf8');
  const text = code(source);

  it('re-plants after the redefine\'s try, rethrows a disconnect, and puts any other failure on the copy', () => {
    const [start, end] = bodyOf(text, 'handleRedefineClasses');
    const body = text.slice(start, end);
    const redefine = body.search(/vm\.redefineClasses\s*\(/);
    const replant = body.search(/replantBreakpointsAfterRedefine\s*\(/);
    expect(redefine, 'handleRedefineClasses calls vm.redefineClasses').toBeGreaterThanOrEqual(0);
    expect(replant, 'the re-plant comes after the redefine').toBeGreaterThan(redefine);
    // A disconnect must escape before the per-copy refusal handler.
    expect(body.slice(redefine, replant), 'a disconnect during redefine is rethrown').toMatch(
      /\}\s*catch\s*\(\s*VMDisconnectedException\s+(\w+)\s*\)\s*\{\s*throw\s+\1\s*;\s*\}\s*catch\s*\(\s*Exception\s+\w+\s*\)/
    );
    // The re-plant's own try: the next catches are a rethrown disconnect, then the copy's error.
    const after = body.slice(replant);
    const disconnect = /\}\s*catch\s*\(\s*VMDisconnectedException\s+(\w+)\s*\)\s*\{\s*throw\s+\1\s*;/.exec(after);
    expect(disconnect, 'a disconnect during the re-plant is rethrown').not.toBeNull();
    const other = /\}\s*catch\s*\(\s*RuntimeException\s+(\w+)\s*\)\s*\{\s*copy\.put\s*\(/.exec(after);
    expect(other, 'any other re-plant failure is put on the copy').not.toBeNull();
    expect(other!.index).toBeGreaterThan(disconnect!.index);
    // Before the next copy starts: the catch belongs to this re-plant.
    expect(other!.index).toBeLessThan(after.search(/copies\.add\s*\(/));
    const argsStart = other!.index + other![0].length;
    const argsEnd = after.indexOf(';', argsStart);
    const args = source.slice(start + replant + argsStart, start + replant + argsEnd);
    expect(args).toMatch(/^\s*"replantError"\s*,/);
    // Check the masked expression so a string or comment cannot stand in for the exception.
    expect(after.slice(argsStart, argsEnd), 'replantError includes the caught exception')
      .toMatch(new RegExp('\\b' + other![1] + '\\b'));
  });
});

/**
 * A reported stop ends every pending step request (#1563 round 2): a step
 * left armed refuses the next step on its thread and ends a later continue
 * in a step stop nobody asked for. So every stopped event goes out through
 * the one helper that ends them.
 */
describe('JDI bridge stopped events (#1563 round 2)', () => {
  const source = fs.readFileSync(SOURCE, 'utf8');
  const text = code(source);

  it('sends every stopped event through reportStop, which ends the pending steps before it sends', () => {
    const [start, end] = bodyOf(text, 'reportStop');
    // Literals are blanked in `text`; the event name is read from the source at the same offsets.
    const sends = [...source.matchAll(/sendEvent\s*\(\s*"stopped"/g)].map(match => match.index!);
    expect(sends.length, 'a stopped event is sent somewhere').toBeGreaterThan(0);
    const outside = sends.filter(at => at < start || at >= end).map(at => `line ${lineAt(source, at)}`);
    expect(outside, 'stopped events sent outside reportStop').toEqual([]);
    const body = text.slice(start, end);
    expect(body.search(/endPendingSteps\s*\(\s*\)/), 'reportStop ends the pending steps').toBeGreaterThanOrEqual(0);
    expect(body.search(/endPendingSteps\s*\(\s*\)/)).toBeLessThan(body.search(/sendEvent\s*\(/));
    // No event name built at run time, which could spell "stopped" past this check.
    expect([...text.matchAll(/(?<!void\s+)sendEvent\s*\(\s*[a-zA-Z_]/g)].map(match => `line ${lineAt(text, match.index!)}`)).toEqual([]);
  });

  it('ends the steps by deleting every step request the VM holds', () => {
    const [start, end] = bodyOf(text, 'endPendingSteps');
    const body = text.slice(start, end);
    expect(body).toMatch(/stepRequests\s*\(\s*\)/);
    expect(body).toMatch(/deleteEventRequests\s*\(/);
  });
});
