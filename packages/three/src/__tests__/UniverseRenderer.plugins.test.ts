import { describe, expect, it, vi } from 'vitest';
import { Universe } from '@cosmolabe/core';
import { UniverseRenderer } from '../UniverseRenderer.js';
import type { RendererPlugin } from '../plugins/RendererPlugin.js';

// Only the members `use` touches.
const harness = () => {
  const universe = new Universe();
  const r = Object.assign(Object.create(UniverseRenderer.prototype), { plugins: [], universe, _ctx: {} }) as UniverseRenderer;
  return { r, universe };
};

describe('UniverseRenderer.use', () => {
  it('removes and disposes a plugin whose setup throws, and rethrows', () => {
    const { r, universe } = harness();
    const dispose = vi.fn();
    const failing: RendererPlugin = { name: 'failing', onSceneSetup: () => { throw new Error('setup'); }, dispose };
    const ok: RendererPlugin = { name: 'ok' };
    r.use(ok);
    expect(() => r.use(failing)).toThrow('setup');
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(r.getPlugins()).toEqual([ok]);
    // The universe no longer calls it either.
    const onTimeChange = vi.fn();
    failing.onTimeChange = onTimeChange;
    universe.setTime(1);
    expect(onTimeChange).not.toHaveBeenCalled();
  });

  it('disposes each plugin once when the renderer and then the universe go', () => {
    const { r, universe } = harness();
    const dispose = vi.fn();
    r.use({ name: 'p', dispose });
    (r as unknown as { disposePlugins(): void }).disposePlugins();
    universe.dispose();
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(r.getPlugins()).toEqual([]);
  });
});
