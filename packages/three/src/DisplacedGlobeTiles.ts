import { PlaneGeometry, Vector3, type Mesh } from 'three';
import { XYZTilesPlugin } from '3d-tiles-renderer/three/plugins';
import type { Ellipsoid } from '3d-tiles-renderer/three';

export interface GlobeRelief {
  minHeight: number;
  maxHeight: number;
  segments: readonly [longitude: number, latitude: number];
}

type Region = [number, number, number, number, number, number];
type Tile = { boundingVolume: { region: Region } };

// XYZTilesPlugin's inherited geometry methods are available at runtime.
const EllipsoidTiles = XYZTilesPlugin as unknown as new (options: ConstructorParameters<typeof XYZTilesPlugin>[0]) => XYZTilesPlugin & {
  tiles: { ellipsoid: Ellipsoid };
  createBoundingVolume(...args: number[]): { region: Region };
  parseToMesh(buffer: ArrayBuffer, tile: Tile, ...args: unknown[]): Promise<Mesh>;
};

/** Keep the source globe's angular relief sampling and include heights in tile culling. */
export class DisplacedGlobeTiles extends EllipsoidTiles {
  constructor(options: ConstructorParameters<typeof XYZTilesPlugin>[0], private readonly relief: GlobeRelief) {
    super(options);
  }

  override createBoundingVolume(...args: number[]): { region: Region } {
    const volume = super.createBoundingVolume(...args);
    volume.region[4] = Math.min(volume.region[4], this.relief.minHeight);
    volume.region[5] = Math.max(volume.region[5], this.relief.maxHeight);
    return volume;
  }

  override async parseToMesh(buffer: ArrayBuffer, tile: Tile, ...args: unknown[]): Promise<Mesh> {
    const mesh = await super.parseToMesh(buffer, tile, ...args);
    const [west, south, east, north] = tile.boundingVolume.region;
    const [longitude, latitude] = this.relief.segments;
    const columns = Math.max(8, Math.round(longitude * (east - west) / (2 * Math.PI)));
    const rows = Math.max(8, Math.round(latitude * (north - south) / Math.PI));
    const geometry = new PlaneGeometry(1, 1, columns, rows);
    const { position, normal, uv } = geometry.attributes;
    const { ellipsoid } = this.tiles;
    const point = new Vector3();
    for (let i = 0; i < position.count; i++) {
      const lon = west + (east - west) * uv.getX(i);
      const lat = south + (north - south) * uv.getY(i);
      ellipsoid.getCartographicToPosition(lat, lon, 0, point).sub(mesh.position);
      position.setXYZ(i, point.x, point.y, point.z);
      ellipsoid.getCartographicToNormal(lat, lon, point);
      normal.setXYZ(i, point.x, point.y, point.z);
    }
    mesh.geometry.dispose();
    mesh.geometry = geometry;
    return mesh;
  }
}
