/**
 * One physical surface per Saturnian moon across catalog families (#456).
 *
 * Enceladus, Rhea and Hyperion are drawn from the same shape model, base map
 * and streamed refinement whether a scene is the ordinary Solar System, the
 * built-in copy, the SOI replay or the full mission. Only the relative prefix
 * of the asset paths may differ. The Enceladus products are in the SSD frame,
 * so every catalog that draws it must load the SSD PCK after the generic PCK.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const REPO = join(__dirname, '../../../..');
const CATALOGS = {
  base: 'apps/viewer/test-catalogs/base/saturn-major-moons.json',
  builtin: 'packages/core/src/builtin-catalogs/saturn-major-moons.json',
  soi: 'apps/viewer/test-catalogs/cassini-soi.json',
  mission: 'apps/viewer/test-catalogs/cassini-mission.json',
};
type Item = { name?: string; geometry?: unknown; items?: Item[] };

function find(items: Item[], name: string): Item | undefined {
  for (const item of items) {
    if (item.name === name && item.geometry) return item;
    const nested = find(item.items ?? [], name);
    if (nested) return nested;
  }
  return undefined;
}

const read = (path: string) => JSON.parse(readFileSync(join(REPO, path), 'utf8'));
const normalized = (geometry: unknown) => JSON.parse(JSON.stringify(geometry).replaceAll('"../', '"'));

describe('shared Saturnian moon surfaces', () => {
  for (const name of ['Enceladus', 'Rhea', 'Hyperion']) {
    it(`draws ${name} from one definition in every catalog family`, () => {
      const [first, ...rest] = Object.values(CATALOGS).map((path) => normalized(find(read(path).items, name)?.geometry));
      expect(first).toMatchObject({ type: 'Dsk', deferLoad: true });
      for (const geometry of rest) expect(geometry).toEqual(first);
    });
  }

  it('loads the SSD Enceladus PCK after the generic PCK wherever the catalog furnishes its own', () => {
    for (const path of [CATALOGS.base, CATALOGS.builtin]) {
      const kernels: string[] = read(path).spiceKernels;
      const generic = kernels.findIndex((k) => /pck0001[01]\.tpc$/.test(k));
      const ssd = kernels.findIndex((k) => k.endsWith('enceladus_ssd_250728_v2.tpc'));
      expect(generic).toBeGreaterThanOrEqual(0);
      expect(ssd).toBeGreaterThan(generic);
    }
    // SOI requires base/naif.json (pck00011) before its own list.
    const soi = read(CATALOGS.soi);
    expect(soi.require).toContain('base/naif.json');
    expect(soi.spiceKernels).toContain('kernels/saturn-moon-shapes/enceladus_ssd_250728_v2.tpc');
  });
});

describe('built-in copies of the outer-system catalogs', () => {
  const rotations = (items: (Item & { rotationModel?: unknown })[], out: Record<string, unknown> = {}) => {
    for (const item of items) {
      if (item.name && item.geometry) out[item.name] = item.rotationModel;
      rotations(item.items ?? [], out);
    }
    return out;
  };

  // Places refuse Fly and Jump on a body with no rotation, so a copy without one loses them (#290).
  it.each([
    ['dwarf-planets', ['Ceres']], ['main-belt-named', ['Ceres']], ['neptune-system', ['Triton']], ['pluto-system', ['Charon']],
    ['uranus-system', ['Miranda', 'Ariel', 'Umbriel', 'Titania', 'Oberon']],
  ])('%s rotates its bodies as the viewer catalog does', (file, bodies) => {
    const builtin = rotations(read(`packages/core/src/builtin-catalogs/${file}.json`).items);
    expect(builtin).toEqual(rotations(read(`apps/viewer/test-catalogs/base/${file}.json`).items));
    for (const body of bodies) expect(builtin[body], body).toEqual({ type: 'Builtin' });
  });
});
