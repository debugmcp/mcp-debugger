import { describe, expect, it } from 'vitest';
import { parseCobolBreakpointCondition } from '../../../packages/shared/src/interfaces/cobol-breakpoint-condition.js';
import { parseCobolExpression } from '../../../packages/shared/src/utils/cobol-expression.js';
import { CobolAdapterPolicy, CODELLDB_LOGPOINT_PORT_VERSION } from '@debugmcp/shared';

describe('COBOL breakpoint operands', () => {
  it.each([
    ['spaces', 'X' + ' '.repeat(49_997) + '=1', 'cobol', false],
    ['spaces before an invalid operand', 'X=' + ' '.repeat(49_997) + '!', 'invalid', false],
    ['name without operator', 'X'.repeat(50_000), 'invalid', true],
    ['alternating quotes', 'X=' + `'"`.repeat(24_999), 'invalid', false],
    ['zeros', '0'.repeat(50_000), 'invalid', false],
    ['digits followed by a letter', '9'.repeat(50_000) + 'A', 'invalid', true],
    ['decimal zeros', 'X=' + '0'.repeat(50_000), 'cobol', false],
    ['digit-leading right operand', 'X=' + '9'.repeat(50_000) + 'A', 'cobol', false],
    ['spaces before AND', 'X=1.2' + ' '.repeat(50_000) + 'AND Y=0', 'cobol', false],
  ] as const)('bounds both parsers on long runs of %s', (_, input, kind, isReference) => {
    expect(input.length).toBeGreaterThanOrEqual(50_000);
    const start = performance.now();
    const condition = parseCobolBreakpointCondition(input);
    const middle = performance.now();
    const reference = parseCobolExpression(input);
    const end = performance.now();
    expect(middle - start).toBeLessThan(200);
    expect(end - middle).toBeLessThan(200);
    expect(condition.kind).toBe(kind);
    expect(!!reference).toBe(isReference);
  });

  it.each([
    '123-45', 'X OF', 'X(1:2)(1)', 'X(1)(2)', 'X((1))', 'X(:2)', 'X(1:+)',
    'X(1:2 3)', 'X(I + )', 'X(1 + 2:3)', 'NOT', 'OR', '/hex X', 'LENGTH OF X',
    '"ok"AND X = 2', "'ok' junk", '1AND X=2'
  ])('refuses %s as a comparison operand', operand => {
    expect(parseCobolBreakpointCondition(`A = ${operand}`).kind).toBe('invalid');
  });

  it('distinguishes digit-leading names from decimals across whitespace and connectors', () => {
    expect(parseCobolBreakpointCondition('X=123-ABC\u00a0aNd\tY=-012.30')).toMatchObject({
      kind: 'cobol', groups: [[{ right: { source: '123-ABC' } }, { right: { mantissa: -1230n, scale: 2 } }]]
    });
  });

  it('preserves the diagnostic for a dangling connective after a figurative constant', () => {
    expect(parseCobolBreakpointCondition('X=SPACE AND')).toEqual({
      kind: 'invalid',
      reason: 'Unsupported COBOL breakpoint condition "X=SPACE AND". Write a data name, an operator and a number, a quoted text or another data name;'
        + ' the operators are = (or ==), NOT =, <>, <, NOT <, >, NOT >, <= and >=; join comparisons with AND or OR, and put NOT before one to negate it.'
        + ' A level-88 condition name is not a condition here: compare its parent item. Or use /nat for C (e.g. /nat b_19[0] > 15).'
    });
  });

  it('requires literal spaces after a lowercase engine prefix', () => {
    for (const prefix of ['/nat', '/py']) {
      expect(parseCobolBreakpointCondition(prefix + '   x').kind).toBe('native');
      expect(parseCobolBreakpointCondition(prefix + ' \tx').kind).toBe('invalid');
      expect(parseCobolBreakpointCondition(prefix.toUpperCase() + ' x').kind).toBe('invalid');
    }
  });

  it('defers generated symbols until the expression mode is known and accepts explicit native syntax', () => {
    const validate = CobolAdapterPolicy.logpoints.validateCondition;
    const gate = { backendVersion: CODELLDB_LOGPOINT_PORT_VERSION, runConfig: {} };
    expect(validate('b_19[0] > 15')).toMatchObject({ status: 'unchecked', note: expect.stringContaining('/nat') });
    expect(validate('b_19[0] > 15', undefined, gate)).toMatchObject({ status: 'refused' });
    expect(validate('/nat b_19[0] > 15', undefined, gate)).toEqual({ status: 'runs' });
  });

  it.each([
    ['RX NOT = 5', true, '='],
    ['RX not < 5', true, '<'],
    ['RX NOT\t> 5', true, '>'],
    ['RX NOT= 5', true, '='],
    ['NOT RX NOT = 5', false, '='],
    ["WS-REC-TYPE NOT = 'R' AND RX > 1", true, '='],
  ])('reads COBOL\'s infix NOT in %s as a negated comparison (issue #1526)', (input, negate, operator) => {
    const parsed = parseCobolBreakpointCondition(input);
    expect(parsed.kind).toBe('cobol');
    const first = parsed.kind === 'cobol' ? parsed.groups[0][0] : undefined;
    expect(first).toMatchObject({ negate, operator, left: { source: input.split(/\s+/)[input.startsWith('NOT ') ? 1 : 0] } });
    expect(first?.right).toBeDefined();
  });

  it('keeps an infix NOT apart from names that start with NOT and from the operands', () => {
    expect(parseCobolBreakpointCondition('NOT-FOUND NOT = 1')).toMatchObject({
      kind: 'cobol', groups: [[{ negate: true, left: { source: 'NOT-FOUND' }, operator: '=' }]]
    });
    expect(parseCobolBreakpointCondition('X = Y NOT = Z').kind).toBe('invalid');
    expect(parseCobolBreakpointCondition('X NOT NOT = 1').kind).toBe('invalid');
    // Only the word NOT, whole, followed by an operator, ends the left operand (review of #1526).
    for (const valid of ['A OF NOT-FOUND = 1', 'A OF NOW = 1', 'A OF TOT = 1', 'T(1, NOT-I) = 1', 'A OF NOTE = 1']) {
      expect(parseCobolBreakpointCondition(valid), valid).toMatchObject({ kind: 'cobol', groups: [[{ negate: false, operator: '=' }]] });
    }
    expect(parseCobolBreakpointCondition('X NOW = 1').kind).toBe('invalid');
    expect(parseCobolBreakpointCondition('X TOT = 1').kind).toBe('invalid');
    expect(parseCobolBreakpointCondition('X NOT').kind).toBe('invalid');
  });

  it.each(['RX NOT <> 5', 'RX NOT <= 5', 'RX NOT >= 5', 'RX NOT == 5'])('refuses %s: COBOL has no NOT form of that operator', input => {
    expect(parseCobolBreakpointCondition(input)).toMatchObject({ kind: 'invalid', reason: expect.stringContaining('. NOT before an operator goes only with =, < or >.') });
  });

  it('names the accepted forms when it refuses a condition', () => {
    const parsed = parseCobolBreakpointCondition('WS-MODE-A');
    expect(parsed.kind).toBe('invalid');
    const reason = parsed.kind === 'invalid' ? parsed.reason : '';
    expect(reason).toContain('"WS-MODE-A"');
    // The forms, read after the quoted condition so the quote cannot satisfy them.
    const forms = reason.slice(reason.indexOf('"WS-MODE-A"') + '"WS-MODE-A"'.length);
    for (const form of ['NOT =', '<>', '<=', '>=', 'AND', 'OR', 'level-88', '/nat']) {
      expect(forms).toContain(form);
    }
  });

  it('keeps embedded operators, doubled quotes and qualified names intact across whitespace', () => {
    expect(parseCobolBreakpointCondition('X = "A"" AND <"\tand\nY OF Z  >= -1.2   Or  NOT W=OTHER'))
      .toMatchObject({ kind: 'cobol', groups: [
        [{ right: 'A" AND <' }, { left: { source: 'Y OF Z' }, right: { mantissa: -12n, scale: 1 } }],
        [{ negate: true, right: { source: 'OTHER' } }]
      ] });
  });
});
