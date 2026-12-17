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
