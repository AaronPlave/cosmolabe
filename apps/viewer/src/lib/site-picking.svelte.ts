/**
 * Choosing and showing an Event Finder surface site (#471 review).
 *
 * - Pick on surface is a one-shot surface pointer tool: the next click on a
 *   surface is the site. It never touches the Point Probe's pin or mode, so a
 *   pinned (and refining) probe point is neither read as the pick nor frozen.
 *   It ends on that click, on Escape, when the probe is turned on, and when
 *   the search being edited or the scene changes.
 * - The site marker is the saved site's stored body-fixed anchor, drawn by
 *   the Point Probe overlay in its own style: never re-seated to rendered
 *   terrain, independent of the probe pin, shown only for the search being
 *   edited, and hideable.
 * - Frame and Inspect use the stored site itself, not a fresh pick.
 */
import type { SurfacePoint, SurfacePointAnchor, SurfacePointEndpoint } from '@cosmolabe/core';
import type { UniverseRenderer } from '@cosmolabe/three';
import { getRenderer, navigateToSurfacePoint, excludeFromProbe, endSitePickExclusive } from './viewer-state.svelte';
import { cancelMeasurementPick } from './spatial-measurements.svelte';
import { cancelRegionPick } from './observation-region-pick';
import { cancelAppearancePick } from './surface-appearance-pick.svelte';

export const sitePicking = $state({
  /** A pick for the site field is waiting for its click. */
  active: false,
  /** The user hid the site marker. */
  markerHidden: false,
  /** Why the site cannot be drawn in this scene (its frame doesn't place it on the drawn body), or null. */
  markerProblem: null as string | null,
});

let owner: UniverseRenderer | null = null;

excludeFromProbe(() => { cancelSitePick(); });

/** A stored anchor as the surface point the renderer and navigation take: no pointer footprint. */
export function anchorAsSurfacePoint(anchor: SurfacePointAnchor): SurfacePoint {
  return {
    ...anchor,
    resolution: { surfaceKm: 0, latDeg: 0, lonDeg: 0 },
    altitude: { km: anchor.hit.heightKm, from: anchor.hit.heightKm === null ? 'unavailable' : 'rendered-hit', datum: anchor.hit.datum },
  };
}

/**
 * Waits for one click on a surface and hands that point to `onPicked`. Other
 * surface pointer modes (a measurement endpoint, a region or appearance pick)
 * end first; the Point Probe's pin and mode are left exactly as they were.
 */
export function startSitePick(onPicked: (point: SurfacePoint) => void, renderer: UniverseRenderer | null = getRenderer()): void {
  cancelSitePick();
  if (!renderer) return;
  cancelMeasurementPick();
  cancelRegionPick();
  cancelAppearancePick();
  endSitePickExclusive();
  owner = renderer;
  sitePicking.active = true;
  renderer.setSurfacePointerTool({
    pick: (x, y) => {
      if (owner !== renderer) return;
      const hit = renderer.pickScene(x, y, 'probe');
      // A click off every surface leaves the pick waiting.
      if (hit?.kind !== 'surface') return;
      cancelSitePick();
      onPicked(hit.point);
    },
    preview: (x, y) => {
      if (owner !== renderer) return;
      const hit = renderer.pickScene(x, y, 'probe');
      renderer.setHoveredBody(null);
      renderer.setSpatialSurfacePreview(hit?.kind === 'surface' ? hit.point : null);
    },
  });
}

/**
 * Ends a waiting pick without choosing anything. Returns whether one was
 * waiting (Escape uses that to stop there).
 */
export function cancelSitePick(): boolean {
  const waiting = sitePicking.active;
  if (owner) owner.setSurfacePointerTool(null);
  owner = null;
  sitePicking.active = false;
  return waiting;
}

/** Show the saved site's marker, or clear it. Respects the user's hide choice. */
export function showSiteMarker(site: SurfacePointEndpoint | null): void {
  const renderer = getRenderer();
  renderer?.setSurfaceSiteMarker(site && !sitePicking.markerHidden ? site.point : null);
  sitePicking.markerProblem = site && !sitePicking.markerHidden ? renderer?.getSurfaceSiteMarker().problem ?? null : null;
}

/** Move the camera to a local view of the stored site. No probe pin, no measurement. */
export function frameSite(site: SurfacePointEndpoint): boolean {
  return navigateToSurfacePoint(anchorAsSurfacePoint(site.point), { animate: true, from: 'pin', verb: 'frame' });
}

/** Open the stored site in Point Probe: pins exactly that point, without re-seating it on terrain. */
export function inspectSite(site: SurfacePointEndpoint): void {
  const renderer = getRenderer();
  if (!renderer) return;
  renderer.setProbePin(anchorAsSurfacePoint(site.point), { refine: false });
}
