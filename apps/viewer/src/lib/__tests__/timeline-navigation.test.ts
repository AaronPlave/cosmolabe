import { describe, expect, it } from 'vitest';
import { runTimelineStep, supersedeTimelineStep, timelineStep } from '../timeline-navigation.svelte';

const words = { none: 'No later record.', failed: () => 'Failed.' };

/** A provider that answers when told to, applying its record only while live. */
function slowProvider() {
  let resolve!: (v: number | null) => void;
  const applied: number[] = [];
  const step = (signal: AbortSignal) => new Promise<boolean>(r => {
    resolve = (v) => {
      if (v == null || signal.aborted) return r(false);
      applied.push(v);
      r(true);
    };
  });
  return { step, answer: (v: number | null) => resolve(v), applied };
}

describe('the shared timeline step', () => {
  it('ignores a late answer after a newer step', async () => {
    const a = slowProvider(), b = slowProvider();
    const first = runTimelineStep('t1', 0, a.step, words);
    const second = runTimelineStep('t2', 0, b.step, words);
    a.answer(10);
    b.answer(20);
    expect(await first).toBe(false);
    expect(await second).toBe(true);
    expect(a.applied).toEqual([]);
    expect(b.applied).toEqual([20]);
    expect(timelineStep.busy).toBe(false);
  });

  it('ignores a late answer after a choice, seek or catalog change supersedes it', async () => {
    const a = slowProvider();
    const pending = runTimelineStep('t1', 5, a.step, words);
    expect(timelineStep.busy).toBe(true);
    expect(timelineStep.startEt).toBe(5);
    supersedeTimelineStep();
    expect(timelineStep.busy).toBe(false);
    a.answer(30);
    expect(await pending).toBe(false);
    expect(a.applied).toEqual([]);
    expect(timelineStep.message).toBeNull();
  });

  it('says when there is nothing that way, or the provider failed', async () => {
    const a = slowProvider();
    const pending = runTimelineStep('t1', 0, a.step, words);
    a.answer(null);
    expect(await pending).toBe(false);
    expect(timelineStep.message).toBe('No later record.');
    expect(await runTimelineStep('t1', 0, () => Promise.reject(new Error('x')), words)).toBe(false);
    expect(timelineStep.message).toBe('Failed.');
  });
});
