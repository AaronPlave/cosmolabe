/** Load the Europa Clipper catalog the way the viewer does and compare it with CSPICE (#410 tests). */
import { readFileSync } from 'node:fs';
import { createHeritageSpice } from '@cosmolabe/frames';
import { Universe } from '../../packages/core/src/Universe.ts';
import { eagerStack } from './clipper-streaming.mjs';

const CATALOGS = new URL('../../apps/viewer/test-catalogs/', import.meta.url);

/** `binaries` are [file name, bytes] in load order; the mission's text kernels and DE440s come from the repository. */
export async function catalogUniverse(catalog, binaries) {
  const spice = await createHeritageSpice();
  const furnish = (filename, bytes) => spice.furnish({
    type: 'buffer', filename, data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  });
  const { text } = JSON.parse(readFileSync(new URL('../europa-clipper-kernels.json', import.meta.url), 'utf8'));
  for (const k of eagerStack({ text, trajectories: [], attitude: null })) await furnish(k.name, readFileSync(new URL(k.url, CATALOGS)));
  for (const [name, bytes] of binaries) await furnish(name, bytes);
  const universe = new Universe(spice);
  universe.loadCatalog(catalog);
  return universe;
}

/** Largest difference (km) between the scene's spacecraft-to-body distance vector and a direct CSPICE query. */
export function worstPositionError(universe, spice, name, id, epochs) {
  return Math.max(...epochs.map(et => {
    const craft = universe.absolutePositionOf('Europa Clipper', et), body = universe.absolutePositionOf(name, et);
    const p = spice.spkpos(String(id), et, 'ECLIPJ2000', 'NONE', '-159').position;
    return Math.hypot(body[0] - craft[0] - p.x, body[1] - craft[1] - p.y, body[2] - craft[2] - p.z);
  }));
}

/** Largest distance (km) from the true path to the drawn trail between two times: point to nearest chord. */
export function trailError(cache, positionAt, start, end, step = 10) {
  let worst = 0, i = 1;
  for (let t = start; t <= end; t += step) {
    while (i < cache.count - 1 && cache.times[i] < t) i++;
    const p = positionAt(t);
    let best = Infinity;
    for (let k = Math.max(1, i - 1); k <= Math.min(cache.count - 1, i + 1); k++) {
      if (!cache.connects(k)) continue;
      const a = cache.positions.subarray(3 * k - 3, 3 * k), b = cache.positions.subarray(3 * k, 3 * k + 3);
      const d = [0, 1, 2].map(j => b[j] - a[j]), length2 = d[0] ** 2 + d[1] ** 2 + d[2] ** 2;
      const u = Math.min(1, Math.max(0, length2 ? [0, 1, 2].reduce((s, j) => s + (p[j] - a[j]) * d[j], 0) / length2 : 0));
      best = Math.min(best, Math.hypot(...[0, 1, 2].map(j => p[j] - a[j] - u * d[j])));
    }
    worst = Math.max(worst, best);
  }
  return worst;
}
