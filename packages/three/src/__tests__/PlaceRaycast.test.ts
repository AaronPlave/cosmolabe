import { describe, expect, it } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshBasicMaterial, PlaneGeometry, Ray, Raycaster, SphereGeometry, Vector3 } from 'three';
import type { BodyMesh } from '../BodyMesh.js';
import { placeMeshIsVisible, placeRaycast } from '../geographic/PlaceRaycast.js';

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
    Object.assign(body, { mesh: globe, terrainTileGroup: terrain, getDskMeshes: () => [] }); body.updateMatrixWorld(true);
    const query = placeRaycast(new Ray(new Vector3(0, 0, 4), new Vector3(0, 0, -1)), 10, [body]);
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
    Object.assign(body, { mesh: globe, terrainTileGroup: terrain, getDskMeshes: () => [] });
    body.add(globe, terrain); body.updateMatrixWorld(true);
    const ray = new Ray(new Vector3(0, 0, 4), new Vector3(0, 0, -1));
    const expected = new Raycaster(ray.origin, ray.direction).intersectObjects([globe, near])[0];
    const query = placeRaycast(ray, 10, [body]);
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
    Object.assign(body, { mesh: globe, terrainTileGroup: terrain, getDskMeshes: () => [] });
    const otherLayer = near.clone(); otherLayer.position.z = 1.6; otherLayer.layers.set(2); terrain.add(otherLayer);
    body.add(globe, terrain); body.position.set(5, 6, 7); body.scale.set(2, 3, 4); body.updateMatrixWorld(true);
    const ray = new Ray(new Vector3(5, 6, 20), new Vector3(0, 0, -1));
    const expected = new Raycaster(ray.origin, ray.direction).intersectObjects([globe, near])[0];
    near.raycast = () => { throw new Error('synchronous raycast'); };
    const query = placeRaycast(ray, 20, [body]); let step = query.next(), chunks = 0;
    while (!step.done) { chunks++; step = query.next(); }
    expect(chunks).toBeGreaterThan(2);
    expect(step.value?.distance).toBeCloseTo(expected.distance, 9);
    expect(step.value?.point.distanceTo(expected.point)).toBeLessThan(1e-9);
    const miss = placeRaycast(ray, 1, [body]); let next = miss.next(); while (!next.done) next = miss.next();
    expect(next.value).toBeNull();
  });
  it('treats a tile removed from its tile group as not drawn, even though it stays visible', () => {
    const body = new Group(), terrain = new Group(), tile = new Group(), mesh = new Mesh();
    tile.add(mesh); terrain.add(tile); body.add(terrain);
    expect(placeMeshIsVisible(mesh, body)).toBe(true);
    terrain.remove(tile);
    expect(mesh.visible && tile.visible).toBe(true);
    expect(placeMeshIsVisible(mesh, body)).toBe(false);
    terrain.add(tile); terrain.visible = false;
    expect(placeMeshIsVisible(mesh, body)).toBe(false);
  });
});
