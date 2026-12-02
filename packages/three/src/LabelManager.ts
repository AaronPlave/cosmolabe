import * as THREE from 'three';
import { EmphasisClock, stepEmphasis } from './emphasisFade.js';
import type { Body } from '@cosmolabe/core';
import type { BodyMesh } from './BodyMesh.js';
import type { ScreenRect } from './EventCallout.js';
import { labelOverlaps } from './annotations/PersistentLabels.js';

export interface LabelManagerOptions {
  /** Font size in pixels */
  fontSize?: number;
  /** Scale factor for label size in scene */
  labelScale?: number;
  /** Disable the screen-space collision pass that hides overlapping lower-priority labels. */
  disableCollision?: boolean;
  /**
   * Minimum gap between the body's screen-projected silhouette and its label,
   * in pixels. Acts as a floor so labels for tiny markers (spacecraft dots,
   * ground station pins) hug their visual instead of being pushed to the
   * stale `displayRadius`. Default 12.
   */
  minLabelOffsetPx?: number;
  /**
   * Start fading the label once the body's on-screen silhouette grows beyond
   * this many pixels (NASA Eyes-style — once the body is clearly identifiable
   * by shape, the label becomes clutter). Applied only to bodies with a
   * visible silhouette (Globe + Mesh). Default 80.
   */
  selfSizeFadeStartPx?: number;
  /**
   * Fully hide the label once the body's silhouette exceeds this many pixels.
   * Linear fade between `selfSizeFadeStartPx` and this value. Default 200.
   */
  selfSizeFadeEndPx?: number;
}

/**
 * Where a label sits relative to its body. `right` is the default; pinned
 * labels move to another slot rather than draw on top of a higher-priority
 * label or a reserved annotation.
 */
type LabelSlot = 'right' | 'below' | 'above' | 'left';
const ALTERNATE_SLOTS: readonly LabelSlot[] = ['below', 'above', 'left'];

/** A screen rectangle in CSS pixels — the same contract every annotation layer uses. */
export type LabelScreenRect = ScreenRect;

/**
 * The renderer's backing store: drawing-buffer size in device pixels and the
 * device-pixel ratio it was sized with. Labels are rasterized and placed on
 * this grid so each texel lands on exactly one device pixel.
 */
export interface LabelDeviceViewport {
  width: number;
  height: number;
  pixelRatio: number;
}

interface LabelEntry {
  sprite: THREE.Sprite;
  bodyMesh: BodyMesh;
  priority: number;
  // Device-pixel ratio this entry's canvas texture was rasterized for. The
  // canvas is drawn at exactly `fontSize · labelScale · texPixelRatio` px so
  // that, once the sprite is snapped to the device-pixel grid, texture
  // sampling is an identity copy (no minification, no sub-pixel smear).
  texPixelRatio: number;
  // Scratch fields updated each frame by update() so the collision pass
  // doesn't reproject.
  screenX: number;
  screenY: number;
  widthPx: number;
  heightPx: number;
  occlusionOpacity: number;
  // Smoothed 0..1 fade governing the collision pass — independent of the
  // occlusion fade so the two smoothings don't fight in steady state. 1 =
  // fully visible w.r.t. collisions; 0 = fully hidden by an overlapping
  // higher-priority label.
  collisionFade: number;
  // 0..1 NASA-Eyes-style fade: 1 when the body is small enough to need a
  // label, 0 once it's visually identifiable by its own silhouette. Computed
  // each frame from the projected screen size. Final material.opacity =
  // occlusionOpacity * collisionFade * selfSizeFade * opacityMultiplier.
  selfSizeFade: number;
  // Caller-controlled multiplier on top of the automated fades. Used by
  // host apps to dim non-selected labels alongside their non-selected
  // markers / trajectories without fighting the automated occlusion +
  // collision + self-size fades. Default 1 (no effect).
  opacityMultiplier: number;
  // Hover emphasis multiplier on final opacity. Every label sits at a slightly
  // reduced baseline (`_baseLabelOpacity`) so the hovered one — bumped to 1 —
  // stands out by getting brighter rather than by dimming everything else.
  // Opacity-only: label size and weight never change on hover. Eases toward
  // `emphasisTarget` each frame.
  emphasisOpacity: number;
  emphasisTarget: number;
  // Screen-space offset from the body center to the default slot, and the
  // world size of one pixel at the body's depth — enough to move the label
  // to another slot in the collision pass without reprojecting.
  offsetPx: number;
  worldPerPx: number;
  slot: LabelSlot;
  // Drawn box after slot placement: left edge and vertical center.
  boxX0: number;
  boxCY: number;
  // Stable (hysteresis) "this label is actually being shown" decision, for
  // annotations that must stay coordinated with it (position glyphs, #337).
  // Derived from the intent channels only — collision, self-size and the user's
  // show/hide — never from momentary occlusion, so it does not flicker.
  legible: boolean;
  /** Consecutive frames the intent has held above the on-mark / below the off-mark (dwell). */
  legibleOnFrames: number;
  legibleOffFrames: number;
}

/** Priority for keeping a label visible when bboxes overlap. Higher wins. */
function priorityFor(body: Body): number {
  switch (body.classification) {
    case 'star': return 100;
    case 'planet': return 95;
    case 'moon': return 85;
    case 'spacecraft': return 80;
    case 'asteroid':
    case 'comet': return 70;
    case 'instrument': return 0; // already hidden in update()
    case 'barycenter': return 20;
    case 'other': return 50; // ground stations, surface infrastructure
    default: return 60;
  }
}

export class LabelManager {
  private readonly labels = new Map<string, LabelEntry>();
  private readonly fontSize: number;
  private readonly labelScale: number;
  private readonly disableCollision: boolean;
  private readonly minLabelOffsetPx: number;
  private readonly selfSizeFadeStartPx: number;
  private readonly selfSizeFadeEndPx: number;
  private readonly right = new THREE.Vector3();
  private readonly up = new THREE.Vector3();
  private static readonly _ray = new THREE.Vector3();
  private static readonly _toOccluder = new THREE.Vector3();
  private readonly _projected = new THREE.Vector3();
  private readonly _corner = new THREE.Vector3();
  private readonly _bodyScreen = new THREE.Vector3();
  private readonly _pinnedNames = new Set<string>();
  private _trackedName: string | null = null;
  // Hover highlight: at most one label highlighted at a time. `_hoverPinned`
  // tracks whether *we* pinned it (so un-highlight only unpins if a host's
  // selection didn't also pin the same label).
  private _highlightedName: string | null = null;
  private readonly _emphasisClock = new EmphasisClock();
  private _hoverPinned: string | null = null;
  private _globalVisible = true;
  private _reserved: LabelScreenRect[] = [];
  private readonly _reservationSources = new Map<string, LabelScreenRect[]>();
  private _contextRects: LabelScreenRect[] = [];
  // Device-pixel ratio label textures are currently rasterized for. Kept in
  // step with the renderer's backing store by update().
  private _pixelRatio = LabelManager.windowPixelRatio();
  private readonly _snapView = new THREE.Vector3();

  constructor(_container: HTMLElement, options: LabelManagerOptions = {}) {
    this.fontSize = options.fontSize ?? 12;
    this.labelScale = options.labelScale ?? 1;
    this.disableCollision = options.disableCollision ?? false;
    this.minLabelOffsetPx = options.minLabelOffsetPx ?? 12;
    this.selfSizeFadeStartPx = options.selfSizeFadeStartPx ?? 80;
    this.selfSizeFadeEndPx = options.selfSizeFadeEndPx ?? 200;
  }

  addLabel(bodyMesh: BodyMesh): void {
    const name = bodyMesh.body.name;
    const color = this.labelColorString(bodyMesh.body);

    // Rasterize at the exact device-pixel size the text will occupy (see
    // texFontSizePx). update() sizes the sprite to the canvas 1:1 and snaps it
    // to the device-pixel grid, so the text is as sharp as browser-native HTML.
    const texture = this.createTextTexture(name, color, this.texFontSizePx());
    const material = new THREE.SpriteMaterial({
      map: texture,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      sizeAttenuation: false,
    });
    const sprite = new THREE.Sprite(material);

    // Placeholder scale — update() rewrites this every frame with the formula
    // that maps fontSize px to NDC for the current viewport + FOV.
    const aspect = texture.image.width / texture.image.height;
    const height = this.fontSize / 600;
    sprite.scale.set(height * aspect, height, 1);
    sprite.center.set(0, 0.5); // anchor at left-center

    sprite.renderOrder = 999;
    sprite.layers.set(2); // OVERLAY_LAYER — excluded from instrument PiP

    this.labels.set(name, {
      sprite,
      bodyMesh,
      priority: priorityFor(bodyMesh.body),
      texPixelRatio: this._pixelRatio,
      screenX: 0,
      screenY: 0,
      widthPx: 0,
      heightPx: 0,
      occlusionOpacity: 1,
      collisionFade: 1,
      selfSizeFade: 1,
      opacityMultiplier: 1,
      emphasisOpacity: LabelManager._baseLabelOpacity,
      emphasisTarget: LabelManager._baseLabelOpacity,
      offsetPx: 0,
      worldPerPx: 0,
      slot: 'right',
      boxX0: 0,
      boxCY: 0,
      legible: false,
      legibleOnFrames: 0,
      legibleOffFrames: 0,
    });
  }

  setLabelVisible(name: string, visible: boolean): void {
    const entry = this.labels.get(name);
    if (entry) entry.sprite.visible = visible && this._globalVisible;
  }

  /** The show/hide choice for one object's label; null when it has none. */
  isLabelVisible(name: string): boolean | null {
    const entry = this.labels.get(name);
    return entry ? entry.sprite.visible : null;
  }

  /**
   * The camera-tracked body. Like a selected one it keeps a readable label:
   * exempt from collision hiding and the self-size fade, so a tracked entity
   * never loses its identity at any zoom (unless truly occluded).
   */
  setTrackedName(name: string | null): void {
    this._trackedName = name;
  }

  /** Pinned by the host (selection / event highlight), by hover, or tracked. */
  private isPinned(name: string): boolean {
    return this._pinnedNames.has(name) || name === this._trackedName;
  }

  /**
   * Whether this entity is the user's focus: pinned by the host or tracked.
   * Transient hover pins do not count.
   */
  isFocused(name: string): boolean {
    return this.isLabelPinnedByHost(name) || name === this._trackedName;
  }

  /**
   * Stable view of a label for coordinated annotations: whether the label is
   * deliberately shown right now (not culled by collision/LOD) — with hysteresis
   * — its current occlusion fade, and whether labels are enabled for it at all.
   * `enabled` is false when the user turned labels off (the global switch, or
   * this body's own label); annotations tied to the label must
   * then be off too, even for a selected/tracked entity. Null for a body without
   * a label.
   */
  getLabelState(name: string): { legible: boolean; occlusion: number; enabled: boolean } | null {
    const entry = this.labels.get(name);
    if (!entry) return null;
    const enabled = this._globalVisible && entry.sprite.visible;
    return {
      legible: enabled && entry.legible,
      occlusion: entry.occlusionOpacity,
      enabled,
    };
  }

  /**
   * Whether the host pinned this label (selected/tracked focus). The transient
   * pin `setLabelHighlighted` adds while a body is hovered does not count, so
   * hover alone never reads as selection.
   */
  isLabelPinnedByHost(name: string): boolean {
    return this._pinnedNames.has(name) && this._hoverPinned !== name;
  }

  setAllVisible(visible: boolean): void {
    this._globalVisible = visible;
    for (const entry of this.labels.values()) {
      entry.sprite.visible = visible;
    }
  }

  /**
   * Set a multiplicative factor on this label's final opacity. Composes on
   * top of the automated occlusion / self-size / collision fades, so host
   * apps can dim non-selected labels (or boost a focused one) without
   * stomping the manager's internal fade logic. Default 1.
   */
  setLabelOpacityMultiplier(name: string, multiplier: number): void {
    const entry = this.labels.get(name);
    if (entry) entry.opacityMultiplier = multiplier;
  }

  /**
   * Pin a label so the collision pass never hides it (it still blocks lower-
   * priority labels from drawing over it). Use for the currently selected /
   * tracked body so the user's focus always reads, even if a higher-priority
   * planet would otherwise win the collision arbitration. Occlusion (label
   * behind a body) is unaffected — a pinned label still fades when geometry
   * blocks it.
   */
  setLabelPinned(name: string, pinned: boolean): void {
    if (pinned) this._pinnedNames.add(name);
    else this._pinnedNames.delete(name);
  }

  /**
   * Screen areas owned by a higher-priority annotation (an event callout, for
   * example). Labels yield to them exactly as to a higher-priority label: an
   * ordinary label fades, a pinned one moves to another slot. CSS pixels.
   */
  setReservedRects(rects: readonly LabelScreenRect[], source = 'event'): void {
    this._reservationSources.set(source, rects.map(rect => ({ ...rect })));
    this._reserved = [...this._reservationSources.values()].flat();
  }

  /** Contextual annotations yield to the same reservations and body-label boxes. */
  beginContextAnnotations(obstacles: readonly LabelScreenRect[] = []): void { this._contextRects = [...this._reserved, ...this.getScreenRects(), ...obstacles]; }
  getContextAnnotationRects(): readonly LabelScreenRect[] { return this._contextRects; }
  canReserveContextRect(rect: LabelScreenRect): boolean {
    return !this._contextRects.some(p => labelOverlaps(rect, p));
  }
  reserveContextRect(rect: LabelScreenRect): boolean {
    if (!this.canReserveContextRect(rect)) return false;
    this._contextRects.push(rect);
    return true;
  }

  /** Boxes of the labels currently drawn, for placing other annotations around them. */
  getScreenRects(): Array<LabelScreenRect & { name: string; pinned: boolean }> {
    const rects: Array<LabelScreenRect & { name: string; pinned: boolean }> = [];
    for (const [name, entry] of this.labels) {
      if (!entry.sprite.visible || !entry.sprite.parent) continue;
      if (entry.widthPx <= 0 || entry.heightPx <= 0) continue;
      if ((entry.sprite.material as THREE.SpriteMaterial).opacity < 0.05) continue;
      const halfH = entry.heightPx * 0.5;
      rects.push({
        name,
        pinned: this.isPinned(name),
        x0: entry.boxX0,
        x1: entry.boxX0 + entry.widthPx,
        y0: entry.boxCY - halfH,
        y1: entry.boxCY + halfH,
      });
    }
    return rects;
  }

  /** Clear all pinned labels (e.g. on selection clear). */
  clearPinnedLabels(): void {
    this._pinnedNames.clear();
  }

  /** Baseline opacity all labels render at, so the hovered one (bumped to 1)
   *  stands out by getting brighter rather than by dimming the rest. */
  private static readonly _baseLabelOpacity = 0.92;

  /**
   * Highlight a single label on hover (or pass null to clear). Opacity-only: the
   * hovered label keeps its exact size and weight, is bumped from the baseline
   * opacity to full, and is pinned so the collision / self-size fades can't hide
   * it while the user points at it. Single-slot — highlighting a new label
   * restores the previous one. Composes with host-set pins: un-highlight only
   * unpins if *we* pinned it.
   */
  setLabelHighlighted(name: string | null): void {
    if (this._highlightedName === name) return;

    // Restore the previously highlighted label's pin.
    const prev = this._highlightedName;
    if (prev && this._hoverPinned === prev) {
      this._pinnedNames.delete(prev);
      this._hoverPinned = null;
    }

    this._highlightedName = name;
    const entry = name ? this.labels.get(name) : undefined;
    if (name && !entry) this._highlightedName = null;

    // Hovered label → full opacity; everything else → baseline.
    for (const [n, e] of this.labels) {
      e.emphasisTarget =
        n === this._highlightedName ? 1 : LabelManager._baseLabelOpacity;
    }

    if (!entry) return;
    if (!this._pinnedNames.has(name!)) {
      this._pinnedNames.add(name!);
      this._hoverPinned = name;
    }
  }

  /**
   * Rebuild every label's canvas texture for a device-pixel ratio (default:
   * the current `window.devicePixelRatio`). update() does this on its own
   * whenever the renderer's backing-store ratio changes (window dragged to a
   * monitor with a different DPI, browser zoom); hosts that drive labels
   * without a device viewport may call it directly.
   */
  refreshTextures(pixelRatio = LabelManager.windowPixelRatio()): void {
    this._pixelRatio = pixelRatio;
    const textureFontSize = this.texFontSizePx();
    for (const entry of this.labels.values()) {
      if (entry.texPixelRatio === pixelRatio) continue;
      const mat = entry.sprite.material as THREE.SpriteMaterial;
      const oldMap = mat.map;
      mat.map = this.createTextTexture(
        entry.bodyMesh.body.name,
        this.labelColorString(entry.bodyMesh.body),
        textureFontSize,
      );
      mat.needsUpdate = true;
      entry.texPixelRatio = pixelRatio;
      oldMap?.dispose();
    }
  }

  removeLabel(name: string): void {
    const entry = this.labels.get(name);
    if (entry) {
      entry.sprite.removeFromParent();
      (entry.sprite.material as THREE.SpriteMaterial).map?.dispose();
      (entry.sprite.material as THREE.Material).dispose();
      this.labels.delete(name);
      this._pinnedNames.delete(name);
      if (this._highlightedName === name) this._highlightedName = null;
      if (this._hoverPinned === name) this._hoverPinned = null;
    }
  }

  /**
   * Per-frame layout. `rendererSize` is the canvas in CSS pixels; `device` is
   * its drawing buffer. Without `device` the buffer is assumed to be
   * `rendererSize × window.devicePixelRatio`.
   */
  update(
    bodyMeshes: BodyMesh[],
    camera: THREE.Camera,
    rendererSize: { width: number; height: number },
    device?: LabelDeviceViewport,
  ): void {
    if (!this._globalVisible) return;

    const pixelRatio = device?.pixelRatio ?? LabelManager.windowPixelRatio();
    const deviceViewport: LabelDeviceViewport = device ?? {
      width: Math.max(1, Math.floor(rendererSize.width * pixelRatio)),
      height: Math.max(1, Math.floor(rendererSize.height * pixelRatio)),
      pixelRatio,
    };
    // Re-rasterize when the backing store's DPR changed (monitor move, zoom).
    if (pixelRatio !== this._pixelRatio) this.refreshTextures(pixelRatio);

    const emphasisDt = this._emphasisClock.tick();
    const emphasisSpan = 1 - LabelManager._baseLabelOpacity;
    for (const entry of this.labels.values()) {
      entry.emphasisOpacity = stepEmphasis(entry.emphasisOpacity, entry.emphasisTarget, emphasisDt, emphasisSpan);
    }

    this.right.setFromMatrixColumn(camera.matrixWorld, 0).normalize();
    this.up.setFromMatrixColumn(camera.matrixWorld, 1).normalize();

    // Labels render at a fixed pixel size regardless of FOV or viewport size.
    // With sizeAttenuation=false, a sprite's on-screen size in device pixels
    // is scale · P[axis] · bufferSize / 2 (P = projection matrix diagonal).
    // Invert that so the quad covers exactly the texture's canvas in device
    // pixels — texel-for-pixel, so:
    //   - shrinking the window doesn't shrink the labels
    //   - changing FOV (zoom slider) doesn't shrink the labels
    //   - sampling never minifies (4x-oversampled textures drawn at DPR 1
    //     aliased differently at every sub-pixel offset — the intermittent
    //     "blurry label" in issue #350).
    const fov = (camera as THREE.PerspectiveCamera).fov ?? 60;
    const fovRad = (fov * Math.PI) / 180;
    const tanHalfFov = Math.tan(fovRad / 2);
    const heightPx = Math.max(rendererSize.height, 1);
    const proj = camera.projectionMatrix.elements;
    const pxPerScaleX = (Math.abs(proj[0]) * deviceViewport.width) / 2;
    const pxPerScaleY = (Math.abs(proj[5]) * deviceViewport.height) / 2;

    const camPos = camera.position;

    for (const entry of this.labels.values()) {
      const bm = entry.bodyMesh;
      const sprite = entry.sprite;
      const mat = sprite.material as THREE.SpriteMaterial;

      // Hide instrument labels (e.g. ISS NAC on Cassini) — they clutter at planet scale
      if (bm.body.classification === 'instrument') {
        sprite.visible = false;
        continue;
      }

      // Size the sprite to its canvas, one texel per device pixel. The text
      // em-square was rasterized at `fontSize * labelScale` CSS pixels, so it
      // lands at that size on screen — matching CSS sizing convention.
      const texture = mat.map!;
      const img = texture.image as { width: number; height: number };
      sprite.scale.set(img.width / pxPerScaleX, img.height / pxPerScaleY, 1);

      // Place the label outside the body's on-screen silhouette, measured in
      // **screen pixels** so it works for both planet-sized world bodies and
      // tiny screen-pixel markers (spacecraft dots, ground-station pins). The
      // legacy `displayRadius * scaleFactor` formula put the label at the body's
      // world-space radius, which for a SpacecraftMarker (displayRadius=50km,
      // visible footprint 10px) parked the label far off to the side at close
      // range. Convert distance + FOV to world-units-per-pixel at the body's
      // depth, place the label at max(silhouettePx + 4, minLabelOffsetPx).
      //
      // For bodies rendered by a custom BodyVisualizer (anything that's not a
      // built-in Globe/Mesh — e.g. SpacecraftMarker dots, GroundStation pins),
      // `displayRadius` doesn't match what the user sees: the visualizer
      // typically draws at constant screen-pixel size while displayRadius
      // stays at a body-frame km value. Skip the silhouette term for those
      // and rely on minLabelOffsetPx to hug the visualizer.
      const distToBody = bm.position.distanceTo(camPos);
      const worldPerPx = (2 * distToBody * tanHalfFov) / heightPx;
      // For Globe bodies (Earth, Moon, Sun, etc.), `displayRadius` correctly
      // characterizes the visible silhouette — they're spheres at full scale.
      // For Mesh-loaded bodies (GLB/OBJ models with arbitrary shape — Cassini's
      // booms, Clipper's solar panels), `displayRadius` only captures the
      // bbox max-extent half — which is invariant to orientation and undercount
      // the actual screen extent when the long axis isn't aligned with the
      // body's frame. Project the loaded model's local bbox corners to screen
      // each frame and take the max radial distance from the body center.
      let silhouettePx = 0;
      const isGlobe = bm.body.geometryType === 'Globe';
      const isMesh = bm.body.geometryType === 'Mesh' || bm.body.geometryType === 'Dsk' || bm.body.geometryType === 'TimeSwitched';
      if (isGlobe) {
        silhouettePx = (bm.displayRadius * bm.scaleFactor) / Math.max(worldPerPx, 1e-9);
      } else if (isMesh && bm.modelLocalBox && bm.modelContainer && bm.isModelVisible) {
        // Body center in screen pixels — corner offsets are measured from here.
        this._bodyScreen.copy(bm.position).project(camera);
        const bodyScreenX = (this._bodyScreen.x * 0.5 + 0.5) * rendererSize.width;
        const bodyScreenY = (-this._bodyScreen.y * 0.5 + 0.5) * rendererSize.height;
        const lb = bm.modelLocalBox;
        const m = bm.modelContainer.matrixWorld;
        const corners: ReadonlyArray<readonly [number, number, number]> = [
          [lb.min.x, lb.min.y, lb.min.z], [lb.max.x, lb.min.y, lb.min.z],
          [lb.min.x, lb.max.y, lb.min.z], [lb.max.x, lb.max.y, lb.min.z],
          [lb.min.x, lb.min.y, lb.max.z], [lb.max.x, lb.min.y, lb.max.z],
          [lb.min.x, lb.max.y, lb.max.z], [lb.max.x, lb.max.y, lb.max.z],
        ];
        let maxDistSq = 0;
        for (const c of corners) {
          this._corner.set(c[0], c[1], c[2]).applyMatrix4(m).project(camera);
          const sx = (this._corner.x * 0.5 + 0.5) * rendererSize.width;
          const sy = (-this._corner.y * 0.5 + 0.5) * rendererSize.height;
          const dx = sx - bodyScreenX;
          const dy = sy - bodyScreenY;
          const d2 = dx * dx + dy * dy;
          if (d2 > maxDistSq) maxDistSq = d2;
        }
        silhouettePx = Math.sqrt(maxDistSq);
      }
      // Custom-visualizer bodies (SpacecraftMarker dots, GroundStation pins) and
      // anything else fall through to minLabelOffsetPx — those visualizers draw
      // at constant screen-pixel size and the body's `displayRadius` says
      // nothing useful about what the user sees.
      const offsetPx = silhouettePx + this.minLabelOffsetPx;
      const offsetWorld = offsetPx * worldPerPx;

      entry.offsetPx = offsetPx;
      entry.worldPerPx = worldPerPx;
      sprite.center.set(0, 0.5);
      sprite.position.copy(bm.position);
      sprite.position.addScaledVector(this.right, offsetWorld);
      // Constant 2px nudge down so the left-center-anchored sprite sits
      // visually balanced against the body's center. Was -offsetScale*0.15
      // before, which pushed labels well below center for big bodies.
      sprite.position.addScaledVector(this.up, -2 * worldPerPx);

      this.applyOcclusionFade(sprite, bm.position, distToBody, bodyMeshes, camPos, bm);
      entry.occlusionOpacity = mat.opacity;
      // A body that is not in the scene right now (outside its existence
      // window, or with no position) has no label either. This is an opacity,
      // not `sprite.visible`, which belongs to the user's show/hide choice.
      if (!bm.present) entry.occlusionOpacity = 0;

      // NASA-Eyes-style fade: once the body's silhouette is large enough to
      // be visually identifiable, drop the label. Only applies to bodies
      // that *have* a meaningful silhouette (Globe + Mesh); custom-visualizer
      // bodies (SC dots, GS pins) stay at constant tiny pixel size so their
      // label is the only ID signal — never self-size-fade them. Pinned
      // labels (selected/tracked) also skip the fade — explicit user focus
      // beats "you can see it."
      let selfSizeFade = 1;
      const hasSilhouette = isGlobe || isMesh;
      if (hasSilhouette && !this.isPinned(bm.body.name)) {
        const start = this.selfSizeFadeStartPx;
        const end = this.selfSizeFadeEndPx;
        if (silhouettePx > start) {
          const range = Math.max(end - start, 1);
          selfSizeFade = Math.max(0, 1 - (silhouettePx - start) / range);
        }
      }
      entry.selfSizeFade = selfSizeFade;
      // Bake into mat.opacity now so the disable-collision path also fades
      // correctly. The collision pass below overwrites this with the unified
      // formula (occlusion * collisionFade * selfSizeFade * opacityMultiplier)
      // for entries it visits. Don't touch userData — applyOcclusionFade
      // owns that for its own temporal smoothing.
      mat.opacity = entry.occlusionOpacity * selfSizeFade * entry.opacityMultiplier * entry.emphasisOpacity;

      // Stash the projected screen position + pixel size for the collision pass.
      this._projected.copy(sprite.position);
      sprite.parent?.localToWorld(this._projected);
      this._projected.project(camera);
      const behind = this._projected.z > 1;
      entry.screenX = (this._projected.x * 0.5 + 0.5) * rendererSize.width;
      entry.screenY = (-this._projected.y * 0.5 + 0.5) * rendererSize.height;
      entry.boxX0 = entry.screenX;
      entry.boxCY = entry.screenY;
      // Collision bbox tracks the full sprite envelope on screen (text +
      // glow padding), so labels that look like they touch are flagged as
      // overlapping: the canvas size, in CSS pixels.
      entry.heightPx = img.height / entry.texPixelRatio;
      entry.widthPx = img.width / entry.texPixelRatio;
      // Mark behind-camera labels as untouchable by the collision pass; their
      // bbox is meaningless.
      if (behind) {
        entry.widthPx = 0;
        entry.heightPx = 0;
      }

      // Add to scene if not already
      if (!sprite.parent) {
        bm.parent?.add(sprite);
      }
    }

    if (!this.disableCollision) {
      this.runCollisionPass(camPos);
    }

    for (const entry of this.labels.values()) {
      const drawn = entry.sprite.visible && entry.widthPx > 0
        && (entry.sprite.material as THREE.SpriteMaterial).opacity > 0;
      if (drawn) this.snapToDevicePixels(entry, camera, deviceViewport);
      this.updateLegibility(entry);
    }
  }

  // Schmitt trigger on the label's *intent* fades (collision × self-size × host
  // multiplier, which already ease frame to frame), with dwell: a label must hold
  // above the high mark for `_legibleOnFrames` frames before it counts as shown,
  // and below the low mark for `_legibleOffFrames` before it stops. A label that
  // only wins its collision for a moment while the view is moving therefore never
  // earns an annotation, and a decision never chatters.
  private static readonly _legibleOn = 0.6;
  private static readonly _legibleOff = 0.25;
  private static readonly _legibleOnFrames = 12;
  private static readonly _legibleOffFrames = 3;

  private updateLegibility(entry: LabelEntry): void {
    const bm = entry.bodyMesh;
    const hidden = !entry.sprite.visible || bm.body.classification === 'instrument'
      || entry.widthPx <= 0 || !bm.present;
    // A body behind the camera has no box; keep the previous decision rather
    // than flipping on a transient.
    if (hidden && bm.present && entry.sprite.visible && entry.widthPx <= 0) return;
    const intent = hidden ? 0 : entry.collisionFade * entry.selfSizeFade * entry.opacityMultiplier;
    if (entry.legible) {
      entry.legibleOnFrames = 0;
      if (intent < LabelManager._legibleOff) {
        if (++entry.legibleOffFrames >= LabelManager._legibleOffFrames) { entry.legible = false; entry.legibleOffFrames = 0; }
      } else entry.legibleOffFrames = 0;
    } else {
      entry.legibleOffFrames = 0;
      if (intent > LabelManager._legibleOn) {
        if (++entry.legibleOnFrames >= LabelManager._legibleOnFrames) { entry.legible = true; entry.legibleOnFrames = 0; }
      } else entry.legibleOnFrames = 0;
    }
  }

  /**
   * Nudge a sprite (by < 1 device pixel) so its quad's top-left corner lands
   * on an integer device pixel. Together with the 1:1 sprite size this makes
   * every fragment sample exactly one texel center — the WebGL equivalent of
   * the pixel snapping browsers apply to HTML text. Without it, a label at a
   * half-pixel offset is bilinearly smeared across two pixels (visibly blurry),
   * and the smear changes as the body moves.
   */
  private snapToDevicePixels(entry: LabelEntry, camera: THREE.Camera, device: LabelDeviceViewport): void {
    const sprite = entry.sprite;
    const img = (sprite.material as THREE.SpriteMaterial).map?.image as { width: number; height: number } | undefined;
    if (!img) return;
    const view = this._snapView.copy(sprite.position);
    sprite.parent?.localToWorld(view);
    view.applyMatrix4(camera.matrixWorldInverse);
    const depth = -view.z;
    if (!(depth > 0)) return;
    const p = this._projected.copy(view).applyMatrix4(camera.projectionMatrix);
    const anchorX = (p.x * 0.5 + 0.5) * device.width;
    const anchorY = (-p.y * 0.5 + 0.5) * device.height;
    const left = anchorX - sprite.center.x * img.width;
    const top = anchorY - (1 - sprite.center.y) * img.height;
    const dx = Math.round(left) - left;
    const dy = Math.round(top) - top;
    if (dx === 0 && dy === 0) return;
    // At fixed view depth, a camera-right/up offset maps linearly to device
    // pixels: Δpx = Δview · P[axis] · buffer / (2 · depth).
    const proj = camera.projectionMatrix.elements;
    const viewPerPxX = (2 * depth) / (proj[0] * device.width);
    const viewPerPxY = (2 * depth) / (proj[5] * device.height);
    sprite.position.addScaledVector(this.right, dx * viewPerPxX);
    sprite.position.addScaledVector(this.up, -dy * viewPerPxY);
  }

  /**
   * Screen-space collision pass. Walks labels in priority-desc, distance-asc
   * order and identifies any whose bbox (padded by `collisionPaddingPx`)
   * overlaps an already-placed bbox. Updates each entry's `collisionFade`
   * toward 0 (collides) or 1 (clear) with temporal smoothing, then writes
   * `material.opacity = occlusionOpacity * collisionFade`.
   *
   * The collision fade is tracked separately from the occlusion fade so the
   * two smoothings don't fight in steady state — an earlier version multiplied
   * opacity in-place each frame which produced a ~0.2 ghosted equilibrium for
   * colliding labels instead of full hide.
   *
   * Labels already faded near-zero by occlusion or the self-size fade are
   * skipped entirely — they don't block other labels (so a back-of-Earth
   * ground station doesn't suppress a front-of-Earth spacecraft label sitting
   * at the same XY).
   *
   * Priority, highest first: reserved annotation rects (event callouts), then
   * pinned labels (selected / event-involved bodies), then classification.
   * Pinned labels are never hidden; a pinned label whose default slot is
   * taken moves beside it (below, above, or left) instead of overprinting.
   */
  private static readonly _collisionPaddingPx = 4;
  private static readonly _fadeRate = 0.18;

  private runCollisionPass(camPos: THREE.Vector3): void {
    const entries: Array<LabelEntry & { _camDist: number; _pinned: boolean }> = [];
    for (const entry of this.labels.values()) {
      if (!entry.sprite.visible) continue;
      if (entry.widthPx <= 0 || entry.heightPx <= 0) continue;
      // Already-invisible labels are non-blocking and non-blocked.
      if (entry.occlusionOpacity * entry.selfSizeFade < 0.05) {
        // Decay collisionFade toward 1 while invisible so reappearing from
        // behind a body doesn't pop bright before re-running the collision
        // logic against current bbox neighbors.
        entry.collisionFade += (1 - entry.collisionFade) * LabelManager._fadeRate;
        continue;
      }
      const dist = entry.bodyMesh.position.distanceTo(camPos);
      const pinned = this.isPinned(entry.bodyMesh.body.name);
      entries.push(Object.assign(entry, { _camDist: dist, _pinned: pinned }));
    }
    // Pinned labels first (so their bbox lands in `placed` before anything
    // can outrank them), then by classification priority, then closest-to-camera.
    entries.sort((a, b) => {
      if (a._pinned !== b._pinned) return a._pinned ? -1 : 1;
      if (a.priority !== b.priority) return b.priority - a.priority;
      return a._camDist - b._camDist;
    });

    const pad = LabelManager._collisionPaddingPx;
    const rate = LabelManager._fadeRate;
    // Reserved annotation areas outrank every label, pinned or not.
    const placed: LabelScreenRect[] = this._reserved.map((r) => ({ ...r }));
    const overlaps = (r: LabelScreenRect) => placed.some((p) => labelOverlaps(r, p));
    for (const entry of entries) {
      // Pinned labels (selected / event-involved bodies) are never hidden by
      // collision; when their default slot is taken they move to the first
      // free alternate slot instead of drawing over the other label. Try the
      // default first so a label returns home as soon as it is clear.
      let slot: LabelSlot = 'right';
      let collides = overlaps(this.slotRect(entry, 'right', pad));
      if (collides && entry._pinned) {
        const candidates = entry.slot !== 'right'
          ? [entry.slot, ...ALTERNATE_SLOTS.filter((s) => s !== entry.slot)]
          : ALTERNATE_SLOTS;
        // Alternate slots are tested without padding: they exist to sit
        // directly beside another label, not a full gap away from it.
        const free = candidates.find((candidate) => !overlaps(this.slotRect(entry, candidate, 0)));
        if (free) slot = free;
        collides = false;
      }
      this.applySlot(entry, slot);

      const target = collides ? 0 : 1;
      entry.collisionFade += (target - entry.collisionFade) * rate;
      const mat = entry.sprite.material as THREE.SpriteMaterial;
      // Unified opacity: intrinsic occlusion × NASA-Eyes self-size fade ×
      // collision-pass arbitration × host-supplied multiplier. Each channel
      // is independent so they compose cleanly instead of fighting in
      // steady state.
      mat.opacity =
        entry.occlusionOpacity *
        entry.selfSizeFade *
        entry.collisionFade *
        entry.opacityMultiplier *
        entry.emphasisOpacity;
      if (!collides) placed.push(this.slotRect(entry, slot, pad));
    }
  }

  /** Screen box a label would occupy in `slot`, padded by `pad` on all sides. */
  private slotRect(entry: LabelEntry, slot: LabelSlot, pad: number): LabelScreenRect {
    const { x0, cy } = this.slotOrigin(entry, slot);
    const halfH = entry.heightPx * 0.5;
    return { x0: x0 - pad, x1: x0 + entry.widthPx + pad, y0: cy - halfH - pad, y1: cy + halfH + pad };
  }

  /** Left edge and vertical center of a label's box in `slot`. */
  private slotOrigin(entry: LabelEntry, slot: LabelSlot): { x0: number; cy: number } {
    // screenX/Y describe the default slot: offsetPx right of the body center.
    const bodyX = entry.screenX - entry.offsetPx;
    switch (slot) {
      case 'right': return { x0: entry.screenX, cy: entry.screenY };
      case 'below': return { x0: entry.screenX, cy: entry.screenY + entry.heightPx };
      case 'above': return { x0: entry.screenX, cy: entry.screenY - entry.heightPx };
      case 'left': return { x0: bodyX - entry.offsetPx - entry.widthPx, cy: entry.screenY };
    }
  }

  /** Move the sprite to `slot`; screen-aligned offsets keep it camera-facing. */
  private applySlot(entry: LabelEntry, slot: LabelSlot): void {
    const { x0, cy } = this.slotOrigin(entry, slot);
    entry.slot = slot;
    entry.boxX0 = x0;
    entry.boxCY = cy;
    if (slot === 'right') return;
    const sprite = entry.sprite;
    const dx = slot === 'left' ? -entry.offsetPx : entry.offsetPx;
    const dy = cy - (entry.screenY - 2); // screen y grows downward; +2 px nudge is already in screenY
    sprite.center.set(slot === 'left' ? 1 : 0, 0.5);
    sprite.position.copy(entry.bodyMesh.position);
    sprite.position.addScaledVector(this.right, dx * entry.worldPerPx);
    sprite.position.addScaledVector(this.up, -dy * entry.worldPerPx);
  }

  /**
   * Compute and apply occlusion-based opacity fade for a label sprite.
   * Uses actual plates for DSKs and ray-sphere intersections for other bodies,
   * with smoothstep sphere-limb fade and temporal smoothing.
   * Public so UniverseRenderer can also apply it to sensor frustum labels.
   */
  applyOcclusionFade(
    sprite: THREE.Sprite,
    worldPos: THREE.Vector3,
    distToPos: number,
    bodyMeshes: BodyMesh[],
    camPos: THREE.Vector3,
    excludeBody?: BodyMesh,
  ): void {
    const fade = LabelManager.anchorOcclusion(worldPos, distToPos, bodyMeshes, camPos, excludeBody);

    // Temporal smoothing to prevent pop/flicker at the occlusion boundary
    const mat = sprite.material as THREE.SpriteMaterial;
    const prev = sprite.userData._labelOpacity as number | undefined;
    const smoothed = prev != null ? prev + (fade - prev) * 0.25 : fade;
    mat.opacity = smoothed;
    sprite.userData._labelOpacity = smoothed;
  }

  /** Visibility of a world-space anchor against globes and reconstructed plates. */
  static anchorOcclusion(
    worldPos: THREE.Vector3,
    distToPos: number,
    bodyMeshes: readonly BodyMesh[],
    camPos: THREE.Vector3,
    excludeBody?: BodyMesh,
  ): number {
    const ray = this._ray;
    const toOcc = this._toOccluder;
    ray.subVectors(worldPos, camPos).normalize();

    // For surface-locked bodies (rovers, landers, ground stations), the parent
    // body needs special handling. The ray-sphere test would either:
    //   - flicker at the limb (label position is right on the parent's silhouette,
    //     so closest-approach jitters across the threshold each frame), or
    //   - falsely fade visible front-side labels (the ray from camera to a surface
    //     point necessarily passes through the parent's sphere from the camera's POV).
    // Instead, we do a hemisphere check: dot(ray_dir, surface_normal). If the ray
    // is going into the surface (back-facing), the label is occluded; otherwise
    // it's visible. Smoothstep gives a clean limb fade with no numerical jitter.
    const excludeParentName = excludeBody?.body.geometryData?.surfaceLock
      ? excludeBody.body.parentName
      : undefined;
    let surfaceHemiFade = 1.0;
    if (excludeParentName) {
      const parent = bodyMeshes.find((b) => b.body.name === excludeParentName);
      if (parent) {
        const nx = worldPos.x - parent.position.x;
        const ny = worldPos.y - parent.position.y;
        const nz = worldPos.z - parent.position.z;
        const nLen = Math.sqrt(nx * nx + ny * ny + nz * nz);
        if (nLen > 1e-12) {
          // ray.dot(outwardNormal): positive ⇒ ray goes into surface ⇒ back-facing
          const dot = (ray.x * nx + ray.y * ny + ray.z * nz) / nLen;
          // Smooth fade across a narrow band centered on the limb (dot ≈ 0).
          // Width chosen so the fade extends ~5° around the silhouette.
          const fadeWidth = 0.087; // sin(5°)
          // dot < -fadeWidth ⇒ fully visible (1); dot > +fadeWidth ⇒ fully hidden (0)
          const t = Math.max(0, Math.min(1, (dot + fadeWidth) / (2 * fadeWidth)));
          const smooth = t * t * (3 - 2 * t);
          surfaceHemiFade = 1 - smooth;
        }
      }
    }

    let fade = surfaceHemiFade;
    for (const other of bodyMeshes) {
      if (other === excludeBody) continue;
      if (!other.present) continue;
      if (excludeParentName && other.body.name === excludeParentName) continue;
      const dskHidden = other.dskOccludes(camPos, worldPos);
      if (dskHidden !== null) {
        if (dskHidden) fade = 0;
        continue;
      }
      // Only large bodies (planets, moons, large asteroids) can meaningfully occlude.
      // Skip spacecraft/instrument body meshes — they are colocated with their parent
      // and would false-positive via ray-through-center at zero closest approach.
      if (other.displayRadius < 50) continue;
      const occR = other.displayRadius * other.scaleFactor;
      if (occR < 1e-6) continue;

      toOcc.subVectors(other.position, camPos);
      const distToOccSq = toOcc.lengthSq();
      // Camera inside the occluder sphere — skip (nothing should be occluded)
      if (distToOccSq <= occR * occR) continue;

      const tProj = toOcc.dot(ray);

      // Closest approach of the infinite ray to the occluder center
      const closestSq = distToOccSq - tProj * tProj;
      const closest = Math.sqrt(Math.max(0, closestSq));

      if (closest >= occR) continue; // ray misses sphere entirely

      // Ray intersects sphere — check if the intersection overlaps [0, distToPos]
      const halfChord = Math.sqrt(Math.max(0, occR * occR - closestSq));
      const tEntry = tProj - halfChord;
      const tExit = tProj + halfChord;
      if (tExit <= 0 || tEntry >= distToPos) continue; // sphere is behind camera or beyond body

      // Body is behind this occluder. Fade based on penetration depth.
      // At the limb (closest ≈ occR): fade toward 1.0 (barely occluded)
      // Deep inside (closest ≈ 0): fade toward 0.0 (fully occluded)
      const fadeDepth = occR * 0.04;
      const penetration = occR - closest;
      const t = Math.max(0, 1 - penetration / fadeDepth);
      const smooth = t * t * (3 - 2 * t);
      fade = Math.min(fade, smooth);
    }
    return fade;
  }

  /** Get all label sprites (for raycasting / picking) */
  getSprites(): THREE.Sprite[] {
    return Array.from(this.labels.values()).map(e => e.sprite);
  }

  /** Resolve a hit object to a body name, or undefined if not a label sprite */
  resolveSprite(object: THREE.Object3D): string | undefined {
    for (const [name, entry] of this.labels) {
      if (entry.sprite === object) return name;
    }
    return undefined;
  }

  /**
   * Screen-space label picking: project each label to screen coordinates and
   * return the closest label within `maxPixelDist` of the given screen position.
   * This is far more reliable than 3D raycasting for sizeAttenuation:false sprites.
   */
  pickNearest(
    screenX: number,
    screenY: number,
    _camera: THREE.Camera,
    _canvasWidth: number,
    _canvasHeight: number,
    maxPixelDist = 20,
  ): string | undefined {
    let bestName: string | undefined;
    let bestDist = maxPixelDist;

    // Small box padding for easier targeting (most of the forgiveness comes from
    // the caller's maxPixelDist slop, kept tight for hover).
    const padX = 3;
    const padY = 2;
    // Use the *text* height (not the padded glow envelope) so the box isn't
    // overly tall. On-screen text height = fontSize · labelScale (the renderer
    // sizes labels to a fixed pixel size regardless of zoom).
    const halfTextH = this.fontSize * this.labelScale * 0.5;

    for (const [name, entry] of this.labels) {
      const sprite = entry.sprite;
      if (!sprite.visible || !sprite.parent) continue;
      // Skip labels that aren't actually rendering — occluded by a body,
      // collision-faded, or self-size-faded. Otherwise the picker returns labels
      // you can't see (e.g. a satellite behind Earth).
      if ((sprite.material as THREE.SpriteMaterial).opacity < 0.05) continue;
      // widthPx/heightPx are set to 0 when the label is behind the camera.
      if (entry.widthPx <= 0 || entry.heightPx <= 0) continue;

      // Reuse the exact screen-space box update() computed each frame (the same
      // one the collision pass uses) instead of re-deriving it from sprite.scale
      // with a stale, zoom-dependent constant. The sprite is anchored left-center,
      // so the box runs right from screenX (its full text+glow width covers long
      // names like "Europa Clipper") and is vertically centered on screenY.
      const x0 = entry.boxX0 - padX;
      const x1 = entry.boxX0 + entry.widthPx + padX;
      const y0 = entry.boxCY - halfTextH - padY;
      const y1 = entry.boxCY + halfTextH + padY;

      const dx = screenX < x0 ? x0 - screenX : screenX > x1 ? screenX - x1 : 0;
      const dy = screenY < y0 ? y0 - screenY : screenY > y1 ? screenY - y1 : 0;
      const dist = Math.sqrt(dx * dx + dy * dy);

      if (dist < bestDist) {
        bestDist = dist;
        bestName = name;
      }
    }

    return bestName;
  }

  dispose(): void {
    for (const entry of this.labels.values()) {
      entry.sprite.removeFromParent();
      (entry.sprite.material as THREE.SpriteMaterial).map?.dispose();
      (entry.sprite.material as THREE.Material).dispose();
    }
    this.labels.clear();
  }

  /** Texture rasterization font size: the on-screen text size in device pixels. */
  private texFontSizePx(): number {
    return this.fontSize * this.labelScale * this._pixelRatio;
  }

  private static windowPixelRatio(): number {
    const dpr = typeof window === 'undefined' ? 1 : window.devicePixelRatio;
    return Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  }

  /** CSS color string for a body's label. */
  private labelColorString(body: Body): string {
    const lc = body.labelColor;
    if (!lc) return '#cccccc';
    return `rgb(${Math.round(lc[0] * 255)},${Math.round(lc[1] * 255)},${Math.round(lc[2] * 255)})`;
  }

  private createTextTexture(text: string, color: string, fontSize: number): THREE.CanvasTexture {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d')!;
    // Keep the original regular monospace typeface. One short,
    // downward shadow supplies terrain contrast without thickening every edge.
    // Shadow lengths are CSS px × the device-pixel ratio.
    const px = this._pixelRatio;
    const setup = () => {
      ctx.font = `${fontSize}px monospace`;
      ctx.textBaseline = 'top';
    };
    setup();
    const padding = Math.ceil(fontSize * 0.3);
    canvas.width = Math.ceil(ctx.measureText(text).width) + padding * 2;
    canvas.height = fontSize + padding * 2;
    setup(); // resizing the canvas resets its state

    // Each pass draws only its shadow (the text itself lands off-canvas), so
    // the fill is laid down once and its edges stay crisp.
    const away = canvas.width + 64 * px;
    const shadow = (shadowColor: string, blur: number, dx: number, dy: number) => {
      ctx.shadowColor = shadowColor;
      ctx.shadowBlur = blur * px;
      ctx.shadowOffsetX = away + dx * px;
      ctx.shadowOffsetY = dy * px;
      ctx.fillText(text, padding - away, padding);
    };
    shadow('#000000b3', 1, 0, 1);
    ctx.shadowColor = 'transparent';
    ctx.fillStyle = color;
    ctx.fillText(text, padding, padding);

    const texture = new THREE.CanvasTexture(canvas);
    texture.minFilter = THREE.LinearFilter;
    texture.magFilter = THREE.LinearFilter;
    return texture;
  }
}
