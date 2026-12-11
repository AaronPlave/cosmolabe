import { bodySurfaceCoordinates } from '@cosmolabe/core';
import { applyGraticuleToScene, makeGraticuleUniforms } from '../GraticuleShader.js';
import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { CubeImageryLayer, buildRadiusGrid, cubeBlockInsideBounds, cubeBlockOverlapsBounds, isDrawnCubeImagerySource, radiusGridRange } from '../CubeImageryLayer.js';
import { describeImageryLayers } from '../ImageryLayers.js';
import { SurfaceAppearance, DEFAULT_SURFACE_APPEARANCE } from '../SurfaceAppearance.js';
import { injectAerialPerspectiveIntoShader } from '../AerialPerspective.js';
import { injectShadowIntoShader, makeShadowUniforms } from '../EclipseShadow.js';
import { cubeFaceToDirection, cubeTileId, type CubeFace } from '../surface/CubeSphere.js';
import { directionToTexel, imageryTileRect, type CubeImageryManifest, type ImageryAddress } from '../surface/CubeImagery.js';

const R = 1737.4e3; // metres, like the tile set
const faces: CubeFace[] = ['px', 'nx', 'py', 'ny', 'pz', 'nz'];
const southPole = [0, 0, -1] as const;

/** All faces to level 1, then every tile to `deep` under the level-3 tile holding the south-pole corner. */
function manifest(deep = 9): CubeImageryManifest {
  const tiles: string[] = [];
  for (const face of faces) for (let level = 0; level <= 1; level++) for (let x = 0; x < 2 ** level; x++) for (let y = 0; y < 2 ** level; y++) tiles.push(cubeTileId({ face, level, x, y }));
  const root = directionToTexel(southPole, 3, 256, 4).address;
  for (let level = 2; level <= deep; level++) {
    const shift = level - 3;
    const k = 2 ** Math.max(0, shift);
    const x0 = shift >= 0 ? root.x * k : root.x >> -shift, y0 = shift >= 0 ? root.y * k : root.y >> -shift;
    for (let x = x0; x < x0 + k; x++) for (let y = y0; y < y0 + k; y++) tiles.push(cubeTileId({ face: 'nz', level, x, y }));
  }
  return { format: 'cosmolabe-cube-imagery-1', source: { id: 'test', kind: 'imagery', version: 'v1' }, bodyId: 'Moon',
    registration: { crsId: 'cosmolabe:cube-gnomonic-1/IAU_MOON', pixelConvention: 'corner', registrationErrorKm: 0, resampling: 'test', footprint: 'test' },
    tileSize: 256, gutter: 4, encoding: 'png', colorSpace: 'srgb', minLevel: 0, maxLevel: deep, uri: 'tiles/{face}/{level}/{x}/{y}.png', tiles };
}

/** A geometry tile like the cube product's: a lattice relative to its centre, the centre as the mesh translation. */
function geometryTile(a: ImageryAddress, n = 17): { scene: THREE.Group; mesh: THREE.Mesh } {
  const { u0, v0, size } = imageryTileRect(a);
  const abs: number[][] = [];
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) abs.push([...cubeFaceToDirection(a.face, u0 + size * i / (n - 1), v0 + size * j / (n - 1))].map(c => c * R));
  const centre = [0, 1, 2].map(c => abs.reduce((s, p) => s + p[c], 0) / abs.length);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(abs.flatMap(p => p.map((c, k) => c - centre[k]))), 3));
  geometry.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(abs.flatMap(p => p.map(c => c / R))), 3));
  const index: number[] = [];
  for (let j = 0; j + 1 < n; j++) for (let i = 0; i + 1 < n; i++) { const k = j * n + i; index.push(k, k + 1, k + n + 1, k, k + n + 1, k + n); }
  geometry.setIndex(index);
  const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial());
  mesh.position.set(centre[0], centre[1], centre[2]);
  const scene = new THREE.Group();
  scene.add(mesh);
  return { scene, mesh };
}

/** A loader whose requests resolve or fail only when the test says so. */
function controlledLoader(key: (url: string, tileId: string) => string = (_url, tileId) => tileId) {
  const pending = new Map<string, { resolve: () => void; reject: (e: Error) => void }>();
  const aborted: string[] = [];
  const loadTexture = (url: string, signal: AbortSignal) => new Promise<{ texture: THREE.Texture; bytes: number; downloadBytes: number }>((resolve, reject) => {
    const id = key(url, /tiles\/(.*)\.png$/.exec(url)![1]);
    signal.addEventListener('abort', () => { aborted.push(id); pending.delete(id); reject(new DOMException('Aborted', 'AbortError')); });
    pending.set(id, {
      resolve: () => { pending.delete(id); const t = new THREE.Texture(); t.name = id; resolve({ texture: t, bytes: 264 * 264 * 4 * 4 / 3, downloadBytes: 1000 }); },
      reject: (e) => { pending.delete(id); reject(e); },
    });
  });
  const settle = async (predicate: (id: string) => boolean = () => true, fail = false) => {
    for (const [id, p] of [...pending]) if (predicate(id)) { if (fail) p.reject(new Error('HTTP 503')); else p.resolve(); }
    await new Promise(r => setTimeout(r, 0));
  };
  return { loadTexture, pending, aborted, settle };
}

function camera(altitudeM: number): THREE.PerspectiveCamera {
  const c = new THREE.PerspectiveCamera(60, 1.6, 1, 1e8);
  c.position.set(0, 0, -(R + altitudeM));
  c.up.set(0, 1, 0);
  c.lookAt(0, 0, 0);
  c.updateMatrixWorld();
  return c;
}

async function setup(options: Partial<ConstructorParameters<typeof CubeImageryLayer>[0]> = {}, configure: (mesh: THREE.Mesh) => void = () => {}, loader = controlledLoader()) {
  const layer = new CubeImageryLayer({ url: 'http://test/imagery.json', ...options }, { fetchManifest: async () => manifest(), loadTexture: loader.loadTexture });
  await layer.ready;
  const tileSet = new THREE.Group(); // tile-set frame = world here
  const address = directionToTexel(southPole, 3, 256, 4).address; // a coarse geometry tile at the pole
  const { scene, mesh } = geometryTile(address);
  tileSet.add(scene);
  configure(mesh);
  layer.addTile(scene, scene, address);
  const pixelAngle = 2 * Math.tan(Math.PI / 6) / 800;
  const tick = (cam: THREE.Camera, frames = 1) => { for (let i = 0; i < frames; i++) layer.update(cam, tileSet.matrixWorld, pixelAngle, null); };
  return { layer, loader, scene, mesh, address, tick, tileSet };
}

async function drain(s: Awaited<ReturnType<typeof setup>>, cam = camera(5000), limit = 40) {
  for(let i=0;i<limit;i++) { s.tick(cam); await s.loader.settle(); }
  s.tick(cam);
}
function compile(material: THREE.Material) {
  type ShaderUniforms = Record<string, { value: unknown }> & {
    cubeLayers: { value: Array<{ asIs: number; enabled: number; opacity: number; nearest: number }> };
  };
  const shader = { ...THREE.ShaderLib.standard, uniforms: {} as ShaderUniforms };
  material.onBeforeCompile(shader as never, undefined as never); return shader;
}

describe('CubeImageryLayer paged imagery', () => {
  it('reports product declarations only after its manifest loads, independently of texture residency', async () => {
    const loader = controlledLoader();
    let finish!: (m: CubeImageryManifest) => void;
    const layer = new CubeImageryLayer({ url: 'http://test/imagery.json' }, {
      fetchManifest: () => new Promise(resolve => { finish = resolve; }), loadTexture: loader.loadTexture,
    });
    expect(layer.productMetadata).toBeNull();
    finish(manifest(1));
    await layer.ready;
    expect(layer.productMetadata).toEqual({ source: manifest(1).source, registration: manifest(1).registration, minLevel: 0, maxLevel: 1 });
    expect(layer.stats.textures).toBe(0);
    layer.productMetadata!.source.id = 'changed copy';
    expect(layer.productMetadata!.source.id).toBe('test');
    layer.dispose();
  });

  it('separates a failed mandatory manifest from texture request failures', async () => {
    const layer = new CubeImageryLayer({ url: 'http://test/missing.json' }, {
      fetchManifest: async () => { throw new Error('HTTP 404'); }, loadTexture: controlledLoader().loadTexture,
    });
    await expect(layer.ready).rejects.toThrow('HTTP 404');
    expect(layer.productMetadata).toBeNull();
    expect(layer.stats).toMatchObject({ ready: false, manifestFailed: true, textures: 0, failures: 0 });
    layer.dispose();
  });

  it('loads an alternate native basemap independently after the default manifest fails', async () => {
    const fetchManifest = vi.fn(async (url: string) => {
      if (url.includes('/photo/')) throw new Error('HTTP 503');
      return manifest(1);
    });
    const config = { url: 'http://test/photo/imagery.json', independentNativeSources: true, layers: [
      { type: 'cube' as const, id: 'photo', url: 'http://test/photo/imagery.json' },
      { type: 'cube' as const, id: 'albedo', url: 'http://test/albedo/imagery.json', opacity: 0 },
    ] };
    const layer = new CubeImageryLayer(config, { fetchManifest, loadTexture: controlledLoader().loadTexture, bodyId: 'Moon' });
    await layer.ready;
    expect(fetchManifest.mock.calls.map(([url]) => url)).toEqual([config.url]);
    expect(layer.imageryLayers[0].status).toBe('failed');
    layer.setLayerOpacity('photo', 0);
    layer.setLayerOpacity('albedo', 1);
    await vi.waitFor(() => expect(layer.stats.ready).toBe(true));
    expect(layer.imageryLayers[1].setupError).toBeNull();
    layer.dispose();
  });

  it('accepts only audited legacy lunar imagery in the declared DE421 terrain frame', async () => {
    const m = manifest(1), loader = controlledLoader();
    const unknown = new CubeImageryLayer({ url: 'http://test/imagery.json' }, { frame: 'MOON_ME_DE421', fetchManifest: async () => m, loadTexture: loader.loadTexture });
    await expect(unknown.ready).rejects.toThrow(/does not match terrain frame/); unknown.dispose();
    m.source.version = 'cube-imagery-composite-3f34a19541af7710';
    const audited = new CubeImageryLayer({ url: 'http://test/imagery.json' }, { frame: 'MOON_ME_DE421', fetchManifest: async () => m, loadTexture: loader.loadTexture });
    await audited.ready;
    expect(m.registration.crsId).toBe('cosmolabe:cube-gnomonic-1/IAU_MOON');
    audited.dispose();
  });

  it.each([false, true])('composites audited legacy and corrected DE421 sources (corrected base: %s)', async correctedBase => {
    const legacy = manifest(1), corrected = manifest(1), loader = controlledLoader();
    legacy.source.version = 'cube-imagery-composite-3f34a19541af7710';
    corrected.source.version = 'corrected-v2';
    corrected.registration.crsId = 'cosmolabe:cube-gnomonic-1/MOON_ME_DE421';
    const inputs = correctedBase ? [corrected, legacy] : [legacy, corrected];
    const before = JSON.stringify(inputs);
    const layer = new CubeImageryLayer({ url: 'http://base/a.json', layers: [
      { type: 'cube', url: 'http://base/a.json' }, { type: 'cube', url: 'http://overlay/a.json' },
    ] }, { frame: 'MOON_ME_DE421', fetchManifest: async url => inputs[url.includes('base') ? 0 : 1], loadTexture: loader.loadTexture });
    await layer.ready;
    expect((layer as any).sources.every((source: any) => source.manifest && !source.setupFailed)).toBe(true);
    expect(JSON.stringify(inputs)).toBe(before);
    layer.dispose();
  });

  it('rejects unknown legacy revisions beside corrected imagery even without a terrain frame', async () => {
    const base = manifest(1), overlay = manifest(1), loader = controlledLoader();
    base.registration.crsId = 'cosmolabe:cube-gnomonic-1/MOON_ME_DE421';
    const layer = new CubeImageryLayer({ url: 'http://base/a.json', layers: [
      { type: 'cube', url: 'http://base/a.json' }, { type: 'cube', url: 'http://overlay/a.json' },
    ] }, { fetchManifest: async url => url.includes('base') ? base : overlay, loadTexture: loader.loadTexture });
    await layer.ready;
    expect((layer as any).sources[1].setupFailed).toBe(true);
    layer.dispose();
  });

  it('settles sibling loading beside an opaque upper footprint without hidden-page churn', async () => {
    const address=directionToTexel(southPole,3,256,4).address,neighbour={...address,x:address.x+1},m=manifest(5);
    for(let L=2;L<=5;L++){const k=2**Math.max(0,L-3),x0=L<3?neighbour.x>>1:neighbour.x*k,y0=L<3?neighbour.y>>1:neighbour.y*k;for(let x=x0;x<x0+k;x++)for(let y=y0;y<y0+k;y++)m.tiles.push(cubeTileId({...neighbour,level:L,x,y}));}
    m.tiles=[...new Set(m.tiles)];const loader=controlledLoader(),layer=new CubeImageryLayer({url:'http://test/imagery.json',residentLevel:0,maxLevel:5,maxScreenTexelError:.0001,maxTextureBytes:264*264*4*4/3*30},{fetchManifest:async()=>m,loadTexture:loader.loadTexture});await layer.ready;
    const tileSet=new THREE.Group(),{scene,mesh}=geometryTile(address);tileSet.add(scene);layer.addTile(scene,scene,address);
    const tick=(cam:THREE.Camera,frames=1)=>{for(let i=0;i<frames;i++)layer.update(cam,tileSet.matrixWorld,.001,null);};
    const s={layer,loader,scene,mesh,address,tick,tileSet};
    const other = geometryTile(neighbour);s.tileSet.add(other.scene);s.layer.addTile(other.scene, other.scene, neighbour);
    // An opaque upper product covers one sibling region. Partial/unknown
    // alpha is tested separately; this oracle models only a proven cover.
    vi.spyOn(s.layer as any, 'coveredByUpperSource').mockImplementation((...args: unknown[]) => {
      const a=args[0] as ImageryAddress;
      return a.face===s.address.face && a.level>=3 && Math.floor(a.x/2**(a.level-3))===s.address.x;
    });
    const requests=vi.spyOn(s.layer as any,'request');
    await drain(s,camera(500000),100);
    const hiddenIds=requests.mock.calls.map(call=>String(call[0]).split(':')[1]).map(id=>id.split('/')).filter(([face,L,x])=>face===s.address.face && Number(L)>=3 && Math.floor(Number(x)/2**(Number(L)-3))===s.address.x);
    expect(hiddenIds).toEqual([]);
    const before=s.layer.stats;
    await drain(s,camera(500000),60);
    expect(s.layer.stats.requests).toBe(before.requests);
    expect(s.layer.stats.evicted).toBe(before.evicted);
    expect(s.loader.pending.size).toBe(0);
    expect(s.layer.stats.baseUncoveredBlocks).toBe(0);s.layer.dispose();
  });

  it('isolates addresses when tiles share a material, including tile replacement', async () => {
    const s = await setup();
    const original = s.mesh.material as THREE.Material;
    const first = compile(original);
    const firstAddress = [...first.uniforms.cubeGeometryAddress.value as Int32Array];
    const firstBasis = (first.uniforms.cubeImageryToBody.value as THREE.Matrix3).clone();
    const otherAddress = { ...s.address, x: s.address.x - 1 };
    const other = geometryTile(otherAddress);
    other.mesh.material = original;
    s.tileSet.add(other.scene); s.layer.addTile(other.scene, other.scene, otherAddress);
    await drain(s);
    const second = compile(other.mesh.material as THREE.Material);
    expect([...first.uniforms.cubeGeometryAddress.value as Int32Array]).toEqual(firstAddress);
    expect((first.uniforms.cubeImageryToBody.value as THREE.Matrix3).equals(firstBasis)).toBe(true);
    expect([...second.uniforms.cubeGeometryAddress.value as Int32Array]).toEqual([otherAddress.level, otherAddress.x, otherAddress.y]);
    expect(second.uniforms.cubeGeometryAddress).not.toBe(first.uniforms.cubeGeometryAddress);
    expect((other.mesh.material as THREE.Material).customProgramCacheKey()).toBe(original.customProgramCacheKey());
    const isolated = other.mesh.material as THREE.Material, disposed = vi.fn();
    isolated.addEventListener('dispose', disposed);
    s.layer.removeTile(other.scene); s.tileSet.remove(other.scene);
    expect(other.mesh.material).toBe(original); expect(disposed).toHaveBeenCalledOnce();
    const replacement = geometryTile(otherAddress); replacement.mesh.material = original;
    s.tileSet.add(replacement.scene); s.layer.addTile(replacement.scene, replacement.scene, otherAddress);
    await drain(s);
    expect([...compile(replacement.mesh.material as THREE.Material).uniforms.cubeGeometryAddress.value as Int32Array]).toEqual([otherAddress.level, otherAddress.x, otherAddress.y]);
    expect([...first.uniforms.cubeGeometryAddress.value as Int32Array]).toEqual(firstAddress);
    s.layer.dispose();
  });

  it('refines drawn geometry beyond the streaming camera depth slab', async () => {
    const s = await setup();
    const cam = camera(5000);
    // Streaming depth planes are numerical traversal limits, not the actual
    // render camera's reach. Terrain selected by other coverage views remains
    // visible outside this slab and still needs native imagery.
    cam.far = 1000; cam.updateProjectionMatrix();
    await drain(s, cam);
    expect(s.layer.stats.maxDisplayedLevel).toBeGreaterThan(1);
    expect(s.layer.stats.fallbackBlocks).toBe(0);
    s.layer.dispose();
  });

  it('does not rescan the immutable native inventory during camera movement or tile requests', async () => {
    const s = await setup();
    const scan = vi.spyOn(s.layer.manifest!.tiles, 'filter');
    for (const altitude of [5000, 2500, 10000, 500]) {
      s.tick(camera(altitude)); await s.loader.settle();
    }
    expect(scan).not.toHaveBeenCalled();
    scan.mockRestore(); s.layer.dispose();
  });
  it('reports source-specific failures without attributing an overlay outage to the base',async()=>{
    const layers=['base','overlay'].map(id=>({type:'cube' as const,id,url:`http://${id}/imagery.json`}));
    const l=new CubeImageryLayer({url:layers[0].url,layers,residentLevel:0,maxLevel:1},{fetchManifest:async()=>manifest(1),loadTexture:async url=>{
      if(url.includes('//overlay/')&&/\/tiles\/[^/]+\/1\//.test(url))throw Error('overlay detail unavailable');return {texture:new THREE.Texture(),bytes:4,downloadBytes:4};
    }});
    await l.ready;const a=directionToTexel(southPole,3,256,4).address,{scene}=geometryTile(a),parent=new THREE.Group();parent.add(scene);l.addTile(scene,scene,a);
    for(let i=0;i<8;i++){l.update(camera(5000),parent.matrixWorld,.001,null);await new Promise(r=>setTimeout(r,0));}
    expect(l.imageryLayers[0].view?.degradedTiles).toBe(0);expect(l.imageryLayers[0].view?.missingTiles).toBe(0);
    expect(l.imageryLayers[1].view?.degradedTiles).toBeGreaterThan(0);expect(l.imageryLayers[1].view?.missingTiles).toBeGreaterThan(0);expect(l.stats.baseUncoveredBlocks).toBe(0);l.dispose();
  });
  it('binds a valid integer page table before the first imagery update',async()=>{
    const s=await setup();const shader=compile(s.mesh.material as THREE.Material);
    const table=shader.uniforms.cubePageTable.value as THREE.DataTexture;
    expect(table.isDataTexture).toBe(true);expect(table.format).toBe(THREE.RGBAIntegerFormat);
    expect(table.type).toBe(THREE.IntType);expect([...(table.image.data as Int32Array)]).toEqual([-1,-1,-1,-1]);s.layer.dispose();
  });
  it('bounds persistent tile failures and recovers only after explicit retry',async()=>{
    const s=await setup({maxLevel:0,residentLevel:0,retryFailedMs:0});
    for(let i=0;i<12;i++){s.tick(camera(5000));await s.loader.settle(()=>true,true);}
    expect(s.layer.stats.requests).toBe(24);
    expect(s.loader.pending.size).toBe(0);
    expect(s.layer.stats.baseUncoveredBlocks).toBeGreaterThan(0);
    s.layer.retryFailed();s.tick(camera(5000));await s.loader.settle();s.tick(camera(5000));
    expect(s.layer.stats.requests).toBe(30);expect(s.layer.stats.baseUncoveredBlocks).toBe(0);s.layer.dispose();
  });
  it('loads a product native floor above zero without requesting invented overview files',async()=>{
    const loader=controlledLoader(),m={...manifest(2),minLevel:2,maxLevel:2,tiles:faces.flatMap(face=>Array.from({length:16},(_,i)=>cubeTileId({face,level:2,x:i%4,y:Math.floor(i/4)})))};
    const l=new CubeImageryLayer({url:'http://test/imagery.json',residentLevel:0},{fetchManifest:async()=>m,loadTexture:loader.loadTexture});
    await l.ready;const a=directionToTexel(southPole,3,256,4).address,{scene}=geometryTile(a),parent=new THREE.Group();parent.add(scene);l.addTile(scene,scene,a);
    const requested:string[]=[];
    for(let i=0;i<10;i++){l.update(camera(8e6),parent.matrixWorld,.001,null);requested.push(...loader.pending.keys());await loader.settle();}
    expect(requested.length).toBeGreaterThan(0);expect(requested.every(id=>Number(id.split('/')[1])===2)).toBe(true);
    expect(l.stats.baseUncoveredBlocks).toBe(0);expect(l.sampleAt(southPole)[0].level).toBe(2);l.dispose();
  });
  it('refines on original meshes with no imagery geometry, material clones or physical buffer changes', async () => {
    const s=await setup({residentLevel:0});
    const {geometry,material}=s.mesh, physical=['position','normal'].map(n=>geometry.getAttribute(n).array), index=geometry.index!.array;
    await drain(s);
    expect(s.layer.stats.maxDisplayedLevel).toBeGreaterThan(3);
    expect(s.mesh.geometry).toBe(geometry); expect(s.mesh.material).toBe(material);
    expect(['position','normal'].map(n=>geometry.getAttribute(n).array)).toEqual(physical);
    expect(geometry.index!.array).toBe(index);
    expect(s.scene.children).toEqual([s.mesh]); expect(s.mesh.visible).toBe(true);
    expect(s.layer.stats.extraDraws).toBe(0); expect(s.layer.stats.blockGeometryBytes).toBe(0);
    expect(s.layer.stats.blockBuildMs).toBe(0); expect(s.layer.stats.splitTiles).toBe(0);
    expect(isDrawnCubeImagerySource(s.mesh)).toBe(false);
    const shader=compile(material as THREE.Material);
    expect(shader.fragmentShader).toContain('sampler2DArray cubePages');
    expect(shader.fragmentShader).toContain('cubePageFind');
    expect(shader.fragmentShader).toContain('textureGrad');
    s.layer.dispose();
  });
  it('retains committed imagery through delayed responses, rapid reversal and terrain replacement', async () => {
    const s=await setup({residentLevel:0}); await drain(s);
    const before=s.layer.sampleAt(southPole), requests=s.layer.stats.requests;
    for(let i=0;i<16;i++)s.tick(camera(i%2?6000:5000));
    expect(s.layer.sampleAt(southPole).map(x=>x.level)).toEqual(before.map(x=>x.level));
    s.layer.removeTile(s.scene); s.layer.addTile(s.scene,s.scene,s.address); s.tick(camera(5000));
    expect(s.layer.sampleAt(southPole).map(x=>x.level)).toEqual(before.map(x=>x.level));
    expect(s.layer.stats.requests-requests).toBeLessThanOrEqual(8);
    expect(compile(s.mesh.material as THREE.Material).vertexShader.match(/attribute vec3 cubeImageryUvw;/g)).toHaveLength(1);
    s.layer.dispose();
  });
  it('keeps compiled uniform objects live through pool resizing and material reuse',async()=>{
    const s=await setup({residentLevel:0});await drain(s);
    const shader=compile(s.mesh.material as THREE.Material),table=shader.uniforms.cubePageTable;
    s.layer.setOptions({maxTextureBytes:32*2**20});await drain(s);
    const current=compile(s.mesh.material as THREE.Material);
    expect(current.uniforms.cubePageTable).toBe(table);
    s.layer.removeTile(s.scene);s.layer.addTile(s.scene,s.scene,s.address);s.tick(camera(5000));
    expect(compile(s.mesh.material as THREE.Material).uniforms.cubePageTable).toBe(table);s.layer.dispose();
  });
  it('defers refinement under constrained memory without evicting the displayed cover', async () => {
    const s=await setup({residentLevel:0,maxTextureBytes:6*264*264*4*4/3,maxConcurrentRequests:2});
    // Four independently owned terrain patches straddle the pole, so the image
    // cover cannot collapse to a single narrow visible descendant.
    for (const x of [3,4]) for (const y of [3,4]) {
      const a={face:'nz' as const,level:3,x,y};if(x===s.address.x&&y===s.address.y)continue;
      const {scene}=geometryTile(a);s.tileSet.add(scene);s.layer.addTile(scene,scene,a);
    }
    await drain(s);const before=s.layer.sampleAt(southPole);
    const state=s.layer.stats;
    expect(state.budgetLimited).toBe(true);
    expect(state.baseUncoveredBlocks).toBe(0);
    expect(state.textures+state.inFlight).toBeLessThanOrEqual(10);
    for(let i=0;i<40;i++){s.tick(camera(i%2?5100:5000));await s.loader.settle();}
    expect(s.layer.sampleAt(southPole).map(x=>x.level)).toEqual(before.map(x=>x.level));
    expect(s.layer.stats.evicted).toBe(state.evicted);
    s.layer.dispose();
  });

  it('keeps an evictable page if releasing it cannot fund the complete sibling group', async () => {
    const s = await setup({ residentLevel: 0, maxTextureBytes: 6 * 264 * 264 * 4 * 4 / 3 });
    const layer = s.layer as unknown as { schedule(groups: string[][], protectedIds: Set<string>): { blockedSources: Set<number> } };
    const resident = ['0:nz/1/0/0', '0:nz/1/1/0', '0:nz/1/0/1'];
    await s.loader.settle();
    layer.schedule(resident.map(id => [id]), new Set());
    await s.loader.settle();
    const before = s.layer.stats;
    const replacement = ['0:px/1/0/0', '0:px/1/1/0', '0:px/1/0/1', '0:px/1/1/1'];
    expect(layer.schedule([replacement], new Set(resident.slice(1))).blockedSources).toEqual(new Set([0]));
    expect(s.layer.stats).toMatchObject({ requests: before.requests, evicted: before.evicted, textures: before.textures });
    s.layer.dispose();
  });
  it('reports page pressure for the blocked layer and reclaims pages when it is removed', async () => {
    const s = await setup({ residentLevel: 0, maxLevel: 1, maxTextureBytes: 7 * 264 * 264 * 4 * 4 / 3 },
      undefined, controlledLoader(url => url));
    const { layer } = s;
    for (const x of [3, 4]) for (const y of [3, 4]) {
      const address = { face: 'nz' as const, level: 3, x, y };
      if (x === s.address.x && y === s.address.y) continue;
      const { scene } = geometryTile(address);
      s.tileSet.add(scene);
      layer.addTile(scene, scene, address);
    }
    await drain(s);
    expect(layer.imageryLayers[0].view?.cacheFull).toBe(false);
    const config = { id: 'runtime', type: 'cube' as const, url: 'http://overlay/imagery.json', opacity: 0.5 };
    const [info] = describeImageryLayers([config], R / 1000);
    await layer.addLayer(config, { ...info, role: 'overlay', optional: true, runtime: { provider: null, product: config.id, license: null } }, undefined);
    await drain(s);
    expect(layer.imageryLayers.map(layer => layer.view?.cacheFull)).toEqual([false, true]);
    const resident = layer.stats.textures;
    expect(layer.removeLayer(config.id)).toBe(true);
    await drain(s);
    expect(layer.stats.textures).toBeLessThan(resident);
    expect(layer.stats.budgetLimited).toBe(false);
    expect(layer.stats.baseUncoveredBlocks).toBe(0);
    layer.dispose();
  });

  it('does not falsely establish base coverage with optional transparent images', async () => {
    const loader=controlledLoader();
    const layer=new CubeImageryLayer({url:'http://base/imagery.json',residentLevel:0,layers:[{type:'cube',id:'base',url:'http://base/imagery.json'},{type:'cube',id:'overlay',url:'http://overlay/imagery.json'}]}, {
      fetchManifest:async()=>manifest(1), loadTexture:async(url,signal)=>url.includes('//base/')?loader.loadTexture(url,signal):{texture:new THREE.DataTexture(new Uint8Array([30,40,50,0]),1,1),bytes:4,downloadBytes:4}});
    await layer.ready;
    const a=directionToTexel(southPole,1,256,4).address,{scene}=geometryTile(a),parent=new THREE.Group();parent.add(scene);layer.addTile(scene,scene,a);
    for(let i=0;i<12;i++){layer.update(camera(5000),parent.matrixWorld,.001,null);await loader.settle(()=>true,true);}
    expect(layer.sampleAt(southPole)[1].enabled).toBe(1);
    expect(layer.sampleAt(southPole)[0].enabled).toBe(0);
    expect(layer.stats.baseUncoveredBlocks).toBeGreaterThan(0);
    layer.dispose();
  });
  it('rejects missing mandatory manifests and incompatible optional references', async () => {
    const cfg={url:'http://base/a.json',layers:[{type:'cube' as const,url:'http://base/a.json'},{type:'cube' as const,url:'http://overlay/a.json'}]};
    const bad=new CubeImageryLayer(cfg,{fetchManifest:async url=>{if(url.includes('//base/'))throw Error('base unavailable');return manifest(1);}});
    await expect(bad.ready).rejects.toThrow('base unavailable');bad.dispose();
    const l=new CubeImageryLayer(cfg,{fetchManifest:async url=>({...manifest(1),bodyId:url.includes('//base/')?'Moon':'Mars'}),loadTexture:controlledLoader().loadTexture});
    await l.ready;expect(l.imageryLayers[1].status).toBe('failed');expect(l.manifest?.bodyId).toBe('Moon');l.dispose();
  });
  it('initializes per-layer sampling from the catalog on cube terrain', async () => {
    const s = await setup({ layers: [
      { type: 'cube', id: 'base', url: 'http://base/imagery.json' },
      { type: 'cube', id: 'science', url: 'http://science/imagery.json', interpolation: 'nearest' },
      { type: 'xyz', id: 'virtual', url: 'http://virtual/{z}/{x}/{y}.png', visible: false, interpolation: 'nearest' },
    ] }, undefined, controlledLoader(url => url));
    expect(s.layer.imageryLayers.map(l => l.interpolation)).toEqual(['smooth', 'nearest', 'nearest']);
    s.tick(camera(5000));
    expect(compile(s.mesh.material as THREE.Material).uniforms.cubeLayers.value.slice(0, 2).map(l => l.nearest)).toEqual([0, 1]);
    s.layer.dispose();
  });
  it.each([0,255])('keeps independent lower imagery available through source alpha %i and layer edits',async alpha=>{
    const layers=['base','a','b','c'].map(id=>({type:'cube' as const,id,url:`http://${id}/imagery.json`}));
    const l=new CubeImageryLayer({url:layers[0].url,layers,residentLevel:0},{fetchManifest:async()=>manifest(5),loadTexture:async()=>({texture:new THREE.DataTexture(new Uint8Array([90,80,70,alpha]),1,1),bytes:4,downloadBytes:4})});
    await l.ready;const a=directionToTexel(southPole,3,256,4).address,{scene,mesh}=geometryTile(a),parent=new THREE.Group();parent.add(scene);l.addTile(scene,scene,a);
    const tick=()=>l.update(camera(5000),parent.matrixWorld,.001,null);
    for(let i=0;i<25;i++){tick();await new Promise(r=>setTimeout(r,0));}
    expect(l.sampleAt(southPole).at(-1)?.enabled).toBe(1);
    if(alpha===0)expect(l.sampleAt(southPole).every(x=>x.level>=3)).toBe(true);
    for(const id of ['a','b','c'])l.setLayerOpacity(id,.5);
    for(let i=0;i<25;i++){tick();await new Promise(r=>setTimeout(r,0));}
    expect(l.sampleAt(southPole).every(x=>x.level>=3)).toBe(true);
    const geometry=mesh.geometry,material=mesh.material;
    const prior = l.sampleAt(southPole).find(x => x.id === 'b');
    const priorRequests = l.imageryLayers.find(x => x.id === 'b')!.requests;
    expect(l.setLayerVisible('b',false)).toBe(true);tick();expect(l.sampleAt(southPole).find(x=>x.id==='b')?.enabled).toBe(0);
    const requestsBeforeInterpolation = l.stats.requests;
    expect(l.setLayerInterpolation('a', 'nearest')).toBe(true);
    l.setLayerOpacity('a',.25);l.moveLayer('c',1);tick();
    expect(l.sampleAt(southPole).map(x=>x.id)).toEqual(['base','c','a','b']);
    expect(l.sampleAt(southPole).find(x=>x.id==='a')?.opacity).toBe(.25);
    expect(mesh.geometry).toBe(geometry);expect(mesh.material).toBe(material);
    const shader=compile(material as THREE.Material);expect(shader.fragmentShader).toContain('sampleValue.a * cubeLayer');
    expect(shader.uniforms.cubeLayers.value[2].opacity).toBe(.25);
    expect(shader.uniforms.cubeLayers.value.slice(0, 3).map(slot => slot.nearest)).toEqual([0, 0, 1]);
    expect(shader.fragmentShader).toContain('texelFetch(cubePages');
    expect(l.stats.requests).toBe(requestsBeforeInterpolation);
    l.setLayerVisible('b', true);
    tick();
    expect(l.sampleAt(southPole).find(x => x.id === 'b')).toMatchObject({ enabled: 1, texture: prior?.texture });
    expect(l.imageryLayers.find(x => x.id === 'b')!.requests).toBe(priorRequests);
    l.dispose();
  });
  it.each(['night','baked'] as const)('treats opaque upper imagery as hiding the base only when it is not emitted light (%s)', async illumination => {
    // Emitted light adds to the surface beneath it, so even an opaque night page
    // proves nothing about the base: it must keep loading and refining under it.
    const layers=[{type:'cube' as const,id:'base',url:'http://base/imagery.json'},{type:'cube' as const,id:'upper',url:'http://upper/imagery.json',illumination}];
    const requested:string[]=[];
    const l=new CubeImageryLayer({url:layers[0].url,layers,residentLevel:0,maxScreenTexelError:2},{fetchManifest:async()=>manifest(6),loadTexture:async url=>{requested.push(url);return {texture:new THREE.DataTexture(new Uint8Array([90,80,70,255]),1,1),bytes:4,downloadBytes:4};}});
    await l.ready;const a=directionToTexel(southPole,3,256,4).address,{scene}=geometryTile(a),parent=new THREE.Group();parent.add(scene);l.addTile(scene,scene,a);
    const run=async(altitude:number)=>{for(let i=0;i<40;i++){l.update(camera(altitude),parent.matrixWorld,.001,null);await new Promise(r=>setTimeout(r,0));}return l.sampleAt(southPole);};
    const far=await run(400000);
    const baseFarRequests=requested.filter(u=>u.includes('//base/')).length;
    const near=await run(5000);
    const [base,upper]=near;
    expect(upper).toMatchObject({enabled:1});
    expect(far[1].level).toBeLessThan(upper.level);
    if(illumination==='night'){
      // The base refines alongside the overlay rather than stopping at its root.
      expect(base).toMatchObject({enabled:1,coveredByOpaqueUpper:false});
      expect(base.level).toBe(upper.level);
      expect(requested.filter(u=>u.includes('//base/')).length).toBeGreaterThan(baseFarRequests);
    } else {
      // The ordinary alpha-over optimisation is kept: a proven opaque cover hides the base.
      expect(base.coveredByOpaqueUpper).toBe(true);
      expect(base.level).toBeLessThan(upper.level);
    }
    l.dispose();
  });
  it('gives each source its own as-is weight, blended by its alpha beside its colour (#204)',async()=>{
    const layers=[{type:'cube' as const,id:'base',url:'http://base/imagery.json',illumination:'reflectance' as const},
      {type:'cube' as const,id:'detail',url:'http://detail/imagery.json',illumination:'baked' as const},
      {type:'cube' as const,id:'legacy',url:'http://legacy/imagery.json'}];
    const l=new CubeImageryLayer({url:layers[0].url,layers,residentLevel:0},{fetchManifest:async()=>manifest(5),loadTexture:async()=>({texture:new THREE.DataTexture(new Uint8Array([90,80,70,255]),1,1),bytes:4,downloadBytes:4})});
    await l.ready;const a=directionToTexel(southPole,3,256,4).address,{scene,mesh}=geometryTile(a),parent=new THREE.Group();parent.add(scene);l.addTile(scene,scene,a);
    const tick=()=>l.update(camera(5000),parent.matrixWorld,.001,null);
    for(let i=0;i<25;i++){tick();await new Promise(r=>setTimeout(r,0));}
    const shader=compile(mesh.material as THREE.Material);
    expect(shader.fragmentShader).toContain('surfaceAsIsLayer(diffuseColor.rgb, color * alpha, cubeLayer0_asIs, alpha);');
    // The layer is recorded against the colour beneath it, before the colour blend overwrites it.
    expect(shader.fragmentShader.indexOf('surfaceAsIsLayer(diffuseColor.rgb, color * alpha, cubeLayer0_asIs')).toBeLessThan(shader.fragmentShader.indexOf('diffuseColor.rgb = mix(diffuseColor.rgb, color, alpha);'));
    // Weights are per source: a relit base, a baked overlay, and an undeclared (legacy relit) source.
    expect([0,1,2].map(i => shader.uniforms.cubeLayers.value[i].asIs)).toEqual([0,1,0]);
    // They follow the source when the stack is reordered, so a weight never lands on the wrong layer.
    l.moveLayer('legacy',1);tick();
    expect([0,1,2].map(i => shader.uniforms.cubeLayers.value[i].asIs)).toEqual([0,0,1]);
    l.dispose();
  });
  it('preserves contour/style fields and dynamic upstream shader hooks without derived geometry',async()=>{
    const fade={value:1};
    const s=await setup({residentLevel:0},mesh=>{
      const material=mesh.material as THREE.MeshStandardMaterial;
      material.onBeforeCompile=shader=>{shader.uniforms.fixtureFade=fade;injectShadowIntoShader(shader,makeShadowUniforms());injectAerialPerspectiveIntoShader(shader, {});};
      material.customProgramCacheKey=()=>`fade-${fade.value}`;
    });
    const style=new SurfaceAppearance({referenceShape:{kind:"sphere",radiusKm:R/1000},verticalDatum:"reference-sphere",heightConvention:"radial"});s.layer.surfaceAppearance=style;
    style.attach(s.mesh,s.mesh.matrix.clone(),s.scene);style.set({...DEFAULT_SURFACE_APPEARANCE,hillshade:true});style.update(Infinity);
    const attributes=['position','normal'].map(n=>s.mesh.geometry.getAttribute(n));
    await drain(s);const mat=s.mesh.material as THREE.Material,first=mat.customProgramCacheKey();fade.value=.5;
    expect(mat.customProgramCacheKey()).not.toBe(first);
    const shader=compile(mat);expect(shader.uniforms.fixtureFade).toBe(fade);
    expect(shader.fragmentShader).toContain('saShade');expect(shader.fragmentShader).toContain('getShadowMask()');
    expect(shader.fragmentShader.indexOf('outgoingLight = diffuseColor.rgb')).toBeLessThan(shader.fragmentShader.indexOf('AerialPerspectiveResult _ap'));
    expect(['position','normal'].map(n=>s.mesh.geometry.getAttribute(n))).toEqual(attributes);
    s.layer.invalidateBlocks();s.tick(camera(5000));expect(s.scene.children).toEqual([s.mesh]);
    s.layer.dispose();style.forget(s.scene);
  });
  it('rejects decoded images that exceed their manifest reservation',async()=>{
    let disposed=0;const l=new CubeImageryLayer({url:'http://test/imagery.json',maxConcurrentRequests:2},{fetchManifest:async()=>manifest(1),loadTexture:async()=>{const texture=new THREE.Texture();texture.addEventListener('dispose',()=>disposed++);return {texture,bytes:1e9,downloadBytes:1};}});
    await l.ready;await new Promise(r=>setTimeout(r,0));expect(l.stats.failures).toBe(2);expect(l.stats.textureBytes).toBe(0);expect(disposed).toBe(2);l.dispose();
  });
  it('does not hammer failed image decoding or accept wrong tile dimensions',async()=>{
    const close=vi.fn();vi.stubGlobal('createImageBitmap',vi.fn(async()=>({width:1,height:1,close})));
    vi.stubGlobal('fetch',vi.fn(async()=>new Response(new Uint8Array([1]),{headers:{'Content-Type':'image/png'}})));
    const l=new CubeImageryLayer({url:'http://test/imagery.json',residentLevel:0,maxConcurrentRequests:2},{fetchManifest:async()=>manifest(1)});
    try{await l.ready;await new Promise(r=>setTimeout(r,0));expect(l.stats.failures).toBe(2);expect(l.stats.textureBytes).toBe(0);expect(close).toHaveBeenCalledTimes(2);}
    finally{l.dispose();vi.unstubAllGlobals();}
  });
  it('keeps coverage tests conservative at polar and antimeridian seams',()=>{
    const a=(lat:number,lon:number)=>directionToTexel([Math.cos(lat*Math.PI/180)*Math.cos(lon*Math.PI/180),Math.cos(lat*Math.PI/180)*Math.sin(lon*Math.PI/180),Math.sin(lat*Math.PI/180)],13,256,4).address;
    expect(cubeBlockOverlapsBounds(a(18.45,77.4),[77.16,18.21,77.7,18.72])).toBe(true);
    expect(cubeBlockInsideBounds(a(18.9,77.4),[77.16,18.21,77.7,18.72])).toBe(false);
    expect(cubeBlockInsideBounds(a(0,179.9),[170,-1,-170,1])).toBe(true);
    expect(cubeBlockOverlapsBounds(a(90,0),[170,89,-170,90])).toBe(true);
  });
});

describe("source ingestion and bounded recovery",()=>{
  it('leaves disabled observations unfetched until activation and loads them only once', async () => {
    const layers = [
      { type: 'cube' as const, id: 'base', url: 'http://base/imagery.json' },
      { type: 'cube' as const, id: 'psr', url: 'http://psr/imagery.json', visible: false },
      { type: 'cube' as const, id: 'transparent', url: 'http://transparent/imagery.json', opacity: 0 },
    ];
    const fetchManifest = vi.fn(async (_url: string) => manifest(1));
    const loadTexture = vi.fn(async (_url: string) => ({ texture: new THREE.Texture(), bytes: 1, downloadBytes: 1 }));
    const layer = new CubeImageryLayer({ url: layers[0].url, layers, residentLevel: 0 }, { fetchManifest, loadTexture });
    try {
      await layer.ready;
      await vi.waitFor(() => expect(layer.stats.inFlight).toBe(0));
      expect(fetchManifest.mock.calls.map(([url]) => url)).toEqual(['http://base/imagery.json']);
      expect(loadTexture.mock.calls.every(([url]) => url.startsWith('http://base/'))).toBe(true);
      expect(layer.setLayerVisible('psr', true)).toBe(true);
      layer.setLayerOpacity('psr', .5); // activation already in flight
      await vi.waitFor(() => expect(layer.imageryLayers[1].maxLevel).toBe(1));
      expect(fetchManifest.mock.calls.map(([url]) => url)).toEqual(['http://base/imagery.json', 'http://psr/imagery.json']);
      layer.setLayerVisible('psr', false);
      layer.setLayerVisible('psr', true);
      expect(fetchManifest).toHaveBeenCalledTimes(2);
      layer.setLayerOpacity('transparent', .5);
      await vi.waitFor(() => expect(fetchManifest).toHaveBeenCalledTimes(3));
    } finally { layer.dispose(); }
  });

  it('rejects excess configured active layers before starting network work', () => {
    const configs = Array.from({ length: 9 }, (_, i) => ({ type: 'cube' as const, url: `http://source-${i}/imagery.json` }));
    const fetchManifest = vi.fn();
    expect(() => new CubeImageryLayer({ url: configs[0].url, layers: configs }, { fetchManifest }))
      .toThrow('Cube imagery supports 8 active layers including the base');
    expect(fetchManifest).not.toHaveBeenCalled();
  });

  it('keeps stack identity and GPU bindings separate at the active layer limit', async () => {
    const configs = ['base', 'catalog-a', 'catalog-b', 'catalog-c', 'catalog-d', 'catalog-e', 'catalog-f', 'catalog-g', 'catalog-off'].map(id => ({
      id, type: 'cube' as const, url: `http://${id}/imagery.json`, visible: id !== 'catalog-off',
    }));
    const s = await setup({ layers: configs, residentLevel: 0, maxLevel: 1 }, undefined, controlledLoader(url => url));
    const { layer } = s;
    const shader = compile(s.mesh.material as THREE.Material);
    const runtime = (id: string, opacity: number) => {
      const config = { id, type: 'cube' as const, url: `http://${id}/imagery.json`, opacity };
      const [info] = describeImageryLayers([config], R / 1000);
      return layer.addLayer(config, { ...info, role: 'overlay', optional: true, runtime: { provider: null, product: id, license: null } }, undefined);
    };
    try {
      await runtime('added-a', 0.35);
      await runtime('added-b', 0.65);
      expect(layer.imageryLayers.map(({ id, visible }) => [id, visible])).toEqual([
        ...configs.map(({ id, visible }) => [id, visible]),
        ['added-a', false], ['added-b', false],
      ]);
      expect(layer.imageryLayers.at(-1)?.requests).toBe(0);
      expect(layer.setLayerVisible('added-b', true)).toBe(false);
      expect(layer.removeLayer('catalog-g')).toBe(false);
      await drain(s);
      expect(shader.uniforms.cubeLayers.value[7].enabled).toBe(1);
      const wideShader = compile(s.mesh.material as THREE.Material);
      expect(wideShader.fragmentShader).toContain('cubeLayers[8]');
      // Three can reuse this uniform map after switching to the cached
      // four-layer shader. Both variants must supply the flattened bindings.
      expect(wideShader.uniforms.cubeLayer0_enabled.value).toBe(1);
      expect(shader.uniforms.cubeActiveLayerCount.value).toBe(8);
      expect(layer.setLayerVisible('catalog-g', false)).toBe(true);
      expect(shader.uniforms.cubeLayers.value[7].enabled).toBe(0);
      expect(layer.setLayerVisible('added-b', true)).toBe(true);
      await drain(s);
      expect(shader.uniforms.cubeLayers.value[7].enabled).toBe(1);
      expect(shader.uniforms.cubeLayers.value[7].opacity).toBe(0.65);
      expect(layer.moveLayer('added-b', 1)).toBe(true);
      s.tick(camera(5000));
      expect(shader.uniforms.cubeLayers.value[1].opacity).toBe(0.65);
      expect(layer.setLayerOpacity('added-b', 0)).toBe(true);
      expect(shader.uniforms.cubeLayers.value[1].enabled).toBe(0);
      expect(layer.setLayerVisible('added-a', true)).toBe(true);
      expect(layer.setLayerOpacity('added-b', 0.65)).toBe(false);
      await drain(s);
      expect(shader.uniforms.cubeLayers.value[7].opacity).toBe(0.35);
      expect(layer.removeLayer('added-b')).toBe(true);
      s.tick(camera(5000));
      expect(shader.uniforms.cubeLayers.value[7].opacity).toBe(0.35);
      expect(layer.imageryLayers.some(l => l.id === 'catalog-off')).toBe(true);
      for (const id of ['catalog-a', 'catalog-b', 'catalog-c', 'catalog-d']) layer.setLayerVisible(id, false);
      s.tick(camera(5000));
      const smallShader = compile(s.mesh.material as THREE.Material);
      expect(smallShader.fragmentShader).toContain('uniform float cubeLayer3_enabled');
      expect(smallShader.fragmentShader).not.toContain('uniform float cubeLayer4_enabled');
      expect(smallShader.uniforms.cubeLayers.value[7].enabled).toBe(0);
    } finally { layer.dispose(); }
  });

  it('cancels pending source setup when hiding and ignores its late completion', async () => {
    const layers = [
      { type: 'cube' as const, id: 'base', url: 'http://base/imagery.json' },
      { type: 'cube' as const, id: 'overlay', url: 'http://overlay/imagery.json', visible: false },
    ];
    const attempts: Array<{ signal?: AbortSignal; resolve: (value: CubeImageryManifest) => void }> = [];
    const layer = new CubeImageryLayer({ url: layers[0].url, layers }, {
      fetchManifest: (url, signal) => url === layers[0].url
        ? Promise.resolve(manifest(1))
        : new Promise(resolve => attempts.push({ signal, resolve })),
      loadTexture: async () => ({ texture: new THREE.Texture(), bytes: 1, downloadBytes: 1 }),
    });
    try {
      await layer.ready;
      expect(layer.setLayerVisible('overlay', true)).toBe(true);
      expect(layer.setLayerVisible('overlay', false)).toBe(true);
      expect(attempts[0].signal?.aborted).toBe(true);
      expect(layer.setLayerVisible('overlay', true)).toBe(true);
      expect(attempts).toHaveLength(2);
      attempts[1].resolve(manifest(2));
      await vi.waitFor(() => expect(layer.imageryLayers[1].maxLevel).toBe(2));
      attempts[0].resolve(manifest(1));
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(layer.imageryLayers[1].maxLevel).toBe(2);
    } finally { layer.dispose(); }
  });

  it('retries a failed first activation only after an explicit inactive-to-active transition', async () => {
    const layers = [
      { type: 'cube' as const, id: 'base', url: 'http://base/imagery.json' },
      { type: 'cube' as const, id: 'psr', url: 'http://psr/imagery.json', visible: false },
    ];
    let offline = true, attempts = 0;
    const layer = new CubeImageryLayer({ url: layers[0].url, layers }, {
      fetchManifest: async url => {
        if (url.includes('//psr/')) { attempts++; if (offline) throw new Error('offline'); }
        return manifest(1);
      },
      loadTexture: async () => ({ texture: new THREE.Texture(), bytes: 1, downloadBytes: 1 }),
    });
    try {
      await layer.ready;
      layer.setLayerVisible('psr', true);
      await vi.waitFor(() => expect(layer.imageryLayers[1].status).toBe('failed'));
      layer.setLayerVisible('psr', true);
      layer.setLayerOpacity('psr', .5);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(attempts).toBe(1); // unchanged visibility and active opacity edits do not retry
      layer.setLayerVisible('psr', false);
      offline = false;
      layer.setLayerVisible('psr', true);
      layer.setLayerOpacity('psr', .75); // in-flight activation remains deduplicated
      await vi.waitFor(() => expect(layer.imageryLayers[1].maxLevel).toBe(1));
      expect(layer.imageryLayers[1].status).not.toBe('failed');
      expect(attempts).toBe(2);
    } finally { layer.dispose(); }
  });

  it('keeps the lower layer when an optional source manifest fails or is incompatible', async () => {
    const layers = ['base', 'outage', 'wrong-body'].map(id => ({ type: 'cube' as const, id, url: `http://${id}/imagery.json` }));
    const layer = new CubeImageryLayer({ url: layers[0].url, layers }, {
      fetchManifest: async url => { if (url.includes('outage')) throw new Error('offline'); return { ...manifest(1), ...(url.includes('wrong-body') ? { bodyId: 'Mars' } : {}) }; },
      loadTexture: async () => ({ texture: new THREE.Texture(), bytes: 1, downloadBytes: 1 }),
    });
    await layer.ready;
    expect(layer.imageryLayers.map(s => s.status)).toEqual(['ok', 'failed', 'failed']);
    layer.dispose();
  });

  it('rejects HTML 404 image responses before decoding and retains the resident base', async () => {
    const decode = vi.fn(async () => ({ width: 264, height: 264, close() {} }));
    vi.stubGlobal('createImageBitmap', decode);
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request) => String(url).includes('//optional/')
      ? new Response('<html>Not found</html>', { status: 404, headers: { 'Content-Type': 'text/html' } })
      : new Response(new Uint8Array([1]), { headers: { 'Content-Type': 'image/png' } })));
    const layers = ['base', 'optional'].map(id => ({ type: 'cube' as const, id, url: `http://${id}/imagery.json` }));
    const layer = new CubeImageryLayer({ url: layers[0].url, layers, residentLevel: 0, retryFailedMs: 60_000 }, {
      fetchManifest: async () => ({ ...manifest(0), maxLevel: 0, tiles: faces.map(face => cubeTileId({ face, level: 0, x: 0, y: 0 })) }),
    });
    try {
      await layer.ready;
      const tileSet = new THREE.Group(), address = directionToTexel(southPole, 3, 256, 4).address;
      const { scene } = geometryTile(address); tileSet.add(scene); layer.addTile(scene, scene, address);
      const tick = async () => { layer.update(camera(3000), tileSet.matrixWorld, 0.001, null); await new Promise(r => setTimeout(r, 0)); };
      for (let i = 0; i < 10; i++) await tick();
      expect(layer.stats.failedTiles).toBe(1); // only the optional face actually in view is requested
      expect(layer.stats.baseUncoveredBlocks).toBe(0);
      expect(layer.stats.untexturedBlocks).toBe(0);
      expect(layer.stats.textures).toBe(6);
      expect(decode).toHaveBeenCalledTimes(6); // Only valid base responses reach the decoder.
      const requests = layer.stats.requests;
      for (let i = 0; i < 5; i++) await tick();
      expect(layer.stats.requests).toBe(requests);
    } finally { layer.dispose(); vi.unstubAllGlobals(); }
  });

  it('rejects a missing mandatory base even when the optional manifest is valid', async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request) => String(url).includes('base')
      ? new Response('', { status: 404 }) : Response.json(manifest(1)));
    vi.stubGlobal('fetch', fetchMock);
    const layers = ['base', 'optional'].map(id => ({ type: 'cube' as const, id, url: `http://${id}/imagery.json` }));
    const layer = new CubeImageryLayer({ url: layers[0].url, layers });
    try {
      await expect(layer.ready).rejects.toThrow('HTTP 404');
      await Promise.resolve();
      expect(layer.stats.ready).toBe(false);
      expect(layer.manifest).toBeNull();
      expect(layer.stats.textures).toBe(0);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally { layer.dispose(); vi.unstubAllGlobals(); }
  });

  it('bounds persistent optional 503 retries and explicitly recovers its manifest later', async () => {
    vi.useFakeTimers();
    let offline = true, optionalRequests = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes('optional')) { optionalRequests++; if (offline) return new Response('', { status: 503 }); }
      return Response.json(manifest(1));
    }));
    const layers = ['base', 'optional'].map(id => ({ type: 'cube' as const, id, url: `http://${id}/imagery.json` }));
    const layer = new CubeImageryLayer({ url: layers[0].url, layers }, {
      loadTexture: async () => ({ texture: new THREE.Texture(), bytes: 1, downloadBytes: 1 }),
    });
    try {
      await vi.runAllTimersAsync();
      await layer.ready;
      expect(layer.stats.ready).toBe(true);
      expect(layer.stats.textures).toBeGreaterThan(0);
      expect(layer.imageryLayers.map(s => s.status)).toEqual(['ok', 'failed']);
      expect(optionalRequests).toBe(4);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(optionalRequests).toBe(4);
      offline = false;
      layer.retryFailed(); layer.retryFailed(); // overlapping recovery calls share one request
      await vi.runAllTimersAsync();
      expect(optionalRequests).toBe(5);
      expect(layer.imageryLayers.map(s => s.status)).toEqual(['ok', 'idle']);
      const tileSet = new THREE.Group(), address = directionToTexel(southPole,3,256,4).address;
      const {scene}=geometryTile(address);tileSet.add(scene);layer.addTile(scene,scene,address);
      for(let i=0;i<5;i++) { layer.update(camera(3000),tileSet.matrixWorld,.001,null);await vi.runAllTimersAsync(); }
      expect(layer.imageryLayers.map(s => s.status)).toEqual(['ok', 'ok']);
    } finally { layer.dispose(); vi.useRealTimers(); vi.unstubAllGlobals(); }
  });


});


it('composes grid, current cube imagery and dynamic Surface Appearance without changing terrain', async () => {
  const s = await setup();
  const style = new SurfaceAppearance({ referenceShape: { kind: 'sphere', radiusKm: R / 1000 }, verticalDatum: 'reference-sphere', heightConvention: 'radial' });
  style.attach(s.mesh, s.mesh.matrixWorld.clone());
  const coordinates = bodySurfaceCoordinates({ name: 'Moon', radii: [R / 1000, R / 1000, R / 1000] })!;
  const grid = makeGraticuleUniforms(coordinates);
  const material = s.mesh.material as THREE.Material;
  const position = s.mesh.geometry.getAttribute('position').array.slice();
  const indices = s.mesh.geometry.index!.array.slice();
  applyGraticuleToScene(s.scene, grid, new THREE.Matrix4());
  const plainKey = material.customProgramCacheKey();
  style.set({ ...DEFAULT_SURFACE_APPEARANCE, hillshade: true, contours: true, baseColor: 'elevation' });
  style.update(Infinity);
  const styledKey = material.customProgramCacheKey();
  expect(styledKey).not.toBe(plainKey);
  const shader = compile(material);
  expect(shader.fragmentShader).toContain('uGridVisible');
  expect(shader.fragmentShader).toContain('saContourLine');
  expect(shader.uniforms).toHaveProperty('cubeImageryToBody');
  expect(shader.uniforms).toHaveProperty('uGridVisible', grid.uGridVisible);
  grid.uGridVisible.value = 0;
  expect(shader.uniforms.uGridVisible.value).toBe(0);
  grid.uGridVisible.value = 1;
  style.set({ ...DEFAULT_SURFACE_APPEARANCE });
  expect(material.customProgramCacheKey()).toBe(plainKey);
  expect(compile(material).fragmentShader).toContain('uGridVisible');
  expect(s.mesh.material).toBe(material);
  expect(s.mesh.geometry.getAttribute('position').array).toEqual(position);
  expect(s.mesh.geometry.index!.array).toEqual(indices);
  s.layer.dispose(); style.forget(s.scene);
});

describe('local radius bounds over coarse, high-relief terrain (#136)', () => {
  it('bounds a fine block by the surface under it, not the whole coarse tile envelope', () => {
    // A 65×65 lattice over one tile, 1737.4 km sphere, with a 5 km massif in the far corner.
    const n = 65, st = new Float32Array(2 * n * n), radius = new Float32Array(n * n);
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const k = j * n + i; st[2 * k] = i / (n - 1); st[2 * k + 1] = j / (n - 1);
      radius[k] = 1737.4 + (i > 50 && j > 50 ? 5 : 0);
    }
    const grid = buildRadiusGrid(st, radius, n * n);
    expect(radiusGridRange([grid], [0.1, 0.11, 0.1, 0.11])).toEqual([1737.4, 1737.4].map(Math.fround));
    expect(radiusGridRange([grid], [0.9, 0.95, 0.9, 0.95])![1]).toBeCloseTo(1742.4, 3);
    // Conservative across cell borders: a block straddling the massif's edge sees both.
    const edge = radiusGridRange([grid], [0.77, 0.8, 0.77, 0.8])!;
    expect(edge[0]).toBeCloseTo(1737.4, 3); expect(edge[1]).toBeCloseTo(1742.4, 3);
    // A cell without vertices proves nothing.
    expect(radiusGridRange([buildRadiusGrid(st, radius, 10)], [0.9, 0.95, 0.9, 0.95])).toBeNull();
  });
});
