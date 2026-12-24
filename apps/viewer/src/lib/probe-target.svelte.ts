/**
 * Point Probe → target readout state (#217). The geometry itself is
 * `surfacePointTargetGeometry` in core; this only remembers which target the
 * inspector shows and lists the ones it can offer.
 */
import type { BodyEntry } from './viewer-state.svelte';

export const probeTarget = $state({ name: 'Sun' });

const ORDER: Record<string, number> = { star: 0, planet: 1, 'dwarf planet': 2, moon: 3, satellite: 3, spacecraft: 4 };

/**
 * Bodies a site can look at: every physical object except the site's own
 * body and barycenters (a mass center, not something in the sky). Sun first,
 * then planets, moons, spacecraft, then the rest, each alphabetical.
 */
export function probeTargetChoices(bodies: readonly BodyEntry[], siteBody: string): BodyEntry[] {
  return bodies
    .filter(body => body.name !== siteBody && body.classification !== 'barycenter' && !/barycenter/i.test(body.name))
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

function rank(body: BodyEntry): number {
  if (/^sun$/i.test(body.name)) return -1;
  return ORDER[body.classification?.toLowerCase() ?? ''] ?? 5;
}

/** The selected target if the scene offers it, otherwise the Sun, otherwise the first choice. */
export function effectiveProbeTarget(choices: readonly BodyEntry[], selected: string): string | null {
  if (choices.some(body => body.name === selected)) return selected;
  return choices.find(body => /^sun$/i.test(body.name))?.name ?? choices[0]?.name ?? null;
}

/** Signed degrees with a fixed precision, e.g. `+12.345°`. */
export function formatSignedDegrees(deg: number, digits = 3): string {
  const fixed = deg.toFixed(digits);
  if (Number(fixed) === 0) return `${(0).toFixed(digits)}°`;
  return `${deg > 0 ? '+' : ''}${fixed}°`;
}

/** Azimuth in [0, 360) at a display precision: never shows `360.000°`. */
export function formatAzimuth(deg: number, digits = 3): string {
  let fixed = Number(deg.toFixed(digits));
  if (fixed >= 360) fixed = 0;
  return `${fixed.toFixed(digits)}°`;
}

/**
 * The scientific state a probe readout depends on besides the point, target
 * and ET: furnished kernels, host mission state, a streamed scene's resident
 * kernels and the catalog itself. A readout keyed on these updates when any of
 * them changes at a fixed, paused epoch.
 */
export function probeStateKey(state: { kernelRevision: number; missionStateRevision: number; kernelBufferRevision: number; bodies: readonly unknown[] }): string {
  return `${state.kernelRevision}:${state.missionStateRevision}:${state.kernelBufferRevision}:${state.bodies.length}`;
}

const lonLabel = (deg: number) => `${Math.abs(Math.round(deg * 1000) / 1000)}°${deg < 0 ? 'W' : 'E'}`;

/** Longitude (deg, ±180) a horizontal body-fixed direction points along at a pole. */
function meridianOf(v: readonly number[]): number {
  return Math.atan2(v[1], v[0]) * 180 / Math.PI;
}

/** What the azimuth convention means at, or near, a pole; null elsewhere. */
export function poleNote(g: { polarConvention: boolean; nearPole: boolean; enu: { east: readonly number[]; north: readonly number[] } }): string | null {
  if (g.polarConvention) {
    return `Exact pole: every horizontal direction leaves the pole along a meridian. By this point's longitude convention, azimuth 0° points along ${lonLabel(meridianOf(g.enu.north))} and 90° along ${lonLabel(meridianOf(g.enu.east))}.`;
  }
  if (g.nearPole) return 'Within 0.01° of the pole: local north turns quickly with position, so the azimuth is very sensitive to the point\'s exact location.';
  return null;
}
