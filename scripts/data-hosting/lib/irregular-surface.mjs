import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const IRREGULAR_SURFACE_PRODUCT = 'surface-product.json';

export function validateIrregularSurface(entries, dir) {
  const paths = new Set(entries.map(entry => entry.path));
  const product = JSON.parse(readFileSync(join(dir, IRREGULAR_SURFACE_PRODUCT), 'utf8'));
  const tileset = JSON.parse(readFileSync(join(dir, 'tileset.json'), 'utf8'));
  if (product.version !== tileset.asset?.tilesetVersion || !product.frame
    || (!product.rasters?.length && (!product.mesh?.source || !product.mesh?.sha256 || !product.mesh?.sourceTriangleCount))) {
    throw new Error('Irregular surface tileset and source metadata disagree');
  }
  const meshes = new Set();
  function walk(tile) {
    const path = tile.content?.uri;
    if (!/^mesh\/[a-z0-9]+\.glb$/.test(path) || !paths.has(path) || meshes.has(path)) {
      throw new Error(`Missing, invalid or repeated mesh tile ${path}`);
    }
    meshes.add(path);
    for (const child of tile.children ?? []) walk(child);
  }
  walk(tileset.root);
  for (const { id, maxLevel } of product.rasters ?? []) {
    if (!/^[a-z]+$/.test(id) || !Number.isInteger(maxLevel) || maxLevel < 0 || maxLevel > 8) {
      throw new Error(`Invalid geographic pyramid declaration ${id}`);
    }
    for (let z = 0; z <= maxLevel; z++) {
      for (let x = 0; x < 2 ** (z + 1); x++) {
        for (let y = 0; y < 2 ** z; y++) {
          const path = `${id}/${z}/${x}/${y}.webp`;
          if (!paths.has(path)) throw new Error(`Missing raster tile ${path}`);
        }
      }
    }
  }
  return { product, meshes: [...meshes] };
}

export function irregularSurfaceManifest({ dataset, build, entries, inventorySha256, srcDir, gitCommit }) {
  const { product, meshes } = validateIrregularSurface(entries, srcDir);
  const samples = [
    IRREGULAR_SURFACE_PRODUCT, 'tileset.json', meshes[0], meshes.at(-1),
    ...(product.rasters ?? []).flatMap(({ id, maxLevel }) => [`${id}/0/0/0.webp`, `${id}/${maxLevel}/1/1.webp`]),
  ];
  const byPath = new Map(entries.map(entry => [entry.path, entry]));
  return {
    kind: dataset.kind, name: dataset.name, build, revision: product.version, gitCommit,
    inventory: { sha256: inventorySha256, path: 'inventory.jsonl.gz' },
    sampleFiles: samples.map(path => {
      const { sha256, size } = byPath.get(path);
      return { path, sha256, size };
    }),
  };
}
