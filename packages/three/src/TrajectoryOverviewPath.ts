import * as THREE from 'three';

/**
 * A body's display-only, whole-mission path (#440, #448): precomputed samples
 * drawn as one static polyline per segment, independent of the epoch.
 *
 * It is a picture, not a position source. Three rules keep it honest next to
 * the authoritative live trail:
 *
 * - it is never pickable and never a body, so nothing can select, track,
 *   measure or search it;
 * - it is hidden over the span the live trail and lead are drawing (no doubled
 *   or diverging line where exact geometry is on screen);
 * - it is a zoomed-out view: within `showBeyond` km of its center the whole
 *   segment fades away, and the live trail is the picture;
 * - it fades out near the camera, inside `fadeNear` km of each vertex, where
 *   the sampling error of the precomputed path could be visible.
 */
export class TrajectoryOverviewPath extends THREE.Line {
  /** Center-relative offsets in the world frame, km, per vertex. */
  private readonly offsets: Float64Array;
  private readonly epochs: Float64Array;
  private readonly positions: Float32Array;
  private readonly colors: Float32Array;
  private readonly rgb: [number, number, number];

  constructor(
    readonly bodyName: string,
    readonly centerName: string,
    epochs: readonly number[],
    offsetsKm: Float64Array,
    color: [number, number, number],
    private readonly opacity: number,
    private readonly fadeNear: number,
    private readonly showBeyond = 0,
  ) {
    const n = epochs.length;
    const geometry = new THREE.BufferGeometry();
    const positions = new Float32Array(n * 3);
    const colors = new Float32Array(n * 4);
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3).setUsage(THREE.DynamicDrawUsage));
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 4).setUsage(THREE.DynamicDrawUsage));
    const material = new THREE.LineBasicMaterial({ toneMapped: false, vertexColors: true, transparent: true, depthWrite: false });
    super(geometry, material);
    this.offsets = offsetsKm;
    this.epochs = Float64Array.from(epochs);
    this.positions = positions;
    this.colors = colors;
    this.rgb = color;
    this.frustumCulled = false;
    this.renderOrder = -1;
  }

  /** Display only: a ray never hits it. */
  override raycast(): void {}

  /**
   * Place the path for this frame.
   *
   * @param centerOffsetKm the center's position relative to the floating origin, km
   * @param cameraKm the camera relative to the floating origin, km
   * @param liveSpans epoch spans the live trail/lead currently draw: hidden here
   */
  place(
    centerOffsetKm: readonly [number, number, number],
    scale: number,
    cameraKm: readonly [number, number, number],
    liveSpans: readonly (readonly [number, number])[],
  ): void {
    const { offsets, epochs, positions, colors, rgb } = this;
    const n = epochs.length;
    const near = this.fadeNear;
    let level = 1;
    if (this.showBeyond > 0) {
      const d0 = Math.hypot(centerOffsetKm[0] - cameraKm[0], centerOffsetKm[1] - cameraKm[1], centerOffsetKm[2] - cameraKm[2]);
      const f = Math.min(1, Math.max(0, (d0 - this.showBeyond / 3) / (this.showBeyond * 2 / 3)));
      level = f * f * (3 - 2 * f);
    }
    this.visible = level > 0;
    if (!this.visible) return;
    for (let i = 0; i < n; i++) {
      const x = offsets[i * 3] + centerOffsetKm[0];
      const y = offsets[i * 3 + 1] + centerOffsetKm[1];
      const z = offsets[i * 3 + 2] + centerOffsetKm[2];
      positions[i * 3] = x * scale;
      positions[i * 3 + 1] = y * scale;
      positions[i * 3 + 2] = z * scale;
      let a = this.opacity * level;
      const t = epochs[i];
      for (const [s, e] of liveSpans) {
        if (t >= s && t <= e) {
          a = 0;
          break;
        }
      }
      if (a > 0 && near > 0) {
        const d = Math.hypot(x - cameraKm[0], y - cameraKm[1], z - cameraKm[2]);
        // 0 inside fadeNear, 1 beyond three times it.
        const f = Math.min(1, Math.max(0, (d - near) / (2 * near)));
        a *= f * f * (3 - 2 * f);
      }
      colors[i * 4] = rgb[0];
      colors[i * 4 + 1] = rgb[1];
      colors[i * 4 + 2] = rgb[2];
      colors[i * 4 + 3] = a;
    }
    this.geometry.attributes.position.needsUpdate = true;
    this.geometry.attributes.color.needsUpdate = true;
  }

  dispose(): void {
    this.geometry.dispose();
    (this.material as THREE.Material).dispose();
  }
}
