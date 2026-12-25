/**
 * Pick on surface for an Event Finder site is a one-shot surface pointer tool
 * (#471 review): a Point Probe pin that re-emits as terrain refines is never
 * taken for the pick, the pin is never rewritten, and changing the search
 * being edited cancels a pick still waiting for its click.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SurfacePoint } from '@cosmolabe/core';
import type { UniverseRenderer } from '@cosmolabe/three';
import { cancelSitePick, sitePicking, startSitePick } from '../site-picking.svelte';
import { analysis, createConfiguredEventQuery } from '../analysis.svelte';
import { openConfiguredQuery, resetForScene, setKind } from '../event-finder.svelte';

type Tool = { pick(x: number, y: number): void; preview(x: number, y: number): void } | null;
const point = (lat: number): SurfacePoint => ({ bodyName: 'Moon', latDeg: lat, lonDeg: 0 } as unknown as SurfacePoint);

function fakeRenderer(hit: SurfacePoint | null) {
  const listeners: ((p: SurfacePoint | null) => void)[] = [];
  const r = {
    tool: null as Tool,
    probePin: point(-89.9) as SurfacePoint | null,
    setProbePin: vi.fn(),
    events: { on: (_: string, f: (p: SurfacePoint | null) => void) => { listeners.push(f); return () => {}; }, emit: (p: SurfacePoint | null) => listeners.forEach(f => f(p)) },
    setSurfacePointerTool(tool: Tool) { r.tool = tool; },
    pickScene: vi.fn(() => hit ? { kind: 'surface', point: hit } : null),
    setHoveredBody: vi.fn(),
    setSpatialSurfacePreview: vi.fn(),
  };
  return r;
}

afterEach(() => { cancelSitePick(); resetForScene(); analysis.items = []; });

describe('Pick on surface', () => {
  it('ignores a refining probe pin and takes only an actual click', () => {
    const r = fakeRenderer(point(10));
    const picked = vi.fn();
    startSitePick(picked, r as unknown as UniverseRenderer);
    expect(sitePicking.active).toBe(true);
    // Terrain tiles arrive and the existing pin refines: not a pick.
    r.events.emit(point(-89.91));
    expect(picked).not.toHaveBeenCalled();
    r.tool!.pick(5, 5);
    expect(picked).toHaveBeenCalledWith(point(10));
    expect(r.tool).toBeNull();
    expect(sitePicking.active).toBe(false);
    // The probe pin and its refinement policy were never touched.
    expect(r.setProbePin).not.toHaveBeenCalled();
  });

  it('a click off every surface keeps waiting', () => {
    const r = fakeRenderer(null);
    const picked = vi.fn();
    startSitePick(picked, r as unknown as UniverseRenderer);
    r.tool!.pick(1, 1);
    expect(picked).not.toHaveBeenCalled();
    expect(sitePicking.active).toBe(true);
  });

  it('switching searches or kinds cancels a pick still waiting', () => {
    const a = createConfiguredEventQuery({ kind: 'site-horizon', bodies: { target: 'Sun' }, window: { start: 0, end: 10 } }, 'A', 'explicit');
    const b = createConfiguredEventQuery({ kind: 'site-horizon', bodies: { target: 'Earth' }, window: { start: 0, end: 10 } }, 'B', 'explicit');
    openConfiguredQuery(a.id);
    for (const change of [() => openConfiguredQuery(b.id), () => setKind('site-range'), () => resetForScene()]) {
      const r = fakeRenderer(point(10));
      const picked = vi.fn();
      startSitePick(picked, r as unknown as UniverseRenderer);
      const stale = r.tool!;
      change();
      expect(sitePicking.active).toBe(false);
      expect(r.tool).toBeNull();
      // A late click delivered to the old tool sets nothing.
      stale.pick(5, 5);
      expect(picked).not.toHaveBeenCalled();
    }
  });
});
