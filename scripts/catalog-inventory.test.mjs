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
    expect(ids).toEqual(['base/solarsys', 'iss', 'europa-clipper', 'cassini-mission', 'ingenuity-jezero', 'voyagers', 'lro-mission', 'moonfall-shackleton', 'msl-dingo-gap', 'osiris-rex', 'rosetta', 'psyche', 'earth-moon-tour']);
    expect(publicIndex.catalogs.find(e => e.id === 'earth-moon-tour').script).toBe('./earth-moon-tour.cosmo');
  });
  it('lists one primary streamed catalog per published mission, without eager duplicates', () => {
    const all = [...publicIndex.catalogs, ...devIndex.catalogs];
    for (const id of ['cassini-mission', 'lro-mission', 'europa-clipper']) {
      const entries = all.filter(e => e.catalog === `./${id}.json`);
      expect(entries).toHaveLength(1);
      expect(entries[0].group).toBe('Missions');
      expect(read(`${id}.json`).kernelStreaming.manifest).toBeTruthy();
    }
    for (const id of ['cassini-soi', 'cassini-observations', 'lro-moon']) {
      expect(all.some(e => e.catalog === `./${id}.json`)).toBe(false);
      expect(read(`${id}.json`).name).toBeTruthy(); // direct fixtures still load
    }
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
  const spheres = { Europa: 1562.09, Ganymede: 2632.345, Callisto: 2409.3, Io: 1821.46, Titan: 2575, Enceladus: 252.1, Rhea: 764.3, Iapetus: 735.6, Tethys: 533, Mimas: 198.2,
    Mercury: 2439.7, Venus: 6051.8, Ceres: 470, Pluto: 1195, Charon: 605, Triton: 1352.6, Miranda: 235.8, Ariel: 578.9, Umbriel: 584.7, Titania: 788.9, Oberon: 761.4, Dione: 561.7 };
  it('declares each body as an east-positive, planetocentric sphere, with only known duplicates skipped', () => {
    expect(sources.map(s => s.body)).toEqual(['Mars', 'Moon', ...Object.keys(spheres)]);
    for (const source of sources.slice(2)) {
      expect(read(`places/${source.catalog}`).geographicCoordinates).toEqual({ latitude: 'planetocentric', longitudeDirection: 'east', longitudeDomain: '-180..180', referenceShape: { kind: 'sphere', radiusKm: spheres[source.body] } });
      expect(source.skipped).toEqual({ unnamed: 0, non_point_or_invalid_coordinate: 0, duplicate: { Mercury: 8, Dione: 1 }[source.body] ?? 0, longitude_domain_mismatch: 0, ...(source.body === 'Dione' ? { omitted_by_decision: 4 } : {}) });
      expect(source.acceptance.length).toBeGreaterThanOrEqual(2);
    }
  });

  // West longitudes that define the systems (IAU 2009 report, Archinal et al. 2011, Table 2 notes). The Gazetteer is close
  // but not equal; a flipped sign or a wrong domain is tens of degrees out. Io has no such crater, so its sub-Jovian
  // meridian is checked with Loki Patera (about 309 W); Titan has none, so with Kraken Mare (about 310 W).
  // Mercury, Venus and Ceres are defined by Hun Kal (20 W), Ariadne (0) and Kait (0). The rest have no defining crater;
  // their large features are pinned to the maps the viewer draws.
  it.each([['Europa', 'Cilix', 182], ['Ganymede', 'Anat', 128], ['Callisto', 'Saga', 326], ['Io', 'Loki Patera', 309], ['Titan', 'Kraken Mare', 310], ['Enceladus', 'Salih', 5],
    ['Rhea', 'Tore', 340], ['Dione', 'Palinurus', 63], ['Iapetus', 'Almeric', 276], ['Tethys', 'Arete', 299], ['Mimas', 'Palomides', 162], ['Mercury', 'Hun Kal', 20], ['Venus', 'Ariadne', 0], ['Ceres', 'Kait', 0], ['Pluto', 'Elliot', 221], ['Charon', 'Dorothy', 319.4],
    ['Triton', 'Ruach Planitia', 336], ['Miranda', 'Arden Corona', 286.3], ['Ariel', 'Kachina Chasmata', 114], ['Umbriel', 'Wunda', 86.4], ['Titania', 'Ursula', 314.8], ['Oberon', 'Hamlet', 315.6]])('%s: %s is on the right side of the meridian', (body, name, west) => {
    const [lon] = features(sources.find(s => s.body === body)).find(f => f.properties.name === name).geometry.coordinates;
    expect(Math.abs(((lon - east(west) + 540) % 360) - 180)).toBeLessThan(1);
  });

  // USGS lists the MESSENGER Team network as current for Mercury. Position and diameter come from those records, never from file order.
  it('ships the MESSENGER Team record of each feature Mercury\'s archive holds twice', () => {
    const { keep } = JSON.parse(readFileSync('scripts/nomenclature-decisions/mercury.json', 'utf8'));
    const shipped = features(sources.find(s => s.body === 'Mercury'));
    const current = { 3923: [-39.0077, -38.5416, 258.017], 14585: [113.0217, 1.3695, 241.45], 14586: [100.4671, 6.2778, 176.233], 14587: [-13.8978, -39.8707, 23.5221],
      3750: [-90.0502, -23.8317, 189.041], 3881: [-109.7832, -44.9182, 229.715], 3906: [-175.0282, -26.0983, 180.84599], 1548: [-37.2413, -54.7, 412] };
    expect(Object.keys(keep).sort()).toEqual(Object.keys(current).map(id => `gazetteer:${id}`).sort());
    for (const [id, [lon, lat, diameter]] of Object.entries(current)) {
      const found = shipped.filter(f => f.id === `gazetteer:${id}`);
      expect(found.map(f => [...f.geometry.coordinates, Number(f.properties.sourceFields.diameter)])).toEqual([[lon, lat, diameter]]);
      expect(keep[`gazetteer:${id}`]).toMatchObject({ coordinates: [lon, lat], controlNetwork: 'MESSENGER Team' });
    }
    // Discovery Rupes' two records differ mainly in extent: the current one's page gives 58.10 S, the older one's 58.04 S.
    expect(Number(shipped.find(f => f.id === 'gazetteer:1548').properties.sourceFields.min_lat)).toBeCloseTo(-58.1, 2);
  });

  it('leaves out only the two Dione features whose position USGS does not settle', () => {
    const dione = features(sources.find(s => s.body === 'Dione'));
    expect(dione).toHaveLength(93);
    expect(dione.filter(f => ['gazetteer:14380', 'gazetteer:14378'].includes(f.id) || /Arpi|Eurotas/.test(f.properties.name))).toEqual([]);
    expect(dione.filter(f => f.properties.name === 'Haemon')).toHaveLength(1);
  });

  it('records the measured map offset for Enceladus and Rhea only', () => {
    const registered = sources.filter(s => read(`places/${s.catalog}`).geographicLayers.some(l => l.provenance.registration)).map(s => s.body);
    expect(registered.sort()).toEqual(['Enceladus', 'Rhea']);
    expect(read('places/enceladus.json').geographicLayers[0].provenance.registration).toMatchObject({ samples: 21, rmsKm: 2.5, maxKm: 6.5 });
    expect(read('places/rhea.json').geographicLayers[0].provenance.registration).toMatchObject({ samples: 12, rmsKm: 17, maxKm: 31 });
  });

  const saturn = ['titan', 'enceladus', 'rhea', 'dione', 'iapetus', 'tethys', 'mimas'];
  it.each([
    ['europa-clipper.json', ['europa', 'ganymede', 'callisto', 'io'], ['Europa']],
    ['cassini-mission.json', saturn, ['Titan', 'Enceladus']],
    ['cassini-soi.json', saturn, ['Titan', 'Enceladus']],
  ])('%s takes exactly the names of its own moons', (file, bodies, shown) => {
    const catalog = read(file);
    const places = catalog.require.filter(path => path.startsWith('places/'));
    expect(places).toEqual(bodies.map(b => `places/${b}.json`));
    expect(catalog.defaultGeographicNames).toEqual(shown);
    const names = [];
    (function walk(items) { for (const i of items ?? []) { names.push(i.name); walk(i.items); } })(catalog.items);
    for (const path of places) for (const layer of read(path).geographicLayers) expect(names).toContain(layer.body);
  });

  it('gives names only to scenes that use them', () => {
    const added = new Set(sources.slice(2).map(s => `places/${s.catalog}`));
    const users = {};
    for (const file of [...readdirSync(root), ...readdirSync(join(root, 'base')).map(f => `base/${f}`)].filter(f => f.endsWith('.json'))) {
      const required = read(file).require;
      if (!Array.isArray(required)) continue;
      const found = required.filter(path => typeof path === 'string').map(path => path.replace(/^(\.\.?\/)+/, '')).filter(path => added.has(path));
      if (found.length) users[file] = found;
    }
    expect(Object.keys(users).sort()).toEqual(['base/solarsys.json', 'cassini-mission.json', 'cassini-soi.json', 'europa-clipper.json', 'voyagers.json']);
    expect(users['voyagers.json']).toEqual(['triton', 'miranda', 'ariel', 'umbriel', 'titania', 'oberon'].map(b => `places/${b}.json`));
  });

  // Mars and Moon data came first in sources.json; the Moon's names stay with the lunar scenes.
  it('gives the Solar System every official body but the Moon, shown by default', () => {
    const scene = read('base/solarsys.json');
    const expected = sources.filter(s => s.body !== 'Moon');
    expect(scene.require.filter(p => p.startsWith('../places/')).sort()).toEqual(expected.map(s => `../places/${s.catalog}`).sort());
    expect(scene.defaultGeographicNames.toSorted()).toEqual(expected.map(s => s.body).sort());
    expect(expected.reduce((n, s) => n + s.features, 0)).toBe(6569);
    // The loader reads at most 64 sources and 16 MiB for one scene.
    expect(expected.length).toBeLessThanOrEqual(64);
    expect(expected.reduce((n, s) => n + s.geojsonBytes, 0)).toBeLessThan(16 * 1024 * 1024);
  });

  it('gives Earth from Orbit Natural Earth cities, marked as unofficial and hidden by default', () => {
    const iss = read('iss.json');
    expect(iss.require).toEqual(['places/earth-cities.json']);
    expect(iss.defaultGeographicNames).toBeUndefined();
    const data = readFileSync(`${root}/places/earth-cities.geojson`);
    expect(createHash('sha256').update(data).digest('hex')).toBe('3a3e1f0d25234eda925c3be982bc974217994cf860ee22e5819423dd73ab4ea2');
    const cities = JSON.parse(data).features;
    expect([cities.length, new Set(cities.map(f => f.id)).size]).toEqual([243, 243]);
    expect(cities.every(f => f.properties.placeKind === 'geography')).toBe(true);
    for (const [name, lon, lat] of [['Sydney', 151.2, -33.9], ['Rio de Janeiro', -43.2, -22.9], ['Tokyo', 139.7, 35.7], ['Suva', 178.4, -18.1]]) {
      const [x, y] = cities.find(f => f.properties.name === name).geometry.coordinates;
      expect(Math.hypot(x - lon, y - lat), name).toBeLessThan(0.2);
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
