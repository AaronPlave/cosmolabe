import { describe, expect, it } from 'vitest';
import { geodeticToBodyFixed, parseGeographicGeoJson, PlaceIndex } from '@cosmolabe/core';
import { DoubleSide, Euler, Group, Mesh, MeshBasicMaterial, PerspectiveCamera, PlaneGeometry, Quaternion, SphereGeometry, Vector3 } from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import type { BodyMesh } from '../BodyMesh.js';
import { bodyFixedToGeodetic } from '../TerrainSampler.js';
import { UniverseRenderer } from '../UniverseRenderer.js';
import { placeAnchor } from '../geographic/PlaceSurface.js';
import type { PlaceWorkResult } from '../geographic/PlaceNames.js';

describe('cooperative rendered place placement', () => {
  it('preserves the analytical location across different place and terrain reference shapes', () => {
    const layer = parseGeographicGeoJson(JSON.stringify({ type: 'FeatureCollection', features: [
      { type: 'Feature', id: 'site', properties: { name: 'Site' }, geometry: { type: 'Point', coordinates: [0, 45] } },
    ] }), { id: 'sites', body: 'Mars', name: 'Sites', source: 'sites.geojson',
      coordinates: { latitude: 'planetographic', longitudeDirection: 'east', longitudeDomain: '-180..180',
        referenceShape: { kind: 'sphere', radiusKm: 10 } } }, { kind: 'local-file', identity: 'sites.geojson' });
    // Use the same public index adapter as the viewer.
    const place = new PlaceIndex([layer]).places[0];
    const datum = { referenceShape: { kind: 'ellipsoid' as const, radiiKm: [12, 12, 9] as const },
      verticalDatum: 'ellipsoid' as const, heightConvention: 'geodetic-normal' as const };
    let analyticalCalls = 0;
    const body = new Group() as unknown as BodyMesh;
    const globe = new Mesh(); globe.visible = false;
    Object.assign(body, { body: { name: 'Mars' }, mesh: globe, hasTerrain: true, terrainDatum: datum,
      displayRadius: 12, getDskMeshes: () => [],
      terrainBodyFixedToGeodetic: (point: Parameters<typeof bodyFixedToGeodetic>[0]) => bodyFixedToGeodetic(point, datum),
      sampleTerrainBodyFixed: () => { analyticalCalls++; return { elevationKm: 2, datum }; } });
    const physical = placeAnchor(place, body)!;
    expect(physical.source).toBe('terrain-sample');
    analyticalCalls = 0;
    const p = geodeticToBodyFixed(place.feature.geometry.type === 'Point' ? place.feature.geometry.coordinates : { latDeg: 0, lonDeg: 0 }, place.layer.datum);
    const geo = bodyFixedToGeodetic(p, datum), lat = geo.latDeg*Math.PI/180;
    const normal = new Vector3(Math.cos(lat), Math.sin(lat), 0);
    const terrain = new Mesh(new PlaneGeometry(100, 100), new MeshBasicMaterial({ side: DoubleSide }));
    terrain.position.copy(physical.offsetKm);
    terrain.quaternion.setFromUnitVectors(new Vector3(0, 0, 1), normal);
    const tiles = new Group(); tiles.add(terrain); body.add(tiles);
    Object.assign(body, { terrainTileGroup: tiles }); body.updateMatrixWorld(true);
    const camera = new PerspectiveCamera(); camera.position.copy(physical.offsetKm).addScaledVector(normal, 10);
    const context = Object.setPrototypeOf({ bodyMeshes: new Map([['Mars', body]]), scaleFactor: 1, camera, placeNames: { metrics: { raycasts: 0, revalidations: 0 } } }, UniverseRenderer.prototype);
    const method = UniverseRenderer.prototype as unknown as { _placeWork: (...args: unknown[]) => Generator<void, PlaceWorkResult | null> };
    const query = method._placeWork.call(context, place, body, undefined, true);
    let step = query.next(); while (!step.done) step = query.next();
    expect(step.value?.anchor.source).toBe('rendered-surface');
    expect(step.value!.anchor.offsetKm.distanceTo(physical.offsetKm)).toBeLessThan(1e-9);
    expect(step.value?.hidden).toBe(false);
    expect(analyticalCalls).toBe(0);
    if (place.feature.geometry.type !== 'Point') throw new Error('Expected point');
    place.feature.geometry.coordinates.heightKm = 5;
    const explicit = placeAnchor(place, body)!;
    const explicitQuery = method._placeWork.call(context, place, body, undefined, true);
    let explicitStep = explicitQuery.next(); while (!explicitStep.done) explicitStep = explicitQuery.next();
    expect(explicitStep.value?.anchor.source).toBe('source-height');
    expect(explicitStep.value!.anchor.offsetKm.distanceTo(explicit.offsetKm)).toBeLessThan(1e-9);
    expect(context.placeNames.metrics.raycasts).toBe(3);
    expect(analyticalCalls).toBe(0);
  });

  it.each([['Dsk', true], ['Dsk', false], ['Globe', false]])('seats a heightless name on the drawn %s surface (search tree: %s), outside its reference sphere', (kind, tree) => {
    const layer = parseGeographicGeoJson(JSON.stringify({ type: 'FeatureCollection', features: [
      { type: 'Feature', id: 'site', properties: { name: 'Site' }, geometry: { type: 'Point', coordinates: [40, 25] } },
    ] }), { id: 'sites', body: 'Rhea', name: 'Sites', source: 'sites.geojson',
      coordinates: { latitude: 'planetocentric', longitudeDirection: 'east', longitudeDomain: '-180..180',
        referenceShape: { kind: 'sphere', radiusKm: 10 } } }, { kind: 'local-file', identity: 'sites.geojson' });
    const place = new PlaceIndex([layer]).places[0];
    const bodyToWorld = new Quaternion().setFromEuler(new Euler(.4, 1.1, -.7));
    const lon = 40 * Math.PI / 180, lat = 25 * Math.PI / 180;
    const outward = new Vector3(Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat)).applyQuaternion(bodyToWorld);
    const body = new Group() as unknown as BodyMesh;
    const surface = new Mesh(new SphereGeometry(12, 128, 64), new MeshBasicMaterial());
    if (tree) surface.geometry.boundsTree = new MeshBVH(surface.geometry, { indirect: true });
    surface.quaternion.copy(bodyToWorld);
    if (kind === 'Globe') surface.quaternion.multiply(new Quaternion(Math.SQRT1_2, 0, 0, Math.SQRT1_2));
    body.add(surface);
    Object.assign(body, { body: { name: 'Rhea', geometryType: kind, radii: [12, 12, 12] }, hasTerrain: false, displayRadius: 12,
      mesh: kind === 'Globe' ? surface : Object.assign(new Mesh(), { visible: false }), getDskMeshes: () => kind === 'Dsk' ? [surface] : [],
      bodyToWorldQuaternion: (out: Quaternion) => out.copy(bodyToWorld), terrainBodyFixedToGeodetic: () => null, sampleTerrainBodyFixed: () => null });
    body.updateMatrixWorld(true);
    const run = (camera: Vector3) => {
      const context = Object.setPrototypeOf({ bodyMeshes: new Map([['Rhea', body]]), scaleFactor: 1, camera: new PerspectiveCamera(),
        placeNames: { metrics: { raycasts: 0, revalidations: 0 } } }, UniverseRenderer.prototype);
      context.camera.position.copy(camera);
      const work = (UniverseRenderer.prototype as unknown as { _placeWork: (...args: unknown[]) => Generator<void, PlaceWorkResult | null> })._placeWork.call(context, place, body, undefined, true);
      // A name cannot be shown before its first answer, so scanning every
      // triangle for it (190 steps on a real globe) is too slow.
      let steps = 0;
      let step = work.next(); while (!step.done) { step = work.next(); steps++; }
      if (kind === 'Globe' || tree) expect(steps).toBeLessThan(20);
      return step.value!;
    };
    // A jump moves the scene origin; matrices still describe the last drawn frame.
    body.position.set(500, -300, 40);
    const near = run(outward.clone().multiplyScalar(30).add(body.position));
    expect(near.anchor.source).toBe('rendered-surface');
    expect(near.hidden).toBe(false);
    expect(near.anchor.offsetKm.length()).toBeCloseTo(12, 1);
    // Offsets stay in globe mesh axes (x, z, -y) for both kinds.
    expect(near.anchor.offsetKm.clone().normalize().distanceTo(new Vector3(Math.cos(lat) * Math.cos(lon), Math.sin(lat), -Math.cos(lat) * Math.sin(lon)))).toBeLessThan(1e-6);
    expect(run(outward.clone().multiplyScalar(-30).add(body.position)).hidden).toBe(true);
  });

  it('follows the shape that is drawn: detail tiles, the native shape, then nothing', () => {
    const layer = parseGeographicGeoJson(JSON.stringify({ type: 'FeatureCollection', features: [
      { type: 'Feature', id: 'site', properties: { name: 'Site' }, geometry: { type: 'Point', coordinates: [40, 25] } },
    ] }), { id: 'sites', body: 'Rhea', name: 'Sites', source: 'sites.geojson',
      coordinates: { latitude: 'planetocentric', longitudeDirection: 'east', longitudeDomain: '-180..180',
        referenceShape: { kind: 'sphere', radiusKm: 10 } } }, { kind: 'local-file', identity: 'sites.geojson' });
    const place = new PlaceIndex([layer]).places[0];
    const sphere = (radius: number) => new Mesh(new SphereGeometry(radius, 64, 32), new MeshBasicMaterial());
    const body = new Group() as unknown as BodyMesh;
    const native = sphere(12), tiles = new Group(), tile = sphere(11.6), cached = sphere(12.4);
    cached.visible = false; // A loaded tile outside the drawn cover.
    tiles.add(tile, cached); body.add(native, tiles);
    let nativeLoaded = true;
    Object.assign(body, { body: { name: 'Rhea', geometryType: 'Dsk' }, hasTerrain: false, displayRadius: 12,
      mesh: Object.assign(new Mesh(), { visible: false }), getDskMeshes: () => nativeLoaded ? [native] : [],
      bodyToWorldQuaternion: (out: Quaternion) => out.identity(), terrainBodyFixedToGeodetic: () => null, sampleTerrainBodyFixed: () => null });
    Object.defineProperty(body, 'drawnDskRefinement', { get: () => tiles.visible ? tiles : null });
    body.updateMatrixWorld(true);
    const context = Object.setPrototypeOf({ bodyMeshes: new Map([['Rhea', body]]), scaleFactor: 1, camera: new PerspectiveCamera(),
      placeNames: { metrics: { raycasts: 0, revalidations: 0 } } }, UniverseRenderer.prototype);
    context.camera.position.set(Math.cos(.436) * Math.cos(.698), Math.cos(.436) * Math.sin(.698), Math.sin(.436)).multiplyScalar(30);
    const run = (previous?: PlaceWorkResult['anchor']) => {
      const work = (UniverseRenderer.prototype as unknown as { _placeWork: (...args: unknown[]) => Generator<void, PlaceWorkResult | null> })._placeWork.call(context, place, body, previous, true);
      let step = work.next(); while (!step.done) step = work.next();
      return step.value!;
    };
    // The native shape encloses the tile here. It is not drawn, so it must not hide the name.
    const fine = run();
    expect(fine.anchor.source).toBe('rendered-surface');
    expect(fine.anchor.offsetKm.length()).toBeCloseTo(11.6, 1);
    expect(fine.hidden).toBe(false);
    tiles.visible = false;
    const coarse = run(fine.anchor);
    expect(coarse.anchor.source).toBe('rendered-surface');
    expect(coarse.anchor.offsetKm.length()).toBeCloseTo(12, 1);
    // With no surface left, the label holds its place but stops claiming one.
    nativeLoaded = false;
    const lost = run(coarse.anchor);
    expect(lost.anchor.source).toBe('last-surface');
    expect(lost.anchor.offsetKm.distanceTo(coarse.anchor.offsetKm)).toBeLessThan(1e-9);
    expect(run(lost.anchor).anchor.source).toBe('last-surface');
    expect(run().anchor.source).toBe('reference-shape');
    tiles.visible = true;
    const back = run(lost.anchor);
    expect(back.anchor.source).toBe('rendered-surface');
    expect(back.anchor.offsetKm.length()).toBeCloseTo(11.6, 1);
  });

  /** One heightless place over a flat rendered terrain tile, facing +Z. */
  function scene() {
    const layer = parseGeographicGeoJson(JSON.stringify({ type: 'FeatureCollection', features: [
      { type: 'Feature', id: 'site', properties: { name: 'Site' }, geometry: { type: 'Point', coordinates: [0, 90] } },
    ] }), { id: 'sites', body: 'Mars', name: 'Sites', source: 'sites.geojson',
      coordinates: { latitude: 'planetographic', longitudeDirection: 'east', longitudeDomain: '-180..180',
        referenceShape: { kind: 'sphere', radiusKm: 10 } } }, { kind: 'local-file', identity: 'sites.geojson' });
    const place = new PlaceIndex([layer]).places[0];
    const datum = { referenceShape: { kind: 'sphere' as const, radiusKm: 10 }, verticalDatum: 'reference-sphere' as const, heightConvention: 'radial' as const };
    const body = new Group() as unknown as BodyMesh;
    const globe = new Mesh(); globe.visible = false;
    // North pole: body-fixed +Z is globe-mesh +Y.
    const tile = (heightKm: number) => {
      const mesh = new Mesh(new PlaneGeometry(4, 4, 16, 16), new MeshBasicMaterial({ side: DoubleSide }));
      mesh.position.set(0, 10 + heightKm, 0); mesh.rotation.x = -Math.PI / 2;
      return mesh;
    };
    const tiles = new Group(), coarse = tile(1); tiles.add(coarse); body.add(tiles);
    Object.assign(body, { body: { name: 'Mars' }, mesh: globe, hasTerrain: true, terrainDatum: datum,
      displayRadius: 10, getDskMeshes: () => [], terrainTileGroup: tiles,
      terrainBodyFixedToGeodetic: (point: Parameters<typeof bodyFixedToGeodetic>[0]) => bodyFixedToGeodetic(point, datum) });
    body.updateMatrixWorld(true);
    const camera = new PerspectiveCamera(); camera.position.set(3, 30, 0);
    const context = Object.setPrototypeOf({ bodyMeshes: new Map([['Mars', body]]), scaleFactor: 1, camera,
      placeNames: { metrics: { raycasts: 0, revalidations: 0 } } }, UniverseRenderer.prototype) as {
      placeNames: { metrics: { raycasts: number; revalidations: number } } };
    const work = (UniverseRenderer.prototype as unknown as { _placeWork: (...args: unknown[]) => Generator<void, PlaceWorkResult | null> })
      ._placeWork.call(context, place, body, undefined, true);
    /** Advance until attachment has completed and the LOS scan is under way. */
    const toLineOfSight = () => {
      while (context.placeNames.metrics.raycasts < 2) expect(work.next().done).toBe(false);
      expect(work.next().done).toBe(false);
    };
    const finish = () => { let step = work.next(); while (!step.done) step = work.next(); return step.value!; };
    return { tiles, coarse, tile, body, context, work, toLineOfSight, finish, bump: () => body.updateMatrixWorld(true) };
  }

  it('re-attaches when the attached tile is replaced (detached) during the line-of-sight scan', () => {
    const { tiles, coarse, tile, toLineOfSight, finish, bump } = scene();
    toLineOfSight();
    // A REPLACE handoff removes the coarse scene from the tile group; the
    // detached mesh keeps visible === true and its geometry.
    tiles.remove(coarse); tiles.add(tile(1.5)); bump();
    expect(coarse.visible).toBe(true);
    const result = finish();
    expect(result.anchor.source).toBe('rendered-surface');
    expect(result.anchor.offsetKm.y).toBeCloseTo(11.5, 9);
  });

  it('re-attaches when an ADD handoff adds finer triangles while the old tile stays drawn', () => {
    const { tiles, coarse, tile, context, toLineOfSight, finish, bump } = scene();
    toLineOfSight();
    tiles.add(tile(1.25)); bump();
    expect(coarse.visible && coarse.parent === tiles).toBe(true);
    const result = finish();
    expect(result.anchor.offsetKm.y).toBeCloseTo(11.25, 9);
    expect(context.placeNames.metrics.revalidations).toBeGreaterThan(0);
  });

  it('keeps the line-of-sight result when a handoff leaves the label on the same surface', () => {
    const { tiles, tile, context, toLineOfSight, finish, bump } = scene();
    toLineOfSight();
    // An unrelated tile elsewhere loads; the label's surface is unchanged.
    const far = tile(0); far.position.x = 50; tiles.add(far); bump();
    const result = finish();
    expect(result.anchor.offsetKm.y).toBeCloseTo(11, 9);
    expect(result.hidden).toBe(false);
    // The LOS scan picks the new tile up as it settles, and the attachment
    // rescans only that tile; no restarted transaction.
    expect(context.placeNames.metrics.raycasts).toBe(2);
    expect(context.placeNames.metrics.revalidations).toBe(1);
  });
  it('rechecks line of sight when an occluder arrives while the attachment is being revalidated', () => {
    const { tiles, tile, context, work, toLineOfSight, finish, bump } = scene();
    toLineOfSight();
    // An unrelated tile arrives, so the attachment must be revalidated after LOS.
    const elsewhere = tile(0); elsewhere.position.x = 50; tiles.add(elsewhere); bump();
    while (context.placeNames.metrics.revalidations === 0) expect(work.next().done).toBe(false);
    // Mid-revalidation, a ridge tile loads between the camera (3, 30, 0) and
    // the label (0, 11, 0). It is off the label's own datum normal, so the
    // label stays on the same surface point.
    const ridge = new Mesh(new PlaneGeometry(1, 1, 4, 4), new MeshBasicMaterial({ side: DoubleSide }));
    ridge.position.set(1.5, 20.5, 0); ridge.rotation.x = -Math.PI / 2;
    tiles.add(ridge); bump();
    const result = finish();
    expect(result.anchor.offsetKm.y).toBeCloseTo(11, 9);
    expect(result.hidden).toBe(true);
    expect(context.placeNames.metrics.raycasts).toBe(2);
  });
});
