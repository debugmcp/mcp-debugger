/**
 * Totality of the CodeLLDB 1.12.3 guard (issue #1487 follow-up): every
 * decision function on the request path returns, for every string, within a
 * time bound, without throwing, and with either "send" or a well-formed
 * refusal. The evaluate decision, the logpoint-message and condition decisions
 * of #1358 (which share the port's parsers), and the three policies' wire
 * guards are all driven by the same seeded generator.
 *
 * Found by review: `a,[4294967296` and `a,[4294967296 + 1]` recursed without
 * bound in the evaluate refusal's suggestion; `a.` + 100,000 digits built a
 * RegExp from the digits. Found while proving totality: on main, a logpoint
 * message with nested `{{…}}` groups (4 KB), a `,z` chain (20 KB) or a `,[N]`
 * chain overflowed the stack, and an unclosed `a<b<c<…` chain was quadratic
 * (10,000 levels: 3.5 s) for logpoints and conditions alike.
 */
import { describe, expect, it } from 'vitest';
import {
  CobolAdapterPolicy,
  CppAdapterPolicy,
  RustAdapterPolicy,
  checkCodeLldbEvaluate,
  checkCodeLldbPreparedExpression,
  evaluateCodeLldbCondition,
  evaluateCodeLldbLogpoint,
  type CodeLldbExpressionMode,
  type CodeLldbExpressionType
} from '@debugmcp/shared';

/** mulberry32: a fixed seed gives the same strings on every run and host. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TOKENS = [
  '0', '7', '42', '4294967295', '4294967296', '04294967296', '00004294967295', '18446744073709551616',
  '.', ',', '[', ']', '(', ')', '{', '}', '<', '>', '::', '"', "'", '\\', 'r"', "r'", '$', '${',
  '/py ', '/nat ', '/se ', '/cmd ', '?', '`', ' ', '\t', '\n', '+', '-', '*', '&', '!', ':', '?:', '|', '^', '%',
  'e', 'x', 'z', 'a', 'result', 'not', 'and', 'or', 'true', 'False', '1.5', '1e', '0x1F', '0b2',
  'é', '中', '😀', '\uD800', '\uDC00', '\u0000'
];

function digits(next: () => number, length: number): string {
  let out = '';
  for (let i = 0; i < length; i += 1) out += String(Math.floor(next() * 10));
  return out;
}

/** Short strings of grammar tokens, then long runs of one or two tokens. */
function corpus(): string[] {
  const next = rng(1487);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)];
  const out: string[] = [];
  for (let i = 0; i < 4000; i += 1) {
    const count = 1 + Math.floor(next() * 40);
    let text = '';
    for (let j = 0; j < count; j += 1) {
      text += next() < 0.1 ? digits(next, 1 + Math.floor(next() * 30)) : pick(TOKENS);
    }
    out.push(text);
  }
  for (let i = 0; i < 160; i += 1) {
    const unit = pick(TOKENS) + (next() < 0.5 ? pick(TOKENS) : '');
    const times = 1000 + Math.floor(next() * 20000);
    const tail = pick(['', '.4294967296', ',[4294967296', ',[4294967296]', 'a.4294967296 + 1', digits(next, 50)]);
    out.push(`a${unit.repeat(times)}${tail}`);
  }
  // The shapes that failed, on this branch or on main.
  out.push(
    'a,[4294967296',
    'a,[4294967296 + 1]',
    `a.${'9'.repeat(100000)}`,
    `a${',[5000000000]'.repeat(20000)}`,
    `a${',z'.repeat(100000)}`,
    `${'{'.repeat(50000)}x${'}'.repeat(50000)}`,
    `${'a<'.repeat(40000)}b.4294967296`,
    `${'('.repeat(40000)}a<b${')'.repeat(40000)}.4294967296`
  );
  return out;
}

const MODES: readonly CodeLldbExpressionType[] = ['simple', 'native', 'python'];
const LOGPOINT_MODES: readonly CodeLldbExpressionMode[] = ['simple', 'native', 'python', 'unknown'];
const CONTEXTS = [undefined, 'variables', 'watch', 'hover', 'clipboard', 'repl', '_command'];

/** A refusal is only ever about a run of digits past u32::MAX; anything else must be sent. */
function hasOverflowingDigitRun(text: string): boolean {
  for (const run of text.match(/[0-9]+/g) ?? []) {
    const significant = run.replace(/^0+(?=.)/, '');
    if (significant.length > 10 || (significant.length === 10 && significant > '4294967295')) return true;
  }
  return false;
}

/**
 * Every reason quotes at most 120 units of user text per quotation (JSON
 * escaping can grow them to 6x), whatever the input's size: on main a 1 MB
 * field gave a 2-3 MB reason.
 */
const REASON_BOUND = 6000;

/** Per call. Linear work on the longest input (≈260 KB) takes well under 100 ms on the host; the bound leaves CI room. */
const CALL_BOUND_MS = 1500;

function timed<T>(label: string, fn: () => T): T {
  const start = performance.now();
  let result: T;
  try {
    result = fn();
  } catch (error) {
    throw new Error(`${label} threw ${error instanceof Error ? `${error.name}: ${error.message.slice(0, 120)}` : String(error)}`);
  }
  const elapsed = performance.now() - start;
  if (elapsed > CALL_BOUND_MS) {
    throw new Error(`${label} took ${elapsed.toFixed(0)} ms`);
  }
  return result;
}

describe('the CodeLLDB 1.12.3 guard is total (issue #1487 follow-up)', () => {
  const texts = corpus();
  const label = (text: string) => `${JSON.stringify(text.slice(0, 40))}… (length ${text.length})`;

  it('evaluate: returns send or a well-formed refusal for every string, in every mode and context', () => {
    let refused = 0;
    for (const text of texts) {
      for (const mode of MODES) {
        const failure = timed(`checkCodeLldbPreparedExpression(${label(text)}, ${mode})`, () =>
          checkCodeLldbPreparedExpression(text, mode)
        );
        if (failure !== undefined) {
          refused += 1;
          expect(failure.kind).toBe('u32_overflow');
          expect(['array_length', 'tuple_index']).toContain(failure.where);
          expect(failure.digits).toMatch(/^[0-9]+$/);
          expect(hasOverflowingDigitRun(failure.digits), label(text)).toBe(true);
          expect(failure.reason).toMatch(/^expression ".*": (?:array length|tuple index) '[0-9]+…?' exceeds u32::MAX \(4294967295\) and aborts CodeLLDB 1\.12\.3 when evaluated; use .* \(for example .+\)\.$/s);
          // At most 120 characters of the text are quoted back (JSON escaping can grow them up to 6x).
          expect(failure.reason.length).toBeLessThan(1200);
        }
        if (!hasOverflowingDigitRun(text)) {
          expect(failure, label(text)).toBeUndefined();
        }
      }
      for (const context of CONTEXTS) {
        timed(`checkCodeLldbEvaluate(${label(text)}, ${String(context)})`, () =>
          checkCodeLldbEvaluate({ expression: text, context }, 'simple', { consoleMode: 'evaluate' })
        );
      }
    }
    // The generator reaches the refusal paths, not only "send" (219 refusals with seed 1487).
    expect(refused).toBeGreaterThan(100);
  }, 600_000);

  it('logpoint messages and conditions (the #1358 path): never throw, bounded time, well-formed', () => {
    for (const text of texts) {
      for (const message of [text, `{${text}}`, `v={${text}} w={x}`]) {
        for (const mode of LOGPOINT_MODES) {
          for (const supportsNativeExpressions of [true, false]) {
            const decision = timed(`evaluateCodeLldbLogpoint(${label(message)}, ${mode})`, () =>
              evaluateCodeLldbLogpoint(message, { defaultType: mode, supportsNativeExpressions })
            );
            expect(['runs', 'deferred', 'refused']).toContain(decision.status);
            if (decision.status !== 'runs') {
              expect(decision.failure.reason).toMatch(/CodeLLDB 1\.12\.3/);
              expect(decision.failure.reason.length, label(message)).toBeLessThan(REASON_BOUND);
            }
          }
        }
      }
      for (const mode of LOGPOINT_MODES) {
        const decision = timed(`evaluateCodeLldbCondition(${label(text)}, ${mode})`, () => evaluateCodeLldbCondition(text, mode));
        expect(['runs', 'deferred', 'refused']).toContain(decision.status);
        if (decision.status !== 'runs') {
          expect(hasOverflowingDigitRun(text), label(text)).toBe(true);
          expect(decision.failure.reason.length, label(text)).toBeLessThan(REASON_BOUND);
        }
      }
    }
  }, 600_000);

  it('the policies\' wire guards: never throw, bounded time', () => {
    // Each guard runs twice: for an engine host whose nesting limit was measured (a refusal is a
    // stored reason) and for one with none (a deep text is sent with a bounded "Not checked" note).
    for (const engineHost of [{ platform: 'win32', arch: 'x64' }, undefined]) {
    const gate = { backendVersion: '1.12.3', runConfig: { _adapterSettings: { consoleMode: 'evaluate' } }, engineHost };
    const noted = (outcome: unknown): string | undefined => {
      if (outcome !== null && typeof outcome === 'object') {
        const note = (outcome as { unchecked: string }).unchecked;
        expect(engineHost, 'a measured host never leaves a text unchecked').toBeUndefined();
        expect(note).toMatch(/^Not checked: /);
        expect(note.length).toBeLessThan(REASON_BOUND);
        return undefined;
      }
      return outcome as string | undefined;
    };
    for (const text of texts) {
      for (const policy of [CppAdapterPolicy, RustAdapterPolicy, CobolAdapterPolicy]) {
        for (const context of ['variables', 'repl']) {
          const reason = noted(timed(`${policy.name} evaluate ${label(text)}`, () =>
            policy.logpoints.withholdExpressionFromWire!({ command: 'evaluate', args: { expression: text, context } }, gate)
          ));
          if (reason !== undefined) {
            expect(reason).toMatch(/^Refused \(not sent to CodeLLDB 1\.12\.3\): evaluate expression /);
          }
        }
        timed(`${policy.name} dataBreakpointInfo ${label(text)}`, () =>
          policy.logpoints.withholdExpressionFromWire!({ command: 'dataBreakpointInfo', args: { name: text } }, gate)
        );
        const withheld = noted(timed(`${policy.name} breakpoint ${label(text)}`, () =>
          policy.logpoints.withholdFromWire!({ logMessage: `v={${text}}`, condition: text }, gate)
        ));
        if (withheld !== undefined) {
          // A COBOL condition the shim cannot read is withheld with the shim's reason (#1534).
          expect(withheld).toMatch(policy === CobolAdapterPolicy
            ? /^Withheld \(not sent to (CodeLLDB 1\.12\.3|COBOL shim)\): /
            : /^Withheld \(not sent to CodeLLDB 1\.12\.3\): /);
          expect(withheld.length, label(text)).toBeLessThan(REASON_BOUND);
        }
      }
    }
    }
  }, 600_000);

  it('answers the reviewed inputs exactly', () => {
    expect(checkCodeLldbPreparedExpression('a,[4294967296', 'simple')?.reason).toContain('(for example a,[1])');
    expect(checkCodeLldbPreparedExpression('a,[4294967296 + 1]', 'simple')?.reason).toContain('(for example a,[1])');
    expect(checkCodeLldbPreparedExpression('a,x[4294967296', 'simple')?.reason).toContain('(for example a,x[1])');
    const long = checkCodeLldbPreparedExpression(`a.${'9'.repeat(100000)}`, 'simple')!;
    expect(long.where).toBe('tuple_index');
    expect(long.reason).toContain('(for example a.0)');
    expect(long.reason.length).toBeLessThan(400);
    // The format spec is the text after the LAST comma, whatever encloses it.
    expect(checkCodeLldbPreparedExpression('f(a,[5000000000])', 'simple')?.where).toBe('array_length');
    expect(checkCodeLldbPreparedExpression('a[1],[5000000000]', 'simple')?.where).toBe('array_length');
    expect(checkCodeLldbPreparedExpression('"s,[5000000000]"', 'simple')?.where).toBe('array_length');
    expect(checkCodeLldbPreparedExpression('g(x, [5000000000])', 'simple')).toBeUndefined();
    expect(checkCodeLldbPreparedExpression('a,[ 5000000000]', 'simple')).toBeUndefined();
    expect(checkCodeLldbPreparedExpression('a,[00004294967295]', 'simple')).toBeUndefined();
    expect(checkCodeLldbPreparedExpression('a,[04294967296]', 'simple')?.where).toBe('array_length');
  });
});
