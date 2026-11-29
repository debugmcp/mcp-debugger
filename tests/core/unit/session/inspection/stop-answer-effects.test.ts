import { describe, expect, it } from 'vitest';
import { containsStopValue, publishStopEffect, withStopAnswerEffects } from '../../../../../src/session/inspection/stop-answer-effects.js';
import { jsonResult } from '../../../../../src/server/tool-result.js';

describe('stop answer publication boundary', () => {
  it('publishes only an observation contained in the serialized answer', async () => {
    const shown = {}, discarded = {}, published: string[] = [];
    await withStopAnswerEffects(async () => {
      publishStopEffect(() => published.push('shown'), payload => containsStopValue(payload, shown));
      publishStopEffect(() => published.push('discarded'), payload => containsStopValue(payload, discarded));
      expect(published).toEqual([]);
      jsonResult({ snapshot: shown });
    });
    expect(published).toEqual(['shown']);
  });

  it('publishes nothing when serialization fails', async () => {
    let published = false;
    await expect(withStopAnswerEffects(async () => {
      publishStopEffect(() => { published = true; }, () => true);
      return jsonResult({ invalid: 1n });
    })).rejects.toThrow();
    expect(published).toBe(false);
  });

  it('keeps two concurrent answers in separate publication scopes', async () => {
    const published: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const first = withStopAnswerEffects(async () => {
      publishStopEffect(() => published.push('first'), () => true);
      await gate;
      return jsonResult({ answer: 'first' });
    });
    await withStopAnswerEffects(async () => {
      publishStopEffect(() => published.push('second'), () => true);
      return jsonResult({ answer: 'second' });
    });
    expect(published).toEqual(['second']);
    release(); await first;
    expect(published).toEqual(['second', 'first']);
  });
});
