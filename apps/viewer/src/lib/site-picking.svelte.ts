/**
 * Choosing and showing an Event Finder surface site (#471 review).
 *
 * - Pick on surface borrows the Point Probe's pick for one click, then puts
 *   the pointer mode and any pinned probe point back as they were.
 * - The site marker is the saved site's stored body-fixed anchor, drawn by
 *   the Point Probe overlay in its own style: never re-seated to rendered
 *   terrain, independent of the probe pin, shown only for the search being
 *   edited, and hideable.
 * - Frame and Inspect use the stored site itself, not a fresh pick.
 */
import type { SurfacePoint, SurfacePointAnchor, SurfacePointEndpoint } from '@cosmolabe/core';
import { vs, getRenderer, setProbeActive, navigateToSurfacePoint } from './viewer-state.svelte';

export const sitePicking = $state({
  /** A pick for the site field is waiting for its click. */
  active: false,
  /** The user hid the site marker. */
  markerHidden: false,
});

let finish: (() => void) | null = null;

/** A stored anchor as the surface point the renderer and navigation take: no pointer footprint. */
export function anchorAsSurfacePoint(anchor: SurfacePointAnchor): SurfacePoint {
  return {
    ...anchor,
    resolution: { surfaceKm: 0, latDeg: 0, lonDeg: 0 },
    altitude: { km: anchor.hit.heightKm, from: anchor.hit.heightKm === null ? 'unavailable' : 'rendered-hit', datum: anchor.hit.datum },
  };
}

/**
 * Waits for one surface click through the Point Probe and hands the point to
 * `onPicked`. The probe mode and pinned point in effect before are restored
 * afterwards, whether the pick lands or is cancelled.
 */
export function startSitePick(onPicked: (point: SurfacePoint) => void): void {
  cancelSitePick();
  const renderer = getRenderer();
  if (!renderer) return;
  const prior = { active: vs.probeActive, pin: vs.probePin };
  // Starting the probe ends other pointer modes (a pending measurement pick).
  setProbeActive(true);
  sitePicking.active = true;
  const off = renderer.events.on('probe:pin', (point) => {
    if (!point) return;
    const picked = point;
    finish?.();
    onPicked(picked);
  });
  finish = () => {
    finish = null;
    off();
    sitePicking.active = false;
    setProbeActive(prior.active);
    // The pick borrowed the probe's pin; give back what was pinned before.
    const r = getRenderer();
    if (r && r.probePin !== prior.pin) {
      if (prior.pin) r.setProbePin(prior.pin, { refine: false });
      else { r.setProbePin(null); vs.probePin = null; }
    }
  };
}

/** Ends a waiting pick, restoring the prior pointer mode. Also when the probe is turned off elsewhere. */
export function cancelSitePick(): void {
  finish?.();
}

/** Show the saved site's marker, or clear it. Respects the user's hide choice. */
export function showSiteMarker(site: SurfacePointEndpoint | null): void {
  getRenderer()?.setSurfaceSiteMarker(site && !sitePicking.markerHidden ? site.point : null);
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
