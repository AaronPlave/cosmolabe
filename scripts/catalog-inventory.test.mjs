import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { catalogInventory, validateIndex } from './catalog-inventory.mjs';

const root = fileURLToPath(new URL('../apps/viewer/test-catalogs/', import.meta.url));
const read = name => JSON.parse(readFileSync(`${root}/${name}`, 'utf8'));

describe('curated catalog discovery', () => {
  const publicIndex = read('index.json');
  const devIndex = read('dev-index.json');
  it('keeps thirteen distinct experiences and seven representative featured entries', () => {
    const groups = publicIndex.catalogs.reduce((counts, e) => ({ ...counts, [e.group]: (counts[e.group] ?? 0) + 1 }), {});
    expect(groups).toEqual({ Explore: 2, Missions: 10, Tours: 1 });
    expect(publicIndex.catalogs.filter(e => e.featured)).toHaveLength(7);
    expect(publicIndex.catalogs.find(e => e.id === 'base/solarsys').featured).toBe(true);
    const ids = publicIndex.catalogs.map(e => e.id);
    expect(ids).toEqual(['base/solarsys', 'iss', 'europa-clipper', 'cassini-soi', 'ingenuity-jezero', 'voyagers', 'lro-moon', 'moonfall-shackleton', 'msl-dingo-gap', 'osiris-rex', 'rosetta', 'psyche', 'earth-moon-tour']);
    expect(publicIndex.catalogs.find(e => e.id === 'earth-moon-tour').script).toBe('./earth-moon-tour.cosmo');
  });
  it('retains regression families and technical direct-load scenes in a separate index', () => {
    const paths = devIndex.catalogs.map(e => e.catalog);
    expect(paths.filter(p => p.startsWith('./atmosphere-'))).toHaveLength(8);
    expect(paths.filter(p => p.startsWith('./geographic-vectors'))).toHaveLength(8);
    expect(paths.filter(p => p.startsWith('./experiments/moon-'))).toHaveLength(7);
    for (const id of ['earth-moon', 'planetary-places', 'oem-ingest', 'sensor-demo', 'arrokoth-dsk', 'solar-system', 'inner-planets-keplerian', 'rotation-demo', 'io-volcanos', 'mars-cube-imagery-experiment']) {
      expect(paths).toContain(`./${id}.json`);
    }
    for (const id of ['mars-imagery-jezero', 'moon-imagery-apollo15']) {
      expect(paths).toContain(`./${id}.json`);
      expect(JSON.stringify(read(`${id}.json`))).not.toMatch(/"terrain"\s*:/);
    }
    // Neither the named-place datasets nor the OEM / SPK / DSK assets disappear.
    const report = catalogInventory();
    expect(report.catalogGraph).toContain('base/earth-system.json');
    for (const path of ['places/mars.json', 'places/moon.json', 'base/main-belt-300.json']) {
      expect(report.catalogGraph).toContain(path);
    }
    expect(report.dependencies.some(d => d.path.endsWith('.oem'))).toBe(true);
    expect(report.dependencies.some(d => /\.bds(\.gz)?$/.test(d.path))).toBe(true);
    expect(report.dependencies.some(d => /\.bsp(\.gz)?$/.test(d.path))).toBe(true);
  });
  it('rejects duplicate ids, missing files, escaping paths and missing groups', () => {
    const entry = publicIndex.catalogs[0];
    for (const catalogs of [[entry, entry], [{ ...entry, catalog: './absent.json' }], [{ ...entry, catalog: './../package.json' }], [{ ...entry, group: '' }], [{ ...entry, script: './absent.cosmo' }]]) {
      expect(() => validateIndex({ version: 1, catalogs }, root)).toThrow();
    }
  });
});

describe('USGS place names (#290)', () => {
  const sources = read('places/sources.json');
  const features = source => source.files.flatMap(f => read(`places/${f.file}`).features);
  const east = lonWest => ((180 - lonWest) % 360 + 360) % 360 - 180;

  it.each(sources.map(s => [s.body, s]))('%s files match their recorded source', (body, source) => {
    const catalog = read(`places/${source.catalog}`);
    expect(catalog.geographicLayers.map(l => l.source)).toEqual(source.files.map(f => f.file));
    for (const [i, { file, bytes, sha256 }] of source.files.entries()) {
      const data = readFileSync(`${root}/places/${file}`);
      expect([data.length, createHash('sha256').update(data).digest('hex')]).toEqual([bytes, sha256]);
      expect(catalog.geographicLayers[i]).toMatchObject({ id: `${body.toLowerCase()}:usgs:places:${String(i + 1).padStart(3, '0')}`, body,
        provenance: { sourceUrl: source.source, sourceSha256: source.sha256 } });
    }
    const all = features(source);
    expect([all.length, new Set(all.map(f => f.id)).size, source.files.reduce((n, f) => n + f.bytes, 0)]).toEqual([source.features, source.features, source.geojsonBytes]);
    for (const point of source.acceptance) {
      expect(all.find(f => f.id === point.id)).toMatchObject({ geometry: { type: 'Point', coordinates: point.coordinates }, properties: { name: point.name, placeRef: `${body.toLowerCase()}:usgs:places/${point.id}` } });
    }
  });

  // Radii as each archive's own .prj states them, not the catalogs' globe radii.
  const moons = { Europa: 1562.09, Ganymede: 2632.345, Callisto: 2409.3, Io: 1821.46, Titan: 2575, Enceladus: 252.1, Rhea: 764.3, Iapetus: 735.6, Tethys: 533, Mimas: 198.2 };
  it('declares each moon as an east-positive, planetocentric sphere, with no point skipped', () => {
    expect(sources.map(s => s.body)).toEqual(['Mars', 'Moon', ...Object.keys(moons)]);
    for (const source of sources.slice(2)) {
      expect(read(`places/${source.catalog}`).geographicCoordinates).toEqual({ latitude: 'planetocentric', longitudeDirection: 'east', longitudeDomain: '-180..180', referenceShape: { kind: 'sphere', radiusKm: moons[source.body] } });
      expect(Object.values(source.skipped)).toEqual([0, 0, 0, 0]);
      expect(source.acceptance.length).toBeGreaterThanOrEqual(2);
    }
  });

  // West longitudes that define the systems (IAU 2009 report, Archinal et al. 2011, Table 2 notes). The Gazetteer is close
  // but not equal; a flipped sign or a wrong domain is tens of degrees out. Io has no such crater, so its sub-Jovian
  // meridian is checked with Loki Patera (about 309 W); Titan has none, so with Kraken Mare (about 310 W).
  it.each([['Europa', 'Cilix', 182], ['Ganymede', 'Anat', 128], ['Callisto', 'Saga', 326], ['Io', 'Loki Patera', 309], ['Titan', 'Kraken Mare', 310], ['Enceladus', 'Salih', 5],
    ['Rhea', 'Tore', 340], ['Iapetus', 'Almeric', 276], ['Tethys', 'Arete', 299], ['Mimas', 'Palomides', 162]])('%s: %s is on the right side of the meridian', (body, name, west) => {
    const [lon] = features(sources.find(s => s.body === body)).find(f => f.properties.name === name).geometry.coordinates;
    expect(Math.abs(((lon - east(west) + 540) % 360) - 180)).toBeLessThan(1);
  });

  const saturn = ['titan', 'enceladus', 'rhea', 'iapetus', 'tethys', 'mimas'];
  // Enceladus stays off by default: the label engine places names on DSK bodies in globe mesh axes, far from
  // the feature (docs/planetary-nomenclature.md). Search, Fly and Jump are unaffected.
  it.each([
    ['europa-clipper.json', ['europa', 'ganymede', 'callisto', 'io'], ['Europa']],
    ['cassini-mission.json', saturn, ['Titan']],
    ['cassini-soi.json', saturn, ['Titan']],
  ])('%s takes exactly the names of its own moons', (file, bodies, shown) => {
    const catalog = read(file);
    const places = catalog.require.filter(path => path.startsWith('places/'));
    expect(places).toEqual(bodies.map(b => `places/${b}.json`));
    expect(catalog.defaultGeographicNames).toEqual(shown);
    const names = [];
    (function walk(items) { for (const i of items ?? []) { names.push(i.name); walk(i.items); } })(catalog.items);
    for (const path of places) for (const layer of read(path).geographicLayers) expect(names).toContain(layer.body);
  });

  it('gives no moon names to scenes that would not use them', () => {
    const moon = new Set(sources.slice(2).map(s => `places/${s.catalog}`));
    for (const file of [...readdirSync(root), ...readdirSync(join(root, 'base')).map(f => `base/${f}`)].filter(f => f.endsWith('.json'))) {
      if (['europa-clipper.json', 'cassini-mission.json', 'cassini-soi.json'].includes(file)) continue;
      const required = read(file).require;
      if (Array.isArray(required)) expect(required.filter(path => typeof path === 'string' && moon.has(path.replace(/^(\.\.?\/)+/, ''))), file).toEqual([]);
    }
  });
});

describe('bundle inventory guards', () => {
  it('checks shipped scripts and require dependencies and reports missing optional local assets', () => {
    const dir = mkdtempSync(join(tmpdir(), 'catalog-inventory-'));
    const root = join(dir, 'source');
    const dist = join(dir, 'dist');
    const shipped = join(dist, 'test-catalogs');
    mkdirSync(root, { recursive: true });
    mkdirSync(shipped, { recursive: true });
    const write = (base, name, value) => writeFileSync(join(base, name), JSON.stringify(value));
    try {
      write(root, 'index.json', { version: 1, catalogs: [{ id: 'a', name: 'A', group: 'Explore', description: 'Example', catalog: './a.json', script: './a.cosmo' }] });
      write(root, 'dev-index.json', { version: 1, catalogs: [] });
      const a = { require: ['b.json'], source: 'keep.oem' };
      write(root, 'a.json', a);
      write(root, 'b.json', { items: [] });
      writeFileSync(join(root, 'a.cosmo'), 'wait 1');
      write(shipped, 'a.json', a);
      expect(() => catalogInventory({ root, dist })).toThrow(/script missing/);
      writeFileSync(join(shipped, 'a.cosmo'), 'wait 1');
      expect(() => catalogInventory({ root, dist })).toThrow(/catalog dependency missing/);
      write(shipped, 'b.json', { items: [] });
      const report = catalogInventory({ root, dist });
      expect(report.bundle.listed).toEqual(['a.json']);
      expect(report.bundle.unlistedScenes).toEqual(['b.json']);
      expect(report.dependencies.find(d => d.path === 'keep.oem').localPresent).toBe(false);
      rmSync(join(root, 'b.json'));
      expect(() => catalogInventory({ root, dist })).toThrow(/missing require/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
