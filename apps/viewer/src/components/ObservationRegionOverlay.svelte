<script lang="ts">
  /**
   * The archive search region on its target (#408), drawn the way the geographic
   * editor draws drafts: along parallels and meridians on the drawn surface, and
   * hidden past the horizon. It follows the body as the camera and clock move.
   */
  import { normalizeGeographicPosition, geographicDatum, type GeographicCoordinates, type GeoPosition } from '@cosmolabe/core';
  import { vs, getRenderer } from '../lib/viewer-state.svelte';
  import { drawnSurface } from '../lib/drawn-surface';
  import { bodyReferenceShape } from '../lib/geographic-editing.svelte';
  import { observationRegion } from '../lib/observation-region-overlay.svelte';
  import { regionOutline } from '../lib/observation-search-region';

  /** Archive bounds are planetocentric east longitude; triaxial bodies use their mean sphere. */
  function coordinates(body: string): GeographicCoordinates | null {
    const shape = bodyReferenceShape(body);
    const radii = getRenderer()?.getBodyMesh(body)?.body.radii;
    const referenceShape = shape ?? (radii?.length === 3 ? { kind: 'sphere' as const, radiusKm: (radii[0]! + radii[1]! + radii[2]!) / 3 } : null);
    return referenceShape ? { latitude: 'planetocentric', longitudeDirection: 'east', longitudeDomain: '0..360', referenceShape } : null;
  }

  function project(body: string, c: GeographicCoordinates, positions: GeoPosition[]) {
    const r = getRenderer();
    if (!r || !positions.length) return [];
    const datum = geographicDatum(c);
    const normalized = positions.map(p => normalizeGeographicPosition(p, c));
    const heights = drawnSurface.heightsOf(r, body, normalized, datum);
    const projected = r.projectGeographicPositions(body, normalized.map((g, i) => heights[i] === null ? g : { ...g, heightKm: heights[i]! }),
      datum, { sampleTerrain: true }) ?? [];
    const canvas = r.renderer.domElement;
    return projected.map(p => ({ x: p.x, y: p.y, visible: p.facing && p.inFront && p.x > -50 && p.y > -50 &&
      p.x < canvas.clientWidth + 50 && p.y < canvas.clientHeight + 50 }));
  }

  function path(body: string, c: GeographicCoordinates, run: GeoPosition[]) {
    let d = '', pen = false;
    for (const p of project(body, c, run)) {
      if (!p.visible) { pen = false; continue; }
      d += `${pen ? 'L' : 'M'}${p.x.toFixed(1)},${p.y.toFixed(1)}`;
      pen = true;
    }
    return d;
  }

  const view = $derived.by(() => {
    void vs.frameTick;
    const o = observationRegion.overlay;
    const c = o && coordinates(o.body);
    if (!o || !c) return null;
    const lonLat = (p: { lon: number; lat: number }): GeoPosition => [p.lon, p.lat];
    return {
      region: o.region ? regionOutline(o.region).map(run => path(o.body, c, run)) : [],
      preview: o.preview ? regionOutline(o.preview).map(run => path(o.body, c, run)) : [],
      points: project(o.body, c, o.points.map(lonLat)),
      hover: o.hover ? project(o.body, c, [lonLat(o.hover)]) : [],
    };
  });
</script>

{#if view}
  <svg class="region-overlay" aria-hidden="true" data-observation-region>
    {#each view.region as d, i (i)}<path {d} class="region" />{/each}
    {#each view.preview as d, i (i)}<path {d} class="preview" />{/each}
    {#each view.points as p, i (i)}{#if p.visible}<circle cx={p.x} cy={p.y} r="4" class="placed" />{/if}{/each}
    {#each view.hover as p, i (i)}{#if p.visible}<circle cx={p.x} cy={p.y} r="3" class="pointer" />{/if}{/each}
  </svg>
{/if}

<style>
  .region-overlay { position: absolute; inset: 0; z-index: 6; width: 100%; height: 100%; overflow: visible; pointer-events: none; }
  .region { fill: none; stroke: var(--color-accent, #f0c040); stroke-width: 2; filter: drop-shadow(0 0 1px #000); }
  .preview { fill: none; stroke: #ffffff; stroke-width: 1.5; stroke-dasharray: 5 4; filter: drop-shadow(0 0 1px #000); }
  .placed { fill: #ffffff; stroke: #0b1220; stroke-width: 1.5; }
  .pointer { fill: #ffffff; opacity: 0.8; }
</style>
