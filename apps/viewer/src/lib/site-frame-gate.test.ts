import { describe, expect, it } from 'vitest';
import { SiteFrameGate, SITE_FRAME_VALID } from './site-frame-gate';

function deferred() {
  let resolve!: (v: string | undefined) => void;
  const promise = new Promise<string | undefined>((r) => { resolve = r; });
  return { promise, resolve };
}
const flush = () => new Promise((r) => setTimeout(r, 0));

/** What a profile row plots: samples only once the frame check has passed. */
function plotted(gate: SiteFrameGate, key: string, cached: number[]): number[] | null {
  return gate.statusFor(key).state === 'valid' ? cached : null;
}

describe('SiteFrameGate', () => {
  it('shows nothing from cached samples while a negative check is pending, then refuses', async () => {
    let changes = 0;
    const gate = new SiteFrameGate(() => changes++);
    const check = deferred();
    const cached = [1, 2, 3];
    gate.request('scene:1|site|0|100', () => check.promise);
    expect(gate.statusFor('scene:1|site|0|100')).toEqual({ state: 'pending' });
    expect(plotted(gate, 'scene:1|site|0|100', cached)).toBeNull();
    expect(changes).toBe(1);
    check.resolve('does not turn with Rock');
    await flush();
    expect(changes).toBe(2);
    expect(gate.statusFor('scene:1|site|0|100')).toEqual({ state: 'unavailable', reason: 'does not turn with Rock' });
    expect(plotted(gate, 'scene:1|site|0|100', cached)).toBeNull();
  });

  it('goes back to pending on a window change, cancels the old check and ignores its late answer', async () => {
    const gate = new SiteFrameGate();
    const first = deferred(), second = deferred();
    let firstSignal: AbortSignal | undefined;
    gate.request('w0', (signal) => { firstSignal = signal; return first.promise; });
    gate.request('w1', () => second.promise);
    expect(firstSignal?.aborted).toBe(true);
    first.resolve(undefined);
    await flush();
    // The old window's pass does not let the new window plot.
    expect(gate.statusFor('w1')).toEqual({ state: 'pending' });
    expect(gate.statusFor('w0')).toEqual({ state: 'pending' });
    second.resolve('unknown relation');
    await flush();
    expect(gate.statusFor('w1')).toMatchObject({ state: 'unavailable' });
  });

  it('a valid window turns pending again when the window changes, until its own check passes', async () => {
    const gate = new SiteFrameGate();
    gate.request('w0', () => Promise.resolve(undefined));
    await flush();
    expect(plotted(gate, 'w0', [1])).toEqual([1]);
    const next = deferred();
    gate.request('w1', () => next.promise);
    expect(plotted(gate, 'w1', [1])).toBeNull();
    next.resolve(undefined);
    await flush();
    expect(plotted(gate, 'w1', [1])).toEqual([1]);
  });

  it('settles the body frame or a fixed frame at once, without a check', () => {
    const gate = new SiteFrameGate();
    let ran = false;
    gate.request('w0', () => { ran = true; return Promise.resolve(undefined); }, SITE_FRAME_VALID);
    expect(ran).toBe(false);
    expect(gate.statusFor('w0')).toBe(SITE_FRAME_VALID);
  });

  it('refuses when the check itself fails', async () => {
    const gate = new SiteFrameGate();
    gate.request('w0', () => Promise.reject(new Error('worker gone')));
    await flush();
    expect(gate.statusFor('w0')).toMatchObject({ state: 'unavailable', reason: expect.stringMatching(/worker gone/) });
  });
});
