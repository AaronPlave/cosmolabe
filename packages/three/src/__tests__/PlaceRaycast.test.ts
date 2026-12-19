import { describe, expect, it } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshBasicMaterial, PlaneGeometry, Ray, Raycaster, SphereGeometry, Vector3 } from 'three';
import type { BodyMesh } from '../BodyMesh.js';
import { placeRaycast } from '../geographic/PlaceRaycast.js';
import { castRenderedSurfaces, renderedSurfaceIsDrawn } from '../RenderedSurfaceQuery.js';

describe('cooperative place raycasts', () => {
  it('restarts across a rendered LOD visibility handoff', () => {
    const body = new Group() as unknown as BodyMesh;
    const globe = new Mesh(); globe.visible = false;
    const terrain = new Group(), coarse = new Group(), fine = new Group();
    const oldMesh = new Mesh(new PlaneGeometry(1, 1, 32, 32), new MeshBasicMaterial());
    oldMesh.position.z = 1.2; coarse.add(oldMesh);
    const newMesh = new Mesh(new PlaneGeometry(1, 1, 32, 32), new MeshBasicMaterial());
    newMesh.position.z = .9; fine.add(newMesh); fine.visible = false;
    terrain.add(coarse, fine); body.add(terrain);
    Object.assign(body, { mesh: globe, terrainTileGroup: terrain, getDskMeshes: () => [], body: {}, displayRadius: 1 }); body.updateMatrixWorld(true);
    const query = placeRaycast(new Ray(new Vector3(0, 0, 4), new Vector3(0, 0, -1)), 10, [body], 1);
    for (let i = 0; i < 5; i++) expect(query.next().done).toBe(false);
    coarse.visible = false; fine.visible = true;
    let step = query.next(); while (!step.done) step = query.next();
    expect(step.value?.object).toBe(newMesh);
    expect(step.value?.distance).toBeCloseTo(3.1, 9);
  });
  it('keeps the query pose while a body moves and rotates between chunks', () => {
    const body = new Group() as unknown as BodyMesh;
    const globe = new Mesh(new SphereGeometry(1, 16, 8), new MeshBasicMaterial());
    const terrain = new Group();
    const near = new Mesh(new BoxGeometry(.3, .3, .1), new MeshBasicMaterial());
    near.position.z = 1.2; terrain.add(near);
    Object.assign(body, { mesh: globe, terrainTileGroup: terrain, getDskMeshes: () => [], body: {}, displayRadius: 1 });
    body.add(globe, terrain); body.updateMatrixWorld(true);
    const ray = new Ray(new Vector3(0, 0, 4), new Vector3(0, 0, -1));
    const expected = new Raycaster(ray.origin, ray.direction).intersectObjects([globe, near])[0];
    const query = placeRaycast(ray, 10, [body], 1);
    expect(query.next().done).toBe(false);
    body.position.x = 10;
    globe.quaternion.setFromAxisAngle(new Vector3(0, 1, 0), .5);
    terrain.quaternion.copy(globe.quaternion); body.updateMatrixWorld(true);
    let step = query.next(); while (!step.done) step = query.next();
    expect(step.value?.point.distanceTo(expected.point)).toBeLessThan(1e-9);
    expect(step.value?.distance).toBeCloseTo(expected.distance, 9);
  });
  it('matches rendered nearest hits across transforms and hidden LODs without calling mesh.raycast', () => {
    const body = new Group() as unknown as BodyMesh;
    const globe = new Mesh(new SphereGeometry(1, 64, 32), new MeshBasicMaterial());
    const terrain = new Group();
    const near = new Mesh(new BoxGeometry(.3, .3, .1), new MeshBasicMaterial());
    near.position.z = 1.2; terrain.add(near);
    const hidden = near.clone(); hidden.position.z = 1.5; hidden.visible = false; terrain.add(hidden);
    Object.assign(body, { mesh: globe, terrainTileGroup: terrain, getDskMeshes: () => [], body: {}, displayRadius: 1 });
    const otherLayer = near.clone(); otherLayer.position.z = 1.6; otherLayer.layers.set(2); terrain.add(otherLayer);
    body.add(globe, terrain); body.position.set(5, 6, 7); body.scale.set(2, 3, 4); body.updateMatrixWorld(true);
    const ray = new Ray(new Vector3(5, 6, 20), new Vector3(0, 0, -1));
    const expected = new Raycaster(ray.origin, ray.direction).intersectObjects([globe, near])[0];
    near.raycast = () => { throw new Error('synchronous raycast'); };
    const query = placeRaycast(ray, 20, [body], 1); let step = query.next(), chunks = 0;
    while (!step.done) { chunks++; step = query.next(); }
    expect(chunks).toBeGreaterThan(2);
    expect(step.value?.distance).toBeCloseTo(expected.distance, 9);
    expect(step.value?.point.distanceTo(expected.point)).toBeLessThan(1e-9);
    const miss = placeRaycast(ray, 1, [body], 1); let next = miss.next(); while (!next.done) next = miss.next();
    expect(next.value).toBeNull();
  });
  it('treats a tile removed from its tile group as not drawn, even though it stays visible', () => {
    const body = new Group(), terrain = new Group(), tile = new Group(), mesh = new Mesh();
    tile.add(mesh); terrain.add(tile); body.add(terrain);
    expect(renderedSurfaceIsDrawn(mesh, body)).toBe(true);
    terrain.remove(tile);
    expect(mesh.visible && tile.visible).toBe(true);
    expect(renderedSurfaceIsDrawn(mesh, body)).toBe(false);
    terrain.add(tile); terrain.visible = false;
    expect(renderedSurfaceIsDrawn(mesh, body)).toBe(false);
  });
  it('finds a tile that replaced a queued sibling under the same parent, with the child count unchanged', () => {
    const body = new Group() as unknown as BodyMesh;
    const globe = new Mesh(); globe.visible = false;
    const terrain = new Group(), parent = new Group();
    const tile = (z: number) => {
      const mesh = new Mesh(new PlaneGeometry(1, 1, 8, 8), new MeshBasicMaterial());
      mesh.position.z = z; return mesh;
    };
    const queued = tile(-50); // off the ray's reach: a miss if it were scanned
    parent.add(queued); terrain.add(parent); body.add(terrain);
    Object.assign(body, { mesh: globe, terrainTileGroup: terrain, getDskMeshes: () => [], body: {}, displayRadius: 1 });
    body.updateMatrixWorld(true);
    // Note when the scan has visited the parent and queued its child.
    const children = parent.children; let visited = false;
    Object.defineProperty(parent, 'children', { get: () => { visited = true; return children; } });
    visited = false;
    const query = placeRaycast(new Ray(new Vector3(0, 0, 4), new Vector3(0, 0, -1)), 10, [body], 1);
    while (!visited) expect(query.next().done).toBe(false);
    // A REPLACE swaps the queued child for a drawn tile on the ray.
    const replacement = tile(1.2);
    parent.remove(queued); parent.add(replacement); body.updateMatrixWorld(true);
    expect(parent.children.length).toBe(1);
    let step = query.next(); while (!step.done) step = query.next();
    expect(step.value?.object).toBe(replacement);
    expect(step.value?.distance).toBeCloseTo(2.8, 9);
  });

  it('uses the shared rendered-surface targets: no DSK placeholder globe, no unreachable terrain', () => {
    const material = new MeshBasicMaterial();
    const make = (geometryType: string | undefined, x: number) => {
      const body = new Group() as unknown as BodyMesh;
      const globe = new Mesh(new SphereGeometry(1, 16, 8), material);
      const terrain = new Group();
      const tile = new Mesh(new BoxGeometry(.3, .3, .1), material); tile.position.z = 1.2; terrain.add(tile);
      Object.assign(body, { mesh: globe, terrainTileGroup: terrain, getDskMeshes: () => [], getSurfaceOverlays: () => [],
        body: { geometryType }, displayRadius: 1 });
      body.add(globe, terrain); body.position.x = x; body.updateMatrixWorld(true);
      return { body, terrain };
    };
    const settle = (ray: Ray, bodies: BodyMesh[]) => {
      const query = placeRaycast(ray, 1000, bodies, 1); let step = query.next();
      while (!step.done) step = query.next();
      return step.value;
    };
    const ray = new Ray(new Vector3(0, 0, 4), new Vector3(0, 0, -1));
    const raycaster = new Raycaster(ray.origin, ray.direction);
    // A DSK body whose measured shape is missing: its display sphere neither
    // certifies nor occludes a surface point, in either query.
    const dsk = make('Dsk', 0);
    dsk.terrain.visible = false;
    expect(settle(ray, [dsk.body])).toBeNull();
    expect(castRenderedSurfaces(raycaster, [dsk.body], 1)).toBeNull();
    // A far body's terrain is outside the broad phase, so its tiles are never visited.
    const near = make(undefined, 0), far = make(undefined, 1000);
    let farVisits = 0;
    const farChildren = far.terrain.children;
    Object.defineProperty(far.terrain, 'children', { get: () => { farVisits++; return farChildren; } });
    farVisits = 0;
    const hit = settle(ray, [near.body, far.body]);
    const shared = castRenderedSurfaces(raycaster, [near.body, far.body], 1);
    expect(farVisits).toBe(0);
    expect(hit?.distance).toBeCloseTo(shared!.distance, 9);
    expect(hit?.body).toBe(shared!.bm);
  });
});
