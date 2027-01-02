import * as THREE from 'three';

const ROWS = 8;
const MAX_COLUMNS = 2048;
/** Largest distance between the drawn edge and the true one, in pixels. */
const TOLERANCE_PX = 0.2;
/** The strip starts this far inside the triangles' edge, in pixels, so that no gap shows between them. */
const LAP_PX = 0.3;
/**
 * It lies this fraction of its distance behind the exact surface, so that lines drawn at zero height show on it, but
 * never more than a ten-thousandth of the radius.
 */
const BEHIND = 2e-5;

/**
 * Where a ray first meets the exact sphere of a globe's own space, as an intersection with `globe`, or null if the
 * ray starts inside, points away or misses. Only for rays that miss the globe's triangles.
 */
export function exactGlobeHit(globe: THREE.Mesh, raycaster: THREE.Raycaster): THREE.Intersection | null {
  const { geometry } = globe;
  if (!(geometry instanceof THREE.SphereGeometry)) return null;
  const R = geometry.parameters.radius, ray = raycaster.ray.clone().applyMatrix4(globe.matrixWorld.clone().invert());
  const along = -ray.origin.dot(ray.direction), miss = ray.at(along, new THREE.Vector3()).lengthSq();
  if (along <= 0 || miss >= R * R || ray.origin.lengthSq() <= R * R) return null;
  const local = ray.at(along - Math.sqrt(R * R - miss), new THREE.Vector3()), normal = local.clone().normalize();
  const point = local.clone().applyMatrix4(globe.matrixWorld), distance = point.distanceTo(raycaster.ray.origin);
  if (distance < raycaster.near || distance > raycaster.far) return null;
  // SphereGeometry's own map coordinates.
  const turn = Math.atan2(normal.z, -normal.x) / (2 * Math.PI);
  return { distance, point, object: globe, normal, face: { a: 0, b: 0, c: 0, normal: normal.clone(), materialIndex: 0 },
    uv: new THREE.Vector2(turn - Math.floor(turn), 1 - Math.acos(THREE.MathUtils.clamp(normal.y, -1, 1)) / Math.PI) };
}

/** Angle of a perspective view's pixel on its axis, and from its axis to its farthest corner. The axis need not be central. */
export function viewAngles(projection: THREE.Matrix4, heightPx: number): { pixel: number; corner: number } {
  const e = projection.elements;
  return { pixel: 2 / (e[5] * Math.max(1, heightPx)), corner: Math.atan(Math.hypot((1 + Math.abs(e[8])) / e[0], (1 + Math.abs(e[9])) / e[5])) };
}

const exactGlobes = new WeakSet<THREE.Object3D>();
/** Whether `pickExactHorizon` was asked of this mesh: where a ray misses its triangles, the ellipsoid is the ground. */
export const hasExactHorizon = (mesh: THREE.Object3D): boolean => exactGlobes.has(mesh);

const _all = new THREE.Raycaster();
/** Make rays meet a globe out to its exact horizon, as it is drawn: on its triangles where they are, beyond them on the ellipsoid. */
export function pickExactHorizon(globe: THREE.Mesh): void {
  exactGlobes.add(globe);
  const triangles = globe.raycast;
  globe.raycast = function (this: THREE.Mesh, raycaster, hits) {
    const before = hits.length;
    triangles.call(this, raycaster, hits);
    if (hits.length > before) return;
    const exact = exactGlobeHit(this, raycaster);
    if (!exact) return;
    // The triangles may only be out of the ray's range: then they are the surface there, and nothing is in range.
    _all.set(raycaster.ray.origin, raycaster.ray.direction);
    const any: THREE.Intersection[] = [];
    triangles.call(this, _all, any);
    if (!any.length) hits.push(exact);
  };
}

/**
 * The strip of a globe between the edge of its triangles and its true horizon.
 *
 * A globe mesh is inscribed: its flat triangles lie up to R(1 - cos(half a segment)) inside the
 * ellipsoid, 3 km for Earth. From orbit that cuts the limb short by a pixel or more, and from the
 * ground the horizon falls more than a degree too low, where the air then has nothing behind it.
 * This mesh covers that strip and nothing else: for each camera it finds the triangles' edge and samples
 * the exact ellipsoid's near side from there to the horizon, so that depth, normal and map position are
 * those of the ground. The triangles, and anything draped on them, are seen wherever they are drawn. Geographic
 * layers are draped on the strip too (`BodyMesh.drawnLimb`); labels and markers are hidden by it (`ContourOcclusion`).
 *
 * It shares the globe's material, hence its light, eclipses and air. Rays are not tested against it:
 * `pickExactHorizon` lets the globe answer for it. One strip serves one camera.
 */
export class GlobeLimb extends THREE.Mesh<THREE.BufferGeometry, THREE.Material | THREE.Material[]> {
  private readonly toLocal = new THREE.Matrix4();
  private readonly eye = new THREE.Vector3();
  private readonly forward = new THREE.Vector3();
  private key: number[] = [];
  /** Whether the view of `key` has anything to draw. */
  private drawn = false;
  private capacity = 0;
  /**
   * How far inside the surface, in km, the sight line three quarters of a pixel under the horizon passes. Air
   * that ends there overlaps the drawn edge, so no pixel falls between the two and shows as a dark line.
   */
  overlap = 0;

  constructor(private readonly globe: THREE.Mesh) {
    super(new THREE.BufferGeometry(), globe.material);
    this.name = 'globe-limb';
    this.visible = false;
    this.frustumCulled = false;
    this.matrixAutoUpdate = false;
    this.raycast = () => {};
  }

  /** Bytes of its vertex and index buffers; none until a view needs the strip. */
  get bytes(): number {
    const { attributes, index } = this.geometry;
    return Object.values(attributes).reduce((sum, a) => sum + a.array.byteLength, index?.array.byteLength ?? 0);
  }

  private allocate(columns: number): void {
    if (columns <= this.capacity) return;
    this.capacity = Math.min(MAX_COLUMNS, 2 ** Math.ceil(Math.log2(Math.max(64, columns))));
    // A new size needs new GPU buffers, which Three.js makes only for a new geometry.
    this.geometry.dispose();
    this.geometry = new THREE.BufferGeometry();
    const count = this.capacity * 2 * (ROWS + 1), index = new Uint16Array(this.capacity * ROWS * 6);
    for (const [name, size] of [['position', 3], ['normal', 3], ['uv', 2]] as const) {
      this.geometry.setAttribute(name, new THREE.BufferAttribute(new Float32Array(count * size), size).setUsage(THREE.DynamicDrawUsage));
    }
    // Each column owns its vertices, so the map's seam falls between two of them.
    for (let column = 0, k = 0; column < this.capacity; column++) {
      for (let row = 0; row < ROWS; row++) {
        const a = column * 2 * (ROWS + 1) + row, b = a + ROWS + 1;
        for (const v of [a, a + 1, b, b, a + 1, b + 1]) index[k++] = v;
      }
    }
    this.geometry.setIndex(new THREE.BufferAttribute(index, 1));
  }

  /** Refit to one camera. `pixelAngle` is the angle of its central pixel, `viewAngle` the widest from its axis to a corner. */
  update(camera: THREE.Camera, pixelAngle: number, viewAngle: number): void {
    const { geometry } = this.globe;
    this.overlap = 0;
    this.visible = this.globe.visible && geometry instanceof THREE.SphereGeometry;
    if (!this.visible) return;
    const { radius: R, widthSegments, heightSegments } = (geometry as THREE.SphereGeometry).parameters;
    this.globe.updateWorldMatrix(true, false);
    this.toLocal.copy(this.globe.matrixWorld).invert();
    // In the globe's own space the ellipsoid is a sphere, and lines stay lines.
    const eye = this.eye.setFromMatrixPosition(camera.matrixWorld).applyMatrix4(this.toLocal);
    const d = eye.length();
    const inner = R * Math.cos(Math.PI / widthSegments) * Math.cos(Math.PI / (2 * heightSegments));
    this.overlap = d > R ? Math.max(0, R - d * Math.sin(Math.max(0, Math.asin(R / d) - 0.75 * pixelAngle))) : 0;
    if (d <= R || (R - inner) / d < 0.1 * pixelAngle) { this.visible = false; return; }
    this.material = this.globe.material;
    this.onBeforeRender = this.globe.onBeforeRender;
    this.renderOrder = this.globe.renderOrder;
    this.layers.mask = this.globe.layers.mask;
    // Near the planet its vertices count from the eye: low over the ground, 32 bits resolve too little from the centre.
    const near = d < 4 * R;
    this.matrix.copy(this.globe.matrix);
    this.matrixWorld.copy(this.globe.matrixWorld);
    if (near) for (const m of [this.matrix, this.matrixWorld]) m.multiply(new THREE.Matrix4().makeTranslation(eye));
    const forward = camera.getWorldDirection(this.forward).transformDirection(this.toLocal);
    const key = [eye.x, eye.y, eye.z, pixelAngle, viewAngle, forward.x, forward.y, forward.z, geometry.id];
    if (key.some((v, i) => v !== this.key[i])) { this.key = key; this.drawn = this.fit(R, d, inner, near, forward, pixelAngle, viewAngle); }
    this.visible = this.drawn;
  }

  /** Sample the strip; false if the view does not reach it. */
  private fit(R: number, d: number, inner: number, near: boolean, forward: THREE.Vector3, pixelAngle: number, viewAngle: number): boolean {
    const w = this.eye.clone().divideScalar(d);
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
      // Close up, only the part near the view. Flattening distorts angles by less than the margin. A narrow lens
      // can see the strip with the horizon itself outside the picture, hence the strip's width.
      const off = Math.acos(THREE.MathUtils.clamp(-forward.dot(w), -1, 1));
      const reach = (Math.cos(Math.min(Math.PI, viewAngle * 1.3 + Math.asin(sinLimb) - Math.asin(inner / d))) - Math.cos(off) * cosLimb) / Math.max(1e-12, Math.sin(off) * sinLimb);
      if (reach >= 1) return false;
      if (reach > -1) half = Math.min(Math.PI, Math.acos(reach) * 1.2 + step);
    }
    const columns = Math.min(MAX_COLUMNS, Math.ceil(2 * half / step));
    this.allocate(columns);
    const edge = trianglesEdge((this.globe.geometry.getAttribute('position') as THREE.BufferAttribute).array, u, v, w, d, Math.tan(Math.asin(inner / d)));

    const [p, n, t] = ['position', 'normal', 'uv'].map(name => (this.geometry.getAttribute(name) as THREE.BufferAttribute).array);
    const above = (d - R) * (d + R), last = Math.sqrt(above), to = Math.asin(sinLimb);
    let i = 0;
    for (let column = 0; column < columns; column++) {
      for (let side = 0; side < 2; side++) {
        const azimuth = -half + 2 * half * (column + side) / columns, c = Math.cos(azimuth), s = Math.sin(azimuth);
        const ex = u.x * c + v.x * s, ey = u.y * c + v.y * s, ez = u.z * c + v.z * s;
        // The first sight line, and its distance to the near side. From there to the horizon in equal distances.
        const from = Math.min(to, Math.max(0, Math.atan(edge(azimuth)) - LAP_PX * pixelAngle)), b = d * Math.sin(from);
        const first = from === to ? last : above / (d * Math.cos(from) + Math.sqrt(Math.max(0, R * R - b * b)));
        for (let row = 0; row <= ROWS; row++, i++) {
          const distance = first + (last - first) * row / ROWS;
          // The point at that distance, by its height along w under the eye and its offset along e.
          const drop = (above + distance * distance) / (2 * d), hitW = d - drop, hitE = Math.sqrt(Math.max(0, R * R - hitW * hitW));
          const x = (ex * hitE + w.x * hitW) / R, y = (ey * hitE + w.y * hitW) / R, z = (ez * hitE + w.z * hitW) / R;
          n[i * 3] = x; n[i * 3 + 1] = y; n[i * 3 + 2] = z;
          const far = 1 + Math.min(BEHIND, 1e-4 * R / distance), e = hitE * far, a = near ? -drop * far : d - drop * far;
          p[i * 3] = ex * e + w.x * a; p[i * 3 + 1] = ey * e + w.y * a; p[i * 3 + 2] = ez * e + w.z * a;
          // SphereGeometry's own map coordinates; the second side stays next to the first across the seam.
          let lon = Math.atan2(z, -x) / (2 * Math.PI); lon -= Math.floor(lon);
          if (side) { const beside = t[(i - ROWS - 1) * 2]; lon += Math.round(beside - lon); }
          t[i * 2] = lon; t[i * 2 + 1] = 1 - Math.acos(THREE.MathUtils.clamp(y, -1, 1)) / Math.PI;
        }
      }
    }
    this.geometry.setDrawRange(0, columns * ROWS * 6);
    for (const name of ['position', 'normal', 'uv']) {
      const attribute = this.geometry.getAttribute(name) as THREE.BufferAttribute;
      attribute.clearUpdateRanges();
      attribute.addUpdateRange(0, i * attribute.itemSize);
      attribute.needsUpdate = true;
    }
    return true;
  }

  dispose(): void { this.geometry.dispose(); }
}

/**
 * The drawn edge of a globe's triangles around the axis from the eye to its centre: the tangent of its angle
 * from that axis, by azimuth in (u, v). The globe is convex, so this is the convex hull of its vertices as the
 * eye sees them. `inner` is the tangent of a cone that lies inside the globe everywhere.
 */
function trianglesEdge(points: ArrayLike<number>, u: THREE.Vector3, v: THREE.Vector3, w: THREE.Vector3, d: number, inner: number): (azimuth: number) => number {
  const ring: [x: number, y: number, azimuth: number][] = [];
  for (let i = 0; i < points.length; i += 3) {
    const a = points[i], b = points[i + 1], c = points[i + 2], z = d - (a * w.x + b * w.y + c * w.z);
    const x = (a * u.x + b * u.y + c * u.z) / z, y = (a * v.x + b * v.y + c * v.z) / z;
    if (x * x + y * y >= inner * inner) ring.push([x, y, Math.atan2(y, x)]);
  }
  ring.sort((a, b) => a[2] - b[2]);
  // Start from the outermost point, which is on the hull, and go round once.
  let start = 0;
  ring.forEach((q, i) => { if (Math.hypot(q[0], q[1]) > Math.hypot(ring[start][0], ring[start][1])) start = i; });
  const hull: typeof ring = [];
  for (let i = 0; i <= ring.length; i++) {
    const q = ring[(start + i) % ring.length];
    while (hull.length > 1) {
      const [a, b] = hull.slice(-2);
      if ((b[0] - a[0]) * (q[1] - b[1]) - (b[1] - a[1]) * (q[0] - b[0]) > 0) break;
      hull.pop();
    }
    hull.push(q);
  }
  hull.pop();
  hull.sort((a, b) => a[2] - b[2]);
  return azimuth => {
    const c = Math.cos(azimuth), s = Math.sin(azimuth), at = Math.atan2(s, c);
    let low = 0, high = hull.length;
    while (low < high) { const mid = (low + high) >> 1; if (hull[mid][2] <= at) low = mid + 1; else high = mid; }
    const a = hull[(low + hull.length - 1) % hull.length], b = hull[low % hull.length];
    const ex = b[0] - a[0], ey = b[1] - a[1], across = c * ey - s * ex;
    return across > 0 ? Math.max(inner, (a[0] * ey - a[1] * ex) / across) : inner;
  };
}
