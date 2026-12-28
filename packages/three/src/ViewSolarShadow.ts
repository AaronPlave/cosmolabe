import * as THREE from 'three';
import {
  footprintLevels, type ClipmapLevelConfig, type SolarShadowClipmap, type SolarShadowDebugMode, type SolarShadowFrame,
  type SolarShadowQuality, type SolarShadowState, type SolarShadowStatus, type SolarShadowUniforms,
} from './SolarShadowClipmap.js';

type Direction = [number, number, number];
/** A following view starts its next clipmap this far from the current anchor, and anchors it this far ahead. */
const NEXT_ANCHOR_DEG = 5;
const NEXT_ANCHOR_LEAD_DEG = 4;
/** From here a partly built next clipmap is better than the current one. */
const ANCHOR_LIMIT_DEG = 10;

/** Diagnostics for one view's terrain shadow. */
export interface ViewSolarShadowStatus {
  view: 'main' | 'instrument';
  /** The tile programs are sampling this view's maps right now (between passes: the main view's). */
  bound: boolean;
  enabled: boolean;
  tier: 'near' | 'orbital';
  /** Over ground points spread across the view's image; null when the image has no such ground. */
  footprint: {
    samples: number;
    /** Fraction some level holds; fraction held at the detail intended there; fraction limited by the source's spacing. */
    covered: number; resolved: number; sourceLimited: number;
    texelKm: { finest: number | null; median: number | null };
    /** Median spacing of the source terrain's samples there, the half-extent of the imaged ground, and one displayed pixel. */
    sourceKm: number | null; halfKm: number; pixelKm: number;
  } | null;
  /** Fraction of the outermost level, where distant occluders are, with no source terrain. */
  unknownFraction: number;
  /** A replacement clipmap (new anchor or levels) is being filled while this one draws. */
  replacing: boolean;
  /** Largest angle between the Sun and the Sun a horizon map was drawn for, degrees. */
  sunLagDeg: number | null;
  /**
   * `ready` only when the imaged ground has its intended detail and its occluders are known. `source-limited`: it has,
   * but the terrain's samples are so far apart that relief inside this image is missing, so its shadows are too.
   */
  state: SolarShadowState | 'source-limited';
  clipmap: SolarShadowStatus;
}

/**
 * One view's terrain solar shadow: its clipmap and optional orbital tier, placed
 * and expressed for that view's camera alone. A clipmap's lookup matrices are in
 * its camera's view space and its levels are centred on what that camera sees,
 * so two views never share one: each would read the other's ground.
 *
 * With `makeNear` the view follows a footprint (`SolarShadowFrame.footprint`):
 * its levels are fitted to the image, and because a clipmap must start over on a
 * new anchor every few hundred km, the next one is filled while this one draws.
 */
export class ViewSolarShadow {
  private drawing: SolarShadowClipmap;
  private next: SolarShadowClipmap | null = null;
  private allowed = true;
  /** Set by `restart`, for the clipmaps made after it too. */
  private budgetMs: number | null = null;
  private readonly baseLevels: readonly ClipmapLevelConfig[];

  constructor(private _near: SolarShadowClipmap, readonly orbital: SolarShadowClipmap | null,
    private readonly makeNear?: (levels: readonly ClipmapLevelConfig[]) => SolarShadowClipmap,
    private readonly sourceCellKm?: (direction: Direction) => number) {
    this.drawing = _near;
    this.baseLevels = _near.levelConfigs;
  }

  get near(): SolarShadowClipmap { return this._near; }
  /** The tier this view draws at its current altitude. */
  get uniforms(): SolarShadowUniforms { return this.drawing.uniforms; }
  get status(): SolarShadowStatus { return this.drawing.status; }
  /** It can use build time now. */
  get building(): boolean { return this.allowed && (this.drawing.building || this.next?.building === true); }

  /** See `SolarShadowClipmap.restart`. */
  restart(budgetMs: number): void {
    this.budgetMs = budgetMs;
    this.drop();
    // Levels fitted to the last footprint would bias the next fit.
    if (this.makeNear) { const made = this.make(this.baseLevels); this._near.dispose(); this._near = made; if (this.drawing !== this.orbital) this.drawing = made; } else this._near.restart(budgetMs);
    this.orbital?.restart(budgetMs);
  }
  /** What it draws is final for this view, Sun and loaded terrain. */
  get settled(): boolean { return !this.allowed || (this.drawing.settled && !this.next); }

  /** `budgetShare`: this view's part of the frame's build budget (see `SolarShadowClipmap.update`). */
  update(frame: SolarShadowFrame, bodyRadiusKm: number, renderer: THREE.WebGLRenderer | null, budgetShare = 1): void {
    const { orbital } = this;
    const altitude = frame.camera.position.distanceTo(frame.bodyPosition) / frame.scaleFactor - bodyRadiusKm;
    const nearLimit = this._near.maxAltitudeKm;
    if (frame.footprint && this.makeNear && this.allowed && altitude <= nearLimit) this.follow(frame);
    const near = this._near;
    if (orbital) {
      const blendKm = Math.max(1e-6, Math.min(24, Math.abs(nearLimit) / 2, (orbital.maxAltitudeKm - nearLimit) / 2));
      this.drawing = altitude > nearLimit ? orbital : near;
      this.setActive(this.allowed);
      // Fade through the stable reference horizon where the two resolutions exchange ownership.
      this.drawing.uniforms.strength.value = THREE.MathUtils.clamp(
        Math.min(Math.abs(altitude - nearLimit), orbital.maxAltitudeKm - altitude) / blendKm, 0, 1);
    } else this.drawing = near;
    // What is drawn must keep covering the image before its replacement gets time.
    const urgent = this.next !== null && this.drawing.buildingCoverage;
    const share = this.next?.building && this.drawing.building && !urgent ? budgetShare / 2 : budgetShare;
    this.drawing.update(frame, undefined, share);
    if (renderer) this.drawing.renderHorizons(renderer);
    if (this.next) {
      this.next.update(frame, undefined, urgent ? 0 : share);
      if (renderer) this.next.renderHorizons(renderer);
    }
  }

  /** Keep a clipmap with the right levels and a near enough anchor in front, preparing the next one behind it. */
  private follow(frame: SolarShadowFrame): void {
    const p = (frame.focus ?? frame.camera.position).clone().sub(frame.bodyPosition)
      .applyQuaternion(frame.bodyToScene.clone().invert()).normalize();
    const focus: Direction = [p.x, p.y, p.z];
    const current = this._near.levelConfigs;
    const levels = footprintLevels(this.baseLevels, frame.footprint!.pixelKm, this.sourceCellKm?.(focus) ?? 0, current);
    const refit = levels.some((l, i) => Math.abs(l.halfKm - current[i].halfKm) > 1e-6 * l.halfKm);
    const angle = this._near.anchorAngleDeg(focus);
    const { halfKm } = frame.footprint!;
    if (this.next) {
      const nextAngle = this.next.anchorAngleDeg(focus);
      if (nextAngle !== null && nextAngle > 2 * ANCHOR_LIMIT_DEG) this.drop();
      else if (this.next.canReplace(this._near, halfKm) || (angle !== null && angle > (this.next.canReplace(this._near, halfKm, true) ? 1 : 2) * ANCHOR_LIMIT_DEG)) {
        this._near.dispose();
        this._near = this.next;
        this.next = null;
      }
      return;
    }
    // Nothing here is worth keeping: a first frame, or a jump across the body.
    if (angle === null || angle > 2 * ANCHOR_LIMIT_DEG || !this._near.usable) {
      if (refit) { this._near.dispose(); this._near = this.make(levels); }
      return;
    }
    if (!refit && angle < NEXT_ANCHOR_DEG) return;
    this.next = this.make(levels);
    // Anchor ahead of the moving ground, so the next one lasts.
    const from = new THREE.Vector3(...this._near.anchorDirection!), axis = from.cross(p.clone());
    if (angle >= NEXT_ANCHOR_DEG) p.applyAxisAngle(axis.normalize(), THREE.MathUtils.degToRad(NEXT_ANCHOR_LEAD_DEG));
    this.next.anchorAt([p.x, p.y, p.z]);
  }

  private make(levels: readonly ClipmapLevelConfig[]): SolarShadowClipmap {
    const made = this.makeNear!(levels);
    if (this.budgetMs !== null) made.restart(this.budgetMs);
    made.setQuality(this._near.quality);
    made.setDebug(this._near.uniforms.debug.value as SolarShadowDebugMode);
    return made;
  }
  private drop(): void { this.next?.dispose(); this.next = null; }

  /** Diagnostics over body-fixed directions spread across the view's image. */
  describe(view: 'main' | 'instrument', directions: readonly Direction[], { halfKm, pixelKm }: { halfKm: number; pixelKm: number }, bound: boolean): ViewSolarShadowStatus {
    const clipmap = this.status, enabled = this.uniforms.enabled.value > 0.5 && this.uniforms.strength.value > 0;
    const points = this.drawing.coverage(directions).filter(c => c !== null), n = directions.length;
    const texels = points.map(c => c.texelKm).filter(t => t !== null).sort((a, b) => a - b);
    const sources = points.flatMap(c => c.texelKm === null ? [] : [c.sourceKm]).sort((a, b) => a - b);
    const sourceKm = sources[sources.length >> 1] ?? null;
    const footprint = n === 0 ? null : {
      samples: n, covered: texels.length / n,
      resolved: points.filter(c => c.texelKm !== null && c.texelKm <= 1.01 * c.intendedTexelKm).length / n,
      sourceLimited: points.filter(c => c.texelKm !== null && c.sourceKm > c.texelKm).length / n,
      texelKm: { finest: texels[0] ?? null, median: texels[texels.length >> 1] ?? null }, sourceKm, halfKm, pixelKm,
    };
    const lags = clipmap.levels.flatMap(l => l.valid && l.horizonSunLagDeg !== null ? [l.horizonSunLagDeg] : []);
    const unknownFraction = clipmap.levels[clipmap.levels.length - 1].unknownFraction;
    const off = clipmap.state === 'off' || clipmap.state === 'out-of-range';
    const state = off || !footprint ? clipmap.state
      : footprint.resolved < 0.95 || !enabled ? (this.building || footprint.covered < 0.95 ? 'building' : 'partial')
        : unknownFraction > 0.02 ? 'partial' : sourceKm !== null && sourceKm > halfKm / 4 ? 'source-limited' : 'ready';
    return { view, bound, enabled, tier: this.drawing === this.orbital ? 'orbital' : 'near', footprint, unknownFraction,
      replacing: this.next !== null, sunLagDeg: lags.length ? Math.max(...lags) : null, state, clipmap };
  }

  setActive(active: boolean): void {
    this.allowed = active;
    this._near.setActive(active && this.drawing !== this.orbital);
    this.next?.setActive(active && this.drawing !== this.orbital);
    this.orbital?.setActive(active && this.drawing === this.orbital);
  }
  setQuality(quality: SolarShadowQuality): void {
    for (const clipmap of [this._near, this.next, this.orbital]) clipmap?.setQuality(quality);
  }
  setDebug(mode: SolarShadowDebugMode): void {
    for (const clipmap of [this._near, this.next, this.orbital]) clipmap?.setDebug(mode);
  }
  dispose(): void {
    for (const clipmap of [this._near, this.next, this.orbital]) clipmap?.dispose();
  }
}

/** The uniform objects a surface's programs are compiled with; `bindSolarShadow` points them at the view being drawn. */
export function createSolarShadowBinding(from: SolarShadowUniforms): SolarShadowUniforms {
  return Object.fromEntries(Object.entries(from)
    .map(([name, u]) => [name, typeof u === 'boolean' ? u : { value: u.value }])) as unknown as SolarShadowUniforms;
}

export function bindSolarShadow(binding: SolarShadowUniforms, from: SolarShadowUniforms): void {
  for (const key of Object.keys(from) as (keyof SolarShadowUniforms)[]) {
    const source = from[key], dest = binding[key];
    if (typeof source !== 'boolean' && typeof dest !== 'boolean') (dest as { value: unknown }).value = source.value;
  }
}
