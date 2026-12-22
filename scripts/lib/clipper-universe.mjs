/** Load the Europa Clipper catalog the way the viewer does and compare it with CSPICE (#410 tests). */
import { readFileSync } from 'node:fs';
import { createHeritageSpice } from '@cosmolabe/frames';
import { Universe } from '../../packages/core/src/Universe.ts';

const CATALOGS = new URL('../../apps/viewer/test-catalogs/', import.meta.url);

/** `spks` are [file name, bytes] in load order; the catalog's own text kernels come from the repository. */
export async function catalogUniverse(catalog, spks) {
  const spice = await createHeritageSpice();
  const furnish = (filename, bytes) => spice.furnish({
    type: 'buffer', filename, data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  });
  for (const name of ['naif0012.tls', 'pck00011.tpc', 'de440s.bsp']) await furnish(name, readFileSync(new URL(`kernels/${name}`, CATALOGS)));
  for (const k of catalog.spiceKernels.filter(k => typeof k === 'string')) await furnish(k.split('/').at(-1), readFileSync(new URL(k, CATALOGS)));
  for (const [name, bytes] of spks) await furnish(name, bytes);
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
