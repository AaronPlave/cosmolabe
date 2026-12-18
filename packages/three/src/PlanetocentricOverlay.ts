import { BufferAttribute, Matrix4, MathUtils, Vector3, type Mesh, type Object3D } from 'three';
import type { ImageOverlayPlugin } from '3d-tiles-renderer/three/plugins';
import { isMesh } from './internal/three-typeguards.js';

type Range = [number, number, number, number];
type Tile = { boundingVolume: { region?: number[] }; traversal: { visible: boolean } };
type Overlay = {
  isReady: boolean;
  whenReady(): Promise<void>;
  projection: {
    clampToBounds(range: Range): Range;
    toNormalizedRange(range: Range): Range;
    toNormalizedPoint(lon: number, lat: number): [number, number];
  };
  lockTexture(range: Range): void;
  setRegionVisible(range: Range, visible: boolean): void;
  hasContent(range: Range): boolean;
};
type TileInfo = { range: Range | null; meshInfo: Map<Mesh, { attribute: BufferAttribute }> };

/**
 * ImageOverlayPlugin exposes no cartographic projection callback. Use its
 * tile/texture lifecycle, but compute planetocentric UVs locally. Geodetic
 * overlays keep the upstream path and never share modified ellipsoid state.
 */
export function installPlanetocentricOverlayProjection(
  overlayPlugin: ImageOverlayPlugin,
  centralMeridian: (overlay: object) => number | undefined,
  selectScene?: (scene: Object3D, offset: number, bodyFromWorld: Matrix4) => boolean,
): void {
  const plugin = overlayPlugin as unknown as {
    tiles: { group: { matrixWorldInverse: Matrix4 } };
    overlayInfo: Map<Overlay, { controller: AbortController; tileInfo: Map<Tile, TileInfo> }>;
    tileControllers: Map<Tile, AbortController>;
    _initTileOverlayInfo(tile: Tile, overlay?: Overlay): void;
    _initTileSceneOverlayInfo(scene: Object3D, tile: Tile, overlay?: Overlay): Promise<void>;
    _fetchTileOverlayTexture(tile: Tile, overlay: Overlay, info: TileInfo): Promise<void>;
  };
  const initTile = plugin._initTileOverlayInfo?.bind(plugin);
  const initScene = plugin._initTileSceneOverlayInfo?.bind(plugin);
  if (!initTile || !initScene || typeof plugin._fetchTileOverlayTexture !== 'function') {
    throw new Error('ImageOverlayPlugin projection lifecycle changed');
  }
  plugin._initTileOverlayInfo = (tile, overlay) => {
    if (!overlay || centralMeridian(overlay) === undefined) return initTile(tile, overlay);
    // The upstream bounding volume stores geodetic angles. Start with no
    // preload range so the projection below can establish the actual bounds.
    const volume = tile.boundingVolume;
    tile.boundingVolume = { ...volume, region: undefined };
    try { initTile(tile, overlay); }
    finally { tile.boundingVolume = volume; }
  };
  plugin._initTileSceneOverlayInfo = async (scene, tile, overlay) => {
    const offset = overlay ? centralMeridian(overlay) : undefined;
    if (!overlay || offset === undefined) return initScene(scene, tile, overlay);
    const entry = plugin.overlayInfo.get(overlay);
    const controller = plugin.tileControllers.get(tile);
    const info = entry?.tileInfo.get(tile);
    if (!entry || !info || entry.controller.signal.aborted || !controller || controller.signal.aborted) return;
    if (selectScene && !selectScene(scene, offset, plugin.tiles.group.matrixWorldInverse)) return;
    if (!overlay.isReady) await overlay.whenReady();
    if (entry.controller.signal.aborted || controller.signal.aborted) return;

    const projection = overlay.projection;
    const bounds: Range = [Infinity, Infinity, -Infinity, -Infinity];
    const bodyFromMesh = new Matrix4(), point = new Vector3();
    const attributes = new Map<Mesh, Float32Array>();
    scene.updateWorldMatrix(true, true);
    scene.traverse(mesh => {
      if (!isMesh(mesh)) return;
      bodyFromMesh.copy(mesh.matrixWorld);
      if (scene.parent) bodyFromMesh.premultiply(plugin.tiles.group.matrixWorldInverse);
      const vertices = mesh.geometry.getAttribute('position');
      mesh.geometry.computeBoundingBox();
      mesh.geometry.boundingBox!.getCenter(point).applyMatrix4(bodyFromMesh);
      const centerLongitude = Math.atan2(point.y, point.x) - offset;
      const center = centerLongitude - 2 * Math.PI * Math.round(centerLongitude / (2 * Math.PI));
      const uvw = new Float32Array(vertices.count * 3);
      for (let i = 0; i < vertices.count; i++) {
        point.fromBufferAttribute(vertices, i).applyMatrix4(bodyFromMesh);
        const horizontal = Math.hypot(point.x, point.y);
        let lon = horizontal < 1e-5 ? center : Math.atan2(point.y, point.x) - offset;
        lon -= 2 * Math.PI * Math.round((lon - center) / (2 * Math.PI));
        const lat = Math.atan2(point.z, horizontal);
        bounds[0] = Math.min(bounds[0], lon); bounds[1] = Math.min(bounds[1], lat);
        bounds[2] = Math.max(bounds[2], lon); bounds[3] = Math.max(bounds[3], lat);
        uvw[3 * i] = lon; uvw[3 * i + 1] = lat;
      }
      attributes.set(mesh, uvw);
    });
    if (!attributes.size) return;
    const range = info.range ?? projection.toNormalizedRange(projection.clampToBounds(bounds));
    const [west, south, east, north] = range;
    if (!(west < east && south < north)) return;
    if (info.range === null) {
      info.range = range;
      overlay.lockTexture(range);
    }
    if (tile.traversal.visible) overlay.setRegionVisible(range, true);
    if (overlay.hasContent(range)) await plugin._fetchTileOverlayTexture(tile, overlay, info);
    if (entry.controller.signal.aborted || controller.signal.aborted) return;
    for (const [mesh, uvw] of attributes) {
      if (selectScene) {
        // Irregular tiles calculate angles from the actual per-fragment body
        // position. The four constants map those angles into the composite.
        info.meshInfo.set(mesh, { attribute: new BufferAttribute(Float32Array.from(range), 4) });
        continue;
      }
      for (let i = 0; i < uvw.length; i += 3) {
        const [u, v] = projection.toNormalizedPoint(uvw[i], uvw[i + 1]);
        uvw[i] = (MathUtils.clamp(u, 0, 1) - west) / (east - west);
        uvw[i + 1] = (MathUtils.clamp(v, 0, 1) - south) / (north - south);
        uvw[i + 2] = 0.5; // Reference globe pixels have no overlay height mask.
      }
      info.meshInfo.set(mesh, { attribute: new BufferAttribute(uvw, 3) });
    }
  };
}
