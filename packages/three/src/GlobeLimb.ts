import * as THREE from 'three';

const ROWS = 6;
const MAX_COLUMNS = 2048;
/** Largest distance between the drawn edge and the true one, in pixels. */
const TOLERANCE_PX = 0.2;

/**
 * The strip of a globe between the edge of its triangles and its true horizon.
 *
 * A globe mesh is inscribed: its flat triangles lie up to R(1 - cos(half a segment)) inside the
 * ellipsoid, 3 km for Earth. From orbit that cuts the limb short by a pixel or more, and from the
 * ground the horizon falls more than a degree too low, where the air then has nothing behind it.
 * This mesh covers that strip and nothing else: for each camera it samples the view directions
 * between the two edges and takes normal and map position from the exact ellipsoid. It lies on the
 * same sight lines but at the ellipsoid's far side, so the globe, and anything draped on its
 * triangles, always wins where they are drawn.
 *
 * It shares the globe's material, hence its light, eclipses and air. Picking, elevation and
 * drapes keep using the globe itself.
 */
export class GlobeLimb extends THREE.Mesh<THREE.BufferGeometry, THREE.Material | THREE.Material[]> {
  private readonly toLocal = new THREE.Matrix4();
  private readonly eye = new THREE.Vector3();
  private readonly origin = new THREE.Vector3();
  private readonly forward = new THREE.Vector3();
  private readonly key = new Float64Array(8);
  /**
   * How far inside the surface, in km, the sight line three quarters of a pixel under the horizon passes. Air
   * that ends there overlaps the drawn edge, so no pixel falls between the two and shows as a dark line.
   */
  overlap = 0;

  constructor(private readonly globe: THREE.Mesh) {
    super(new THREE.BufferGeometry(), globe.material);
    const count = MAX_COLUMNS * 2 * (ROWS + 1), index: number[] = [];
    for (const [name, size] of [['position', 3], ['normal', 3], ['uv', 2]] as const) {
      this.geometry.setAttribute(name, new THREE.BufferAttribute(new Float32Array(count * size), size).setUsage(THREE.DynamicDrawUsage));
    }
    // Each column owns its vertices, so the map's seam falls between two of them.
    for (let column = 0; column < MAX_COLUMNS; column++) {
      const first = column * 2 * (ROWS + 1);
      for (let row = 0; row < ROWS; row++) {
        const a = first + row, b = a + ROWS + 1;
        index.push(a, a + 1, b, b, a + 1, b + 1);
      }
    }
    this.geometry.setIndex(index);
    this.name = 'globe-limb';
    this.visible = false;
    this.frustumCulled = false;
    this.matrixAutoUpdate = false;
    // Not a surface to pick: the globe is.
    this.raycast = () => {};
  }

  /** Refit to one camera. `pixelAngle` is the angle of its central pixel. */
  update(camera: THREE.Camera, pixelAngle: number, viewAngle: number): void {
    const { geometry } = this.globe;
    this.visible = this.globe.visible && geometry instanceof THREE.SphereGeometry;
    if (!this.visible) return;
    const { radius: R, widthSegments, heightSegments } = (geometry as THREE.SphereGeometry).parameters;
    this.material = this.globe.material;
    this.onBeforeRender = this.globe.onBeforeRender;
    this.renderOrder = this.globe.renderOrder;
    this.layers.mask = this.globe.layers.mask;
    this.globe.updateWorldMatrix(true, false);
    this.toLocal.copy(this.globe.matrixWorld).invert();
    // In the globe's own space the ellipsoid is a sphere, and lines stay lines.
    const eye = this.eye.setFromMatrixPosition(camera.matrixWorld).applyMatrix4(this.toLocal);
    const d = eye.length();
    // Near the planet its vertices count from the eye: low over the ground, 32 bits resolve too little from the centre.
    const origin = d < 4 * R ? eye : this.origin.set(0, 0, 0);
    this.matrix.makeTranslation(origin).premultiply(this.globe.matrix);
    this.matrixWorld.makeTranslation(origin).premultiply(this.globe.matrixWorld);
    const inner = R * Math.cos(Math.PI / widthSegments) * Math.cos(Math.PI / (2 * heightSegments));
    this.overlap = d > R ? Math.max(0, R - d * Math.sin(Math.max(0, Math.asin(R / d) - 0.75 * pixelAngle))) : 0;
    if (d <= R || (R - inner) / d < 0.1 * pixelAngle) { this.visible = false; return; }
    const forward = camera.getWorldDirection(this.forward).transformDirection(this.toLocal);
    if (![d, eye.x, eye.y, eye.z, pixelAngle, forward.x, forward.y, forward.z].some((v, i) => v !== this.key[i])) return;
    this.key.set([d, eye.x, eye.y, eye.z, pixelAngle, forward.x, forward.y, forward.z]);

    const w = eye.clone().divideScalar(d);
    // The azimuth of the view's centre is column zero.
    const u = forward.clone().addScaledVector(w, -forward.dot(w));
    if (u.lengthSq() < 1e-12) u.set(Math.abs(w.x) < 0.9 ? 1 : 0, Math.abs(w.x) < 0.9 ? 0 : 1, 0).addScaledVector(w, Math.abs(w.x) < 0.9 ? -w.x : -w.y);
    u.normalize();
    const v = new THREE.Vector3().crossVectors(w, u);

    // Enough columns that a straight edge between two stays within tolerance of the curved horizon.
    const sinLimb = R / d, cosLimb = Math.sqrt(1 - sinLimb * sinLimb);
    const step = Math.min(Math.PI / 32, Math.sqrt(8 * TOLERANCE_PX * pixelAngle / Math.max(1e-9, sinLimb * cosLimb)));
    let half = Math.PI;
    if (Math.PI / step > 256) {
      // Close up, only the part of the horizon in view. Flattening distorts angles by less than the margin.
      const off = Math.acos(THREE.MathUtils.clamp(-forward.dot(w), -1, 1));
      const reach = (Math.cos(Math.min(Math.PI, viewAngle * 1.3)) - Math.cos(off) * cosLimb) / Math.max(1e-12, Math.sin(off) * sinLimb);
      if (reach >= 1) { this.visible = false; return; }
      if (reach > -1) half = Math.min(Math.PI, Math.acos(reach) * 1.2 + step);
    }
    const columns = Math.min(MAX_COLUMNS, Math.ceil(2 * half / step));

    const position = this.geometry.getAttribute('position') as THREE.BufferAttribute;
    const normal = this.geometry.getAttribute('normal') as THREE.BufferAttribute;
    const uv = this.geometry.getAttribute('uv') as THREE.BufferAttribute;
    const p = position.array, n = normal.array, t = uv.array;
    const from = Math.asin(inner / d), to = Math.asin(sinLimb), start = from - 0.1 * (to - from);
    let i = 0;
    for (let column = 0; column < columns; column++) {
      for (let side = 0; side < 2; side++) {
        const azimuth = -half + 2 * half * (column + side) / columns, c = Math.cos(azimuth), s = Math.sin(azimuth);
        const ex = u.x * c + v.x * s, ey = u.y * c + v.y * s, ez = u.z * c + v.z * s;
        for (let row = 0; row <= ROWS; row++, i++) {
          // The sight line passes the centre at distance b and meets the surface half a chord either side of there.
          const angle = start + (to - start) * row / ROWS, b = row === ROWS ? R : d * Math.sin(angle);
          const sin = b / d, cos = Math.sqrt(1 - sin * sin), chord = Math.sqrt(Math.max(0, R * R - b * b));
          const along = b * cos, up = b * sin; // nearest point, in (e, w); the line runs (sin, -cos)
          const hitE = along - chord * sin, hitW = up + chord * cos, farE = along + chord * sin, farW = up - chord * cos;
          const above = origin === eye ? farW - d : farW;
          p[i * 3] = ex * farE + w.x * above; p[i * 3 + 1] = ey * farE + w.y * above; p[i * 3 + 2] = ez * farE + w.z * above;
          const x = (ex * hitE + w.x * hitW) / R, y = (ey * hitE + w.y * hitW) / R, z = (ez * hitE + w.z * hitW) / R;
          n[i * 3] = x; n[i * 3 + 1] = y; n[i * 3 + 2] = z;
          // SphereGeometry's own map coordinates; the second side stays next to the first across the seam.
          let lon = Math.atan2(z, -x) / (2 * Math.PI); lon -= Math.floor(lon);
          if (side) { const beside = t[(i - ROWS - 1) * 2]; lon += Math.round(beside - lon); }
          t[i * 2] = lon; t[i * 2 + 1] = 1 - Math.acos(THREE.MathUtils.clamp(y, -1, 1)) / Math.PI;
        }
      }
    }
    this.geometry.setDrawRange(0, columns * ROWS * 6);
    for (const attribute of [position, normal, uv]) {
      attribute.clearUpdateRanges();
      attribute.addUpdateRange(0, i * attribute.itemSize);
      attribute.needsUpdate = true;
    }
  }

  dispose(): void { this.geometry.dispose(); }
}
