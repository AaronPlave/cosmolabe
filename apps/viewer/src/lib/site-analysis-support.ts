/**
 * Where surface-site analysis (#217 site event searches and the site
 * elevation profile) can run.
 *
 * In an ordinary scene both evaluate the Point Probe geometry on the scene's
 * Universe. In a streamed mission catalog the Universe holds only the kernel
 * slice playback has resident, so both read the site's geometry from the
 * mission manifest's own working sets in the analysis worker instead
 * (`streamed-site-analysis.ts`, #471): results do not depend on the playhead.
 * That needs the site's body and the target to be SPICE bodies of the
 * catalog; anything else is refused with the reason, everywhere site analysis
 * can be asked for (Event Finder, the control API and profile rows). The
 * live Point Probe readout at the current time is unaffected either way.
 */
import type { SurfacePointEndpoint } from '@cosmolabe/core';
import { vs } from './viewer-state.svelte';
import { getStreamedAnalysis, getUniverse } from './loader';
import { streamedSpiceName } from './streamed-names';

export const STREAMED_SITE_NO_MANIFEST =
  'This streamed catalog has no kernel manifest for analysis, so surface-site searches and site elevation profiles cannot run without depending on playback time. Point Probe’s live readout still works at the current time.';

/**
 * Why site analysis cannot run in the current scene for these bodies (the
 * site's body and the target), or null when it can.
 */
export function siteAnalysisUnsupported(bodies: readonly (string | undefined)[] = []): string | null {
  if (!vs.kernelBuffer) return null;
  if (!getStreamedAnalysis()) return STREAMED_SITE_NO_MANIFEST;
  const universe = getUniverse();
  const missing = bodies.find(name => name && !streamedSpiceName(universe?.getBody(name)));
  return missing
    ? `${missing} has no SPICE trajectory in this streamed catalog, so site analysis cannot read it from the mission kernels.`
    : null;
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
