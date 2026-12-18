/**
 * Where surface-site analysis (#217 site event searches and the site
 * elevation profile) can run.
 *
 * Both evaluate the Point Probe geometry on the scene's Universe at arbitrary
 * epochs. A streamed catalog's Universe holds only the kernel slice resident
 * for playback, so a search or profile over the mission would depend on the
 * playhead and could not claim the manifest's coverage. Until site geometry
 * runs on the manifest-backed analysis source, both are unavailable there,
 * with this reason, everywhere they can be asked for (Event Finder, the
 * control API and profile rows). The live Point Probe readout at the current
 * time is unaffected.
 */
import type { SurfacePointEndpoint } from '@cosmolabe/core';
import { vs } from './viewer-state.svelte';

export const STREAMED_SITE_ANALYSIS_UNSUPPORTED =
  'Surface-site searches and site elevation profiles are not available for streamed mission catalogs yet: the scene holds only the kernel slice around the playhead, so results would depend on playback time. Point Probe’s live readout still works at the current time.';

/** Why site analysis cannot run in the current scene, or null when it can. */
export function siteAnalysisUnsupported(): string | null {
  return vs.kernelBuffer ? STREAMED_SITE_ANALYSIS_UNSUPPORTED : null;
}

/**
 * A stable identity for a site elevation profile: the target and the site's
 * full physical identity (body, frame, body-fixed position to the millimetre,
 * height and datum), so the same latitude/longitude on two bodies, frames or
 * heights never replace each other's profile.
 */
export function siteProfileId(site: SurfacePointEndpoint, target: string): string {
  const p = site.point;
  const key = [target, p.bodyName, p.frame ?? '', ...p.bodyFixedPositionKm.map(v => v.toFixed(6)), p.hit.heightKm ?? 'none', JSON.stringify(p.hit.datum)].join('|');
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) { h ^= key.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return `site-elevation-${target}-${p.bodyName}-${h.toString(16).padStart(8, '0')}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 100);
}

/** A short label naming the target and the site, so profiles for different sites are told apart. */
export function siteProfileLabel(site: SurfacePointEndpoint, target: string): string {
  const p = site.point;
  const lat = `${Math.abs(p.latDeg).toFixed(3)}°${p.latDeg < 0 ? 'S' : 'N'}`;
  const lon = `${Math.abs(p.lonDeg).toFixed(3)}°${p.lonDeg < 0 ? 'W' : 'E'}`;
  return `${target} elevation · ${p.bodyName} ${lat} ${lon}`;
}
