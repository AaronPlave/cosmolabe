import { afterEach, describe, expect, it, vi } from 'vitest';
import { Universe, parseGeographicGeoJson, type Place } from '@cosmolabe/core';
import { Euler, PerspectiveCamera, Quaternion, Vector3 } from 'three';
import { PlaceNames } from '../geographic/PlaceNames.js';
import { placeAnchor, type PlaceAnchor } from '../geographic/PlaceSurface.js';
import type { BodyMesh } from '../BodyMesh.js';

function fixture(collisionLon = -90, collisionLat = 0) {
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const elements: Array<{ style: Record<string, string>; dataset: Record<string, string>; textContent?: string }> = [];
  vi.stubGlobal('document', { createElement: () => ({ style: {}, dataset: {}, getContext: () => ({ measureText: (s: string) => ({ width: s.length * 8 }) }), remove() {} }) });
  const universe = new Universe();
  const definition = { id: 'sites', body: 'Moon', name: 'Sites', source: 'sites.geojson', display: { visible: false },
    coordinates: { latitude: 'planetographic' as const, longitudeDirection: 'east' as const, longitudeDomain: '-180..180' as const, referenceShape: { kind: 'sphere' as const, radiusKm: 1 } } };
  const layer = parseGeographicGeoJson(JSON.stringify({ type: 'FeatureCollection', features: [
    { type: 'Feature', id: 'front', properties: { name: 'Front <script>', diameterKm: 1, labelImportance: 90 }, geometry: { type: 'Point', coordinates: [-90, 0] } },
    { type: 'Feature', id: 'collision', properties: { name: 'Colliding', diameterKm: 1 }, geometry: { type: 'Point', coordinates: [collisionLon, collisionLat] } },
    { type: 'Feature', id: 'back', properties: { name: 'Backside', diameterKm: 1 }, geometry: { type: 'Point', coordinates: [90, 0] } },
  ] }), definition, { kind: 'local-file', identity: 'sites.geojson' });
  universe.geographicLayers.replaceCatalog('scene', [{ id: layer.id, source: layer.source, status: 'ready', layer, diagnostics: [] }]);
  const names = new PlaceNames(universe, { appendChild: (el: typeof elements[number]) => elements.push(el) } as unknown as HTMLElement);
  const body = { body: { name: 'Moon' }, visible: true, position: new Vector3(), displayRadius: 1, mesh: { quaternion: new Quaternion() },
    sampleTerrainBodyFixed: () => null, terrainBodyFixedToGeodetic: () => null } as unknown as BodyMesh;
  const camera = new PerspectiveCamera(60, 1, 0.01, 100);
  camera.position.set(0, 0, 4); camera.lookAt(0, 0, 0); camera.updateMatrixWorld(true);
  const meshes = new Map([['Moon', body]]);
  const update = (hidden = false, obstacles: Array<{ x0: number; y0: number; x1: number; y1: number }> = [], renderedAnchor?: (place: Place, body: BodyMesh, anchor: PlaceAnchor) => PlaceAnchor | null) => {
    for(let i=0;i<4;i++) { now+=100; names.update(camera, meshes, 1, 800, 800, obstacles, () => hidden, renderedAnchor); }
  };
  return { names, body, elements, camera, update };
}
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('optional geographic name annotations', () => {
  it('requires a matching declared frame before seating a place on the surface', () => {
    const f = fixture(), place = f.names.index.places[0];
    Object.assign(f.body.body, { rotation: { bodyFixedFrame: 'MOON_ME_DE421' } });
    expect(place.layer.frame).toBe('IAU_MOON');
    expect(placeAnchor(place, f.body)).toBeNull();
    place.layer.frame = 'MOON_ME_DE421';
    expect(placeAnchor(place, f.body)?.offsetKm.length()).toBeCloseTo(1);
  });
  it('skips a body too far away for any name, without changing which names show', () => {
    const sweep = (skip: boolean) => {
      const f = fixture();
      f.camera.far = 1e5; f.camera.updateProjectionMatrix();
      if (!skip) (f.names as unknown as { tooFar: () => boolean }).tooFar = () => false;
      f.names.setBodyVisible('Moon', true);
      // Out until every name is gone, then back in; off-axis views included.
      const out = Array.from({ length: 40 }, (_, i) => 3 * 1.12 ** i);
      return [...out, ...[...out].reverse()].map((z, i) => {
        f.camera.position.set(0, 0, z); f.camera.lookAt(i % 3 ? z * .4 : 0, 0, 0); f.camera.updateMatrixWorld(true);
        for (let n = 0; n < 3; n++) f.update();
        const { drawn } = f.names as unknown as { drawn: Array<{ place: Place }> };
        return { drawn: drawn.map(d => d.place.name), scanned: f.names.metrics.scanned };
      });
    };
    const skipped = sweep(true), full = sweep(false);
    expect(skipped.map(x => x.drawn)).toEqual(full.map(x => x.drawn));
    expect(skipped[0].drawn).toEqual(['Front <script>']);
    expect(skipped.at(-1)!.drawn).toEqual(['Front <script>']);
    expect(new Set(full.map(x => x.drawn.length))).toEqual(new Set([0, 1]));
    expect(full[39].scanned).toBeGreaterThan(0);
    expect(skipped[39]).toEqual({ drawn: [], scanned: 0 });
  });
  it('places, picks and hides names on a shape model in its body-fixed axes', () => {
    const f = fixture();
    // An arbitrary attitude. A shape model's own mesh quaternion is in native
    // axes, so using it for a place offset would put the name elsewhere.
    const bodyToWorld = new Quaternion().setFromEuler(new Euler(.4, 1.1, -.7));
    Object.assign(f.body.body, { geometryType: 'Dsk' });
    let loaded = true;
    Object.assign(f.body, { getDskMeshes: () => loaded ? [{}] : [], bodyToWorldQuaternion: (out: Quaternion) => out.copy(bodyToWorld) });
    f.body.mesh.quaternion.copy(bodyToWorld);
    f.names.setBodyVisible('Moon', true);
    const rendered = (_p: Place, _b: BodyMesh, a: PlaceAnchor) => ({ ...a, source: 'rendered-surface' as const });
    const look = (lonDeg: number) => {
      const lon = lonDeg * Math.PI / 180;
      f.camera.position.set(Math.cos(lon), Math.sin(lon), 0).applyQuaternion(bodyToWorld).multiplyScalar(4);
      f.camera.lookAt(0, 0, 0); f.camera.updateMatrixWorld(true); f.update(false, [], rendered);
    };
    look(-90);
    expect(f.names.pick(400, 400)?.featureId).toBe('string:front');
    expect(f.elements[0]).toMatchObject({ textContent: 'Front <script>', dataset: { anchor: 'rendered-surface' } });
    look(90);
    expect(f.names.pick(400, 400)?.featureId).toBe('string:back');
    // Beyond the limb (75.5 degrees at 4 radii) but on the camera's half of the
    // body: the shape model decides once loaded, the horizon until then.
    look(5); expect(f.names.metrics.drawn).toBe(1);
    loaded = false;
    look(5.01); expect(f.names.metrics.drawn).toBe(0);
  });
  it('seats a name on a globe larger than its reference sphere, and marks it only while no surface is found', () => {
    const f = fixture(), place = f.names.index.places[0];
    Object.assign(f.body.body, { geometryType: 'Globe', radii: [1.3, 1.3, 1.2] });
    Object.assign(f.body, { displayRadius: 1.3 });
    f.names.setBodyVisible('Moon', true);
    const seen: PlaceAnchor[] = [];
    const drawn = (_p: Place, _b: BodyMesh, a: PlaceAnchor) => { seen.push(a); return { offsetKm: a.offsetKm.clone().setLength(1.3), source: 'rendered-surface' as const }; };
    // The camera is outside the drawn globe but the reference point is .4 below it.
    f.camera.position.z = 1.4; f.camera.updateMatrixWorld(true);
    f.update(); expect(f.elements[0].textContent).toBe('≈ Front <script>');
    expect(f.names.anchorSource(place.ref)).toBe('reference-shape');
    f.camera.position.z = 1.41; f.camera.updateMatrixWorld(true);
    f.update(false, [], drawn);
    expect(seen.length).toBeGreaterThan(0);
    expect(f.elements[0].textContent).toBe('Front <script>');
    expect(f.names.anchorSource(place.ref)).toBe('rendered-surface');
    expect(f.names.pick(400, 400)?.featureId).toBe('string:front');
  });
  it('defaults off, rejects backside points and deterministically resolves colliding names', () => {
    const f = fixture(); f.update(); expect(f.names.metrics.drawn).toBe(0);
    f.names.setBodyVisible('Moon', true); f.update();
    expect(f.names.metrics.drawn).toBe(1);
    expect(f.names.pick(400, 400)?.featureId).toBe('string:front');
    expect(f.elements[0]).toMatchObject({ textContent: '≈ Front <script>', dataset: { anchor: 'reference-shape' } });
    f.update(); expect(f.names.pick(400, 400)?.featureId).toBe('string:front');
    f.body.mesh.quaternion.setFromAxisAngle(new Vector3(0, 1, 0), Math.PI);
    f.update(); expect(f.names.pick(400, 400)?.featureId).toBe('string:back');
  });
  it('respects reserved annotation space, terrain LOS, camera motion and selected-place priority', () => {
    const f = fixture(); f.names.setBodyVisible('Moon', true);
    f.update(false, [{ x0: 400, y0: 380, x1: 700, y1: 430 }]); expect(f.names.metrics.drawn).toBe(0);
    f.update(true); expect(f.names.metrics.drawn).toBe(0);
    f.camera.position.z = 5; f.camera.updateMatrixWorld(true);
    f.update(false); expect(f.names.metrics.drawn).toBe(1);
    f.names.selectedRef = f.names.index.places[1].ref;
    f.update(false); expect(f.names.pick(400, 400)?.featureId).toBe('string:collision');
    f.camera.position.z = -5; f.camera.lookAt(0, 0, 0); f.camera.updateMatrixWorld(true);
    f.update(false); expect(f.names.pick(400, 400)?.featureId).toBe('string:back');
    f.names.setBodyVisible('Moon', false); f.names.selectedRef = null; f.update(); expect(f.names.metrics.drawn).toBe(0);
  });
  it('asks for the slot of a selected name that another label occupies, but never for a hidden one', () => {
    const f = fixture();
    f.names.setBodyVisible('Moon', true); f.update();
    expect(f.names.selectedRect).toBeNull();
    f.names.selectedRef = f.names.index.places.find(p => p.name.startsWith('Front'))!.ref;
    const label = { x0: 380, y0: 390, x1: 420, y1: 410 };
    f.update(false, [label]);
    expect(f.names.metrics.drawn).toBe(0);
    const slot = f.names.selectedRect!;
    expect(slot.x0 < label.x0 && slot.x1 > label.x1 && slot.y0 < 400 && slot.y1 > 400).toBe(true);
    f.update(); // The other label has yielded.
    expect(f.names.pick(400, 400)).not.toBeNull();
    f.update(true);
    expect(f.names.selectedRect).toBeNull();
  });
  it('marks a name whose surface is no longer drawn', () => {
    const f = fixture();
    f.names.setBodyVisible('Moon', true);
    f.update(false, [], (_p, _b, a) => ({ ...a, source: 'last-surface' }));
    expect(f.elements.find(e => e.style.display === 'block')?.textContent).toMatch(/^≈ /);
  });
  it('retains the same element through tiny motion and skipped LOS work, and tracks picking', () => {
    const f=fixture();f.names.setBodyVisible('Moon',true);f.update();
    const el=f.elements[0];const enters=f.names.metrics.enters;
    for(let i=0;i<50;i++) {
      f.camera.position.x+=.00001;f.camera.updateMatrixWorld(true);f.update();
      expect(f.names.metrics.drawn).toBe(1);
      expect(f.elements[0]).toBe(el);
      expect(f.names.pick(400,400)?.featureId).toBe('string:front');
    }
    expect(f.names.metrics.enters).toBe(enters);
    expect(el.style.background).toBeUndefined();
  });
  it('requires viewport entry clearance but lets an incumbent pan toward the edge', () => {
    const f=fixture();f.names.setBodyVisible('Moon',true);
    const pan=(x: number)=>{f.camera.setViewOffset(800,800,-x,0,800,800);f.camera.updateMatrixWorld(true);};
    // Text fits, but the entry clearance around this new name does not.
    pan(250);f.update();expect(f.names.metrics.drawn).toBe(0);
    pan(0);f.update();expect(f.names.metrics.drawn).toBe(1);
    const element=f.elements[0];
    pan(250);f.update();expect(f.names.metrics.drawn).toBe(1);expect(f.elements[0]).toBe(element);
    // A safety/collision loss removes incumbency. Do not reappear in the
    // briefly vacated edge slot; moving inward must clear the entry footprint.
    f.update(false,[{x0:600,y0:350,x1:750,y1:450}]);expect(f.names.metrics.drawn).toBe(0);
    f.update();expect(f.names.metrics.drawn).toBe(0);
    pan(0);f.update();expect(f.names.metrics.drawn).toBe(1);
    expect(f.names.pick(400,400)?.featureId).toBe('string:front');
  });
  it('does not hide a retained name when a selected name consumes the LOS budget', () => {
    const f=fixture(-85);f.camera.position.z=1.2;f.camera.updateMatrixWorld(true);
    f.names.setBodyVisible('Moon',true);f.names.selectedRef=f.names.index.places[1].ref;f.update();
    expect(f.names.metrics.drawn).toBe(2);
    let tick=10000;vi.spyOn(performance,'now').mockImplementation(()=>tick+=3);
    f.camera.position.x+=.0001;f.camera.updateMatrixWorld(true);
    f.names.update(f.camera,new Map([['Moon',f.body]]),1,800,800,[],()=>false);
    expect(f.names.metrics.losDeferred).toBeGreaterThan(0);
    expect(f.names.metrics.drawn).toBe(2);
    expect(f.names.pick(400,400)?.featureId).toBe('string:front');
  });
  it('anchors on rendered areoid terrain and keeps a close basin label whose reference point is behind the camera', () => {
    const f = fixture();
    Object.assign(f.body, { hasTerrain: true });
    f.names.setBodyVisible('Moon', true);
    // The actual terrain is below the reference sphere; the camera is above
    // the ground but below the reference point. No source datum is relabeled.
    f.camera.position.z = .95; f.camera.lookAt(0, 0, 0); f.camera.updateMatrixWorld(true);
    const rendered = () => ({ offsetKm: new Vector3(0, 0, .9), source: 'rendered-surface' as const });
    f.update(false, [], rendered);
    expect(f.names.pick(400, 400)?.featureId).toBe('string:front');
    expect(f.names.metrics.rendered).toBe(1);
    expect(f.elements[0].dataset.anchor).toBe('rendered-surface');
    // Both retained and newly admitted names use the real anchor at close range.
    f.camera.position.z = .93; f.camera.updateMatrixWorld(true);
    f.update(false, [], rendered);
    expect(f.names.pick(400, 400)?.featureId).toBe('string:front');
    f.update(true, [], rendered);
    expect(f.names.metrics.drawn).toBe(0); // a ridge still occludes immediately
  });
  it('reprojects a refined terrain anchor instead of its old reference position', () => {
    const f = fixture();Object.assign(f.body, { hasTerrain: true });f.names.setBodyVisible('Moon', true);
    let x = 0;
    const rendered = () => ({ offsetKm: new Vector3(x, 0, .9), source: 'rendered-surface' as const });
    f.update(false, [], rendered);
    const element = f.elements[0], originalLeft = element.style.left;
    x = .1;f.update(false, [], rendered);
    expect(f.elements[0]).toBe(element);expect(element.style.left).not.toBe(originalLeft);
    expect(f.names.metrics.drawn).toBe(1);
  });
  it.each([
    ['moves', (body: BodyMesh) => { body.position.x = .02; }],
    ['turns', (body: BodyMesh) => { body.mesh.quaternion.setFromAxisAngle(new Vector3(0, 1, 0), .02); }],
  ])('for a still picture, neither draws nor calls settled a name whose body %s until it is checked there', (_how, change) => {
    const f = fixture(), front = f.names.index.places[0].ref;
    f.names.instantFades = true; f.names.selectedRef = front;
    let now = 0, stalled = false, hidden = false, answers = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const work = function* () {
      while (stalled) { now += 101; yield; } // one step uses up the frame's budget
      answers++;
      return { anchor: { offsetKm: new Vector3(0, 0, 1), source: 'rendered-surface' as const }, hidden };
    };
    const frame = () => { f.names.update(f.camera, new Map([['Moon', f.body]]), 1, 800, 800, [], () => false, undefined, work); now += 1; };
    frame();
    expect([f.names.settled, f.names.metrics.drawn]).toEqual([true, 1]);
    change(f.body); stalled = true; hidden = true;
    for (let i = 0; i < 6; i++) {
      frame();
      expect([f.names.settled, f.names.metrics.drawn, f.names.metrics.losDeferred]).toEqual([false, 0, 1]);
    }
    stalled = false; frame();
    expect([f.names.settled, f.names.metrics.drawn]).toEqual([true, 0]);
    // A new picture asks again, even where nothing it knows of has changed.
    const before = answers;
    hidden = false; f.names.restart();
    expect(f.names.settled).toBe(false);
    frame();
    expect(answers).toBe(before + 1);
    expect([f.names.settled, f.names.metrics.drawn]).toEqual([true, 1]);
  });
  it('keeps an interactive name on screen while it is checked again after a small move', () => {
    const f = fixture(); f.names.selectedRef = f.names.index.places[0].ref;
    let now = 0, stalled = false;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const work = function* () {
      while (stalled) yield;
      return { anchor: { offsetKm: new Vector3(0, 0, 1), source: 'rendered-surface' as const }, hidden: false };
    };
    const frame = () => { f.names.update(f.camera, new Map([['Moon', f.body]]), 1, 800, 800, [], () => false, undefined, work); now += 100; };
    for (let i = 0; i < 4; i++) frame();
    f.body.position.x = .02; stalled = true;
    for (let i = 0; i < 4; i++) { frame(); expect([f.names.metrics.drawn, f.names.settled]).toEqual([1, false]); }
  });
  it('resumes cooperative work across frames instead of restarting or blocking on a full raycast', () => {
    const f = fixture();
    f.names.selectedRef = f.names.index.places[0].ref;
    let chunks = 0, calls = 0, now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const work = function* () {
      calls++;
      for (let i = 0; i < (calls === 1 ? 40 : 100); i++) { chunks++; yield; }
      return { anchor: { offsetKm: new Vector3(0, 0, 1), source: 'rendered-surface' as const }, hidden: false };
    };
    for (let i = 0; i < 3; i++) {
      f.names.update(f.camera, new Map([['Moon', f.body]]), 1, 800, 800, [], () => false, undefined, work);
      now += 50;
      expect(chunks).toBeLessThanOrEqual((i + 1) * 16);
    }
    expect(chunks).toBe(40);
    expect(calls).toBe(1);
    expect(f.names.metrics.losChecks).toBe(1);
    f.names.update(f.camera, new Map([['Moon', f.body]]), 1, 800, 800, [], () => false, undefined, work);
    expect(calls).toBe(1);
    now = 200;
    f.names.update(f.camera, new Map([['Moon', f.body]]), 1, 800, 800, [], () => false, undefined, work);
    const element = f.elements[0];
    now = 350;
    f.names.update(f.camera, new Map([['Moon', f.body]]), 1, 800, 800, [], () => false, undefined, work);
    expect(chunks).toBe(104); // accepted labels receive a longer bounded turn
    expect(f.names.metrics.drawn).toBe(1);
    now = 400;
    f.names.update(f.camera, new Map([['Moon', f.body]]), 1, 800, 800, [], () => false, undefined, work);
    expect(f.names.metrics.losChecks).toBe(1);
    expect(f.elements[0]).toBe(element);
  });
  it('preserves admission priority when a lower-priority cold query finishes first', () => {
    const f = fixture(); f.names.setBodyVisible('Moon', true);
    let now = 0; vi.spyOn(performance, 'now').mockImplementation(() => now);
    const work = function* (place: Place) {
      if (place.name.startsWith('Front')) for (let i = 0; i < 40; i++) yield;
      return { anchor: { offsetKm: new Vector3(0, 0, 1), source: 'rendered-surface' as const }, hidden: false };
    };
    for (let i = 0; i < 6; i++) {
      f.names.update(f.camera, new Map([['Moon', f.body]]), 1, 800, 800, [], () => false, undefined, work);
      now += 40;
    }
    expect(f.elements[0]).toMatchObject({ textContent: 'Front <script>' });
    expect(f.names.pick(400, 400)?.featureId).toBe('string:front');
  });
  it('admits a completed non-overlapping label while a higher-priority query is still running', () => {
    // 'Colliding' sits 60 degrees north of 'Front', clear of its entry footprint.
    const f = fixture(-90, 60); f.names.setBodyVisible('Moon', true);
    let now = 0; vi.spyOn(performance, 'now').mockImplementation(() => now);
    const work = function* (place: Place) {
      if (place.name.startsWith('Front')) for (;;) yield;
      return { anchor: { offsetKm: place.name === 'Colliding' ? new Vector3(0, .866, .5) : new Vector3(0, 0, 1), source: 'rendered-surface' as const }, hidden: false };
    };
    for (let i = 0; i < 3; i++) {
      f.names.update(f.camera, new Map([['Moon', f.body]]), 1, 800, 800, [], () => false, undefined, work);
      now += 16;
    }
    expect(now).toBeLessThan(100);
    expect(f.elements.map(e => (e as unknown as { textContent: string }).textContent)).toEqual(['Colliding']);
  });
  it('bounds how long an unanswered higher-priority query holds back an overlapping label', () => {
    const f = fixture(); f.names.setBodyVisible('Moon', true);
    let now = 0; vi.spyOn(performance, 'now').mockImplementation(() => now);
    const work = function* (place: Place) {
      if (place.name.startsWith('Front')) for (;;) yield;
      return { anchor: { offsetKm: new Vector3(0, 0, 1), source: 'rendered-surface' as const }, hidden: false };
    };
    const frame = () => { f.names.update(f.camera, new Map([['Moon', f.body]]), 1, 800, 800, [], () => false, undefined, work); now += 16; };
    while (now < 200) frame();
    // Within the hold the overlapping lower-priority label waits for 'Front'.
    expect(f.elements).toHaveLength(0);
    while (now < 300) frame();
    expect(f.elements.map(e => (e as unknown as { textContent: string }).textContent)).toEqual(['Colliding']);
  });
  it('does not admit a label from a line-of-sight query that a camera jump made obsolete', () => {
    const f = fixture(); f.names.selectedRef = f.names.index.places[0].ref;
    let now = 0; vi.spyOn(performance, 'now').mockImplementation(() => now);
    const camera = f.camera;
    // A ridge hides the label from any eye east of x = 1; the label stays on
    // the front hemisphere throughout.
    let chunks = 24;
    const work = function* () {
      const eye = camera.position.clone();
      for (let i = 0; i < chunks; i++) yield;
      return { anchor: { offsetKm: new Vector3(0, 0, 1), source: 'rendered-surface' as const }, hidden: eye.x > 1, eye };
    };
    const frame = () => { f.names.update(camera, new Map([['Moon', f.body]]), 1, 800, 800, [], () => false, undefined, work); now += 16; };
    const view = (x: number, z: number) => { camera.position.set(x, 0, z); camera.lookAt(0, 0, 0); camera.updateMatrixWorld(true); };
    frame(); // A cold query starts from a view that sees the label...
    view(2, 3.5); // ...and the camera jumps behind the ridge before it finishes.
    for (let i = 0; i < 6; i++) { frame(); expect(f.elements).toHaveLength(0); }
    // A query from a view that does see the label admits it.
    view(.5, 3.9);
    for (let i = 0; i < 30 && !f.names.metrics.drawn; i++) frame();
    expect(f.names.metrics.drawn).toBe(1);
    // A jump to another view that still sees the name keeps the same element
    // on screen while the query from that view runs: no flash out and back.
    const element = f.elements[0];
    chunks = 200;
    view(-.6, 3.8);
    for (let i = 0; i < 8; i++) { frame(); expect(f.names.metrics.drawn).toBe(1); }
    expect(f.elements).toEqual([element]);
    // A jump behind the ridge holds the shown name only until the query from
    // the new view answers hidden; then it leaves and stays out.
    view(2, 3.5);
    let frames = 0;
    while (f.names.metrics.drawn && frames < 10) { frame(); frames++; }
    expect(f.names.metrics.drawn).toBe(0);
    expect(frames).toBeGreaterThan(1);
    for (let i = 0; i < 6; i++) { frame(); expect(f.names.metrics.drawn).toBe(0); }
  });
  it('keeps a shown name through ordinary motion while slow line-of-sight queries run', () => {
    const f = fixture(); f.names.selectedRef = f.names.index.places[0].ref;
    let now = 0; vi.spyOn(performance, 'now').mockImplementation(() => now);
    let chunks = 24;
    const work = function* () {
      for (let i = 0; i < chunks; i++) yield;
      return { anchor: { offsetKm: new Vector3(0, 0, 1), source: 'rendered-surface' as const }, hidden: false, eye: f.camera.position.clone() };
    };
    const frame = () => { f.names.update(f.camera, new Map([['Moon', f.body]]), 1, 800, 800, [], () => false, undefined, work); now += 16; };
    for (let i = 0; i < 30 && !f.names.metrics.drawn; i++) frame();
    expect(f.names.metrics.drawn).toBe(1);
    const element = f.elements[0];
    // Each query now spans many frames, and over them the camera drifts far
    // more than the scheduler's refresh tolerance, but never in one jump.
    chunks = 400;
    const axis = new Vector3(0, 1, 0);
    for (let i = 0; i < 60; i++) {
      f.camera.position.applyAxisAngle(axis, .004); f.camera.lookAt(0, 0, 0); f.camera.updateMatrixWorld(true);
      frame();
      expect(f.names.metrics.drawn).toBe(1);
    }
    expect(f.elements).toEqual([element]);
  });
  it('cancels unfinished work when the body mesh is replaced', () => {
    const f = fixture(); f.names.selectedRef = f.names.index.places[0].ref;
    let cancelled = 0;
    const work = function* () {
      try { for (let i = 0; i < 100; i++) yield; return null; }
      finally { cancelled++; }
    };
    f.names.update(f.camera, new Map([['Moon', f.body]]), 1, 800, 800, [], () => false, undefined, work);
    const replacement = { ...f.body } as BodyMesh;
    f.names.update(f.camera, new Map([['Moon', replacement]]), 1, 800, 800, [], () => false, undefined, work);
    expect(cancelled).toBe(1);
    f.names.dispose();
    expect(cancelled).toBe(2);
  });
  it('reuses anchors while camera motion refreshes LOS and invalidates on terrain revision', () => {
    const f = fixture(); Object.assign(f.body, { hasTerrain: true, terrainRevision: 1 });
    f.names.selectedRef = f.names.index.places[0].ref;
    const rendered = vi.fn(() => ({ offsetKm: new Vector3(0, 0, .9), source: 'rendered-surface' as const }));
    f.update(false, [], rendered);
    rendered.mockClear();
    let now = 401; vi.spyOn(performance, 'now').mockImplementation(() => now);
    const los = vi.fn(() => false);
    for (let i = 0; i < 5; i++) {
      f.camera.position.x += .1; f.camera.updateMatrixWorld(true);
      f.names.update(f.camera, new Map([['Moon', f.body]]), 1, 800, 800, [], los, rendered);
      now++;
    }
    expect(los).toHaveBeenCalled();
    expect(rendered).not.toHaveBeenCalled();
    Object.assign(f.body, { terrainRevision: 2 });
    f.names.update(f.camera, new Map([['Moon', f.body]]), 1, 800, 800, [], los, rendered);
    expect(rendered).toHaveBeenCalledTimes(1);
  });
  it('preserves explicit source heights when rendered terrain is available', () => {
    const f=fixture();Object.assign(f.body,{hasTerrain:true});
    const place=f.names.index.places[0];
    if(place.feature.geometry.type!=='Point')throw new Error('Expected point');
    place.feature.geometry.coordinates.heightKm=.2;
    f.names.selectedRef=place.ref;
    const rendered=vi.fn(()=>({offsetKm:new Vector3(0,0,.9),source:'rendered-surface' as const}));
    f.update(false,[],rendered);
    expect(rendered).not.toHaveBeenCalled();
    expect(f.elements[0].dataset.anchor).toBe('source-height');
    expect(place.feature.geometry.coordinates.heightKm).toBe(.2);
  });
  it('uses supported physical terrain heights and explicitly falls back for an areoid datum', () => {
    const f = fixture(); const place = f.names.index.places[0] as Place;
    const datum = place.layer.datum;
    Object.assign(f.body, { terrainBodyFixedToGeodetic: () => ({ latDeg: 0, lonDeg: -90 }),
      sampleTerrainBodyFixed: () => ({ elevationKm: 0.1, datum }) });
    const terrain = placeAnchor(place, f.body)!;
    expect(terrain.source).toBe('terrain-sample'); expect(terrain.offsetKm.length()).toBeCloseTo(1.1);
    Object.assign(f.body, { sampleTerrainBodyFixed: () => ({ elevationKm: 0.1, datum: { ...datum, verticalDatum: 'areoid' } }) });
    const fallback = placeAnchor(place, f.body)!;
    expect(fallback.source).toBe('reference-shape'); expect(fallback.offsetKm.length()).toBeCloseTo(1);
  });
});
