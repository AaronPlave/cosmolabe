import { geodeticToBodyFixed, PLACE_LIMIT, PlaceIndex, type Place, type Universe } from '@cosmolabe/core';
import { Vector3, type PerspectiveCamera } from 'three';
import type { BodyMesh } from '../BodyMesh.js';
import type { ScreenRect } from '../EventCallout.js';
import { AnnotationBudget, PersistentLabels, type LabelCandidate } from '../annotations/PersistentLabels.js';
import type { GeographicFeatureRef } from './GeographicIndex.js';
import { hasDrawnSurface, placeAnchor, placeToWorldQuaternion, seatOnGlobe, type PlaceAnchor } from './PlaceSurface.js';

export function placeLabelBox(x: number, y: number, textWidth: number, fontSize = 12): ScreenRect {
  // Centered on the geographic anchor, with a consistent text baseline.
  const half = Math.min(272, textWidth) / 2;
  return { x0: x - half - 3, y0: y - fontSize / 2 - 3, x1: x + half + 3, y1: y + fontSize / 2 + 3 };
}
/** Longest a higher-priority label still waiting on its first surface query
 * may keep a conflicting lower-priority label from entering. */
export const PLACE_ADMISSION_HOLD_MS = 250;
/** A change of view, within one frame, larger than this fraction of the
 * camera's distance to a body's center (measured in that body's own frame, so
 * a time seek that turns or moves the body counts) is a jump rather than
 * motion. Ordinary motion, however long a query takes, keeps the last good
 * line-of-sight result while a refresh runs. A jump makes every result taken
 * before it obsolete: such a result never admits a name, and a name already
 * on screen keeps its place only until its own query from the new view, which
 * the scheduler runs first, says whether it is still visible. */
export const PLACE_VIEW_JUMP = 0.1;
const rectsOverlap = (a: ScreenRect, b: ScreenRect) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;

interface Projection extends LabelCandidate {
  place: Place;
  world: Vector3;
  source: PlaceAnchor['source'];
  font: number;
}
export interface PlaceWorkResult { anchor: PlaceAnchor; hidden: boolean; eye?: Vector3; point?: Vector3 }
/** `at` is when the result completed (refresh scheduling); `takenAt` is the
 * frame its query started from, which is what decides whether it still
 * describes the view. */
interface Visibility { anchor: NonNullable<ReturnType<typeof placeAnchor>>; eye: Vector3; point: Vector3; hidden: boolean; at: number; takenAt: number; anchoredAt: number; revision: number | null; body: BodyMesh }

/** Text-only cartographic annotations over the existing scientific features.
 * Cheap projection covers every relevant indexed point before admission; only
 * 512 projected candidates, 32 placements and 2ms scheduled LOS work survive. */
export class PlaceNames {
  index: PlaceIndex;
  selectedRef: string | null = null;
  readonly bodies = new Set<string>();
  readonly hiddenLayers = new Set<string>();
  /**
   * For still pictures (`UniverseRenderer.setInstantFades`): names are laid out
   * anew in every frame, so that none keeps its place because it was there
   * first, and more surface queries run per frame.
   */
  set instantFades(on: boolean) { this.layout.instantFades = on; }
  get instantFades(): boolean { return this.layout.instantFades; }
  /** Whether every name the last frame considered had a surface query's answer for that very view and position. */
  settled = true;
  metrics = { scanned: 0, candidates: 0, drawn: 0, terrain: 0, rendered: 0, reference: 0, cpuMs: 0, enters: 0, exits: 0, losChecks: 0, losDeferred: 0, handoffs: 0, raycasts: 0, revalidations: 0 };
  indexBuildMs = 0;
  private drawn: Array<{ place: Place; box: ScreenRect }> = [];
  private readonly labels = new Map<string, HTMLDivElement>();
  private readonly layout = new PersistentLabels();
  private readonly text = document.createElement('canvas').getContext('2d');
  private readonly widths = new Map<string, number>();
  private readonly visibility = new Map<string, Visibility>();
  /** Fixed facts per name. The per-frame loop runs over thousands of names, so it
   * reads these and not the source feature. */
  private readonly anchors = new Map<string, { offset: Vector3; normal: Vector3; heightless: boolean; seated: Vector3; seatedFor: BodyMesh | null }>();
  private readonly advancedAt = new Map<string, number>();
  /** When each still-unanswered candidate first waited for its surface query. */
  private readonly waitingSince = new Map<string, number>();
  private readonly pending = new Map<string, { body: BodyMesh; takenAt: number; steps: Generator<void, Visibility | null> }>();
  /** Last view of each body (camera in its body-fixed frame) and when it last jumped. */
  private readonly views = new Map<BodyMesh, { eye: Vector3; jumpedAt: number }>();
  /** Per body: the most any name's size can exceed its own threshold (km per
   * required pixel), and the least threshold of names without a size. */
  private readonly reach = new Map<string, { sized: number; unsized: number }>();
  private readonly unsubscribe: () => void;

  constructor(universe: Universe, private readonly container: HTMLElement) {
    this.index = new PlaceIndex([]);
    const rebuild = () => {
      const start = performance.now();
      this.index = new PlaceIndex(universe.geographicLayers.layers);
      for (const pending of this.pending.values()) pending.steps.return(null); this.pending.clear();
      this.advancedAt.clear(); this.waitingSince.clear(); this.widths.clear(); this.visibility.clear(); this.anchors.clear(); this.layout.clear(); this.reach.clear();
      for (const place of this.index.places) {
        const reach = this.reach.get(place.layer.body) ?? { sized: 0, unsized: Infinity };
        if (place.diameterKm === undefined) reach.unsized = Math.min(reach.unsized, place.label.minPixels);
        else reach.sized = Math.max(reach.sized, place.diameterKm / place.label.minPixels);
        this.reach.set(place.layer.body, reach);
        if (place.feature.geometry.type !== 'Point') continue;
        const pos = place.feature.geometry.coordinates, p = geodeticToBodyFixed(pos, place.layer.datum);
        const lat = pos.latDeg * Math.PI / 180, lon = pos.lonDeg * Math.PI / 180;
        const offset = new Vector3(p.xKm, p.zKm, -p.yKm);
        this.anchors.set(place.ref, { offset, seated: offset, seatedFor: null, heightless: place.feature.geometry.coordinates.heightKm === undefined, normal: new Vector3(Math.cos(lat) * Math.cos(lon), Math.sin(lat), -Math.cos(lat) * Math.sin(lon)) });
      }
      this.indexBuildMs = performance.now() - start;
      if (this.selectedRef && !this.index.byRef.has(this.selectedRef)) this.selectedRef = null;
    };
    rebuild(); this.unsubscribe = universe.events.on('geographic:changed', rebuild);
  }
  /** For still pictures, when the ground is loaded: ask anew where each name sits and whether it is hidden. */
  restart(): void {
    for (const { steps } of this.pending.values()) steps.return(null);
    this.pending.clear(); this.visibility.clear(); this.advancedAt.clear(); this.waitingSince.clear(); this.layout.clear();
    this.settled = false;
  }
  setBodyVisible(body: string, visible: boolean): void { if (visible) this.bodies.add(body); else this.bodies.delete(body); }
  /** What a name's position rests on now, or null before its first surface query. */
  anchorSource(ref: string): PlaceAnchor['source'] | null { return this.visibility.get(ref)?.anchor.source ?? null; }
  pick(x: number, y: number): GeographicFeatureRef | null {
    const hit = this.drawn.find(({ box }) => x >= box.x0 && x <= box.x1 && y >= box.y0 && y <= box.y1);
    return hit ? { layerId: hit.place.layer.id, featureId: hit.place.feature.id, bodyName: hit.place.layer.body } : null;
  }
  /** Slot the selected name needs on screen, whether or not it has it yet, or
   * null when it is out of view or behind a surface. Ordinary labels yield it. */
  selectedRect: ScreenRect | null = null;
  getScreenRects(): ScreenRect[] { return this.drawn.map(d => d.box); }

  /** Whether no name of a body can be large enough to show from here, so its
   * names need no scan. A body with names still on screen or fading never is. */
  private tooFar(name: string, body: BodyMesh, distanceKm: number, focalPixels: number, camera: PerspectiveCamera): boolean {
    const reach = this.reach.get(name);
    if (!reach) return true;
    // Least depth of any on-screen point of the body, with room for relief and triaxial shapes.
    const tan = Math.tan(camera.fov * Math.PI / 360);
    const depthKm = (distanceKm - body.displayRadius * 1.5) / Math.hypot(1, tan, tan * camera.aspect);
    if (depthKm <= 0) return false;
    const largest = Math.max(reach.sized, body.displayRadius * .005 / reach.unsized);
    if (largest * focalPixels / depthKm >= .75) return false;
    for (const id of this.layout.states.keys()) if (this.index.byRef.get(id)?.layer.body === name) return false;
    return true;
  }
  update(camera: PerspectiveCamera, meshes: ReadonlyMap<string, BodyMesh>, scale: number, width: number, height: number,
    obstacles: readonly ScreenRect[], occluded: (world: Vector3) => boolean,
    renderedAnchor?: (place: Place, body: BodyMesh, anchor: PlaceAnchor) => PlaceAnchor | null,
    work?: (place: Place, body: BodyMesh, anchor: PlaceAnchor | undefined, refresh: boolean) => Generator<void, PlaceWorkResult | null>): void {
    const start = performance.now();
    this.metrics = { scanned: 0, candidates: 0, drawn: 0, terrain: 0, rendered: 0, reference: 0, cpuMs: 0, enters: this.layout.enters, exits: this.layout.exits, losChecks: 0, losDeferred: 0, handoffs: 0, raycasts: 0, revalidations: 0 };
    if (this.instantFades) this.layout.clear();
    const candidates: Projection[] = [];
    const invalidated = new Set<string>();
    const considered = new Set<string>();
    const focalPixels = height / (2 * Math.tan(camera.fov * Math.PI / 360));
    const selected = this.selectedRef ? this.index.byRef.get(this.selectedRef) : undefined;
    const names = new Set(this.bodies);
    if (selected) names.add(selected.layer.body);
    for (const name of [...names].sort()) {
      const body = meshes.get(name);
      if (!body?.visible) continue;
      const toWorld = placeToWorldQuaternion(body);
      const eye = camera.position.clone().sub(body.position).applyQuaternion(toWorld.clone().invert());
      const view = this.views.get(body);
      if (!view) this.views.set(body, { eye: eye.clone(), jumpedAt: -Infinity });
      else {
        if (eye.distanceTo(view.eye) > PLACE_VIEW_JUMP * view.eye.length()) {
          // Work started from the view just left can only produce obsolete
          // results; start again from this one.
          view.jumpedAt = start;
          for (const [id, pending] of this.pending) if (pending.body === body && pending.takenAt < start) { pending.steps.return(null); this.pending.delete(id); }
        }
        view.eye.copy(eye);
      }
      if (selected?.layer.body !== name && this.tooFar(name, body, eye.length() / scale, focalPixels, camera)) continue;
      const lat = Math.atan2(eye.y, Math.hypot(eye.x, eye.z)) * 180 / Math.PI;
      const lon = Math.atan2(-eye.z, eye.x) * 180 / Math.PI;
      // A camera can be below the reference ellipsoid in a terrain basin.
      // Use a conservative relief envelope for admission; rendered LOS still
      // decides visibility, without treating areoid heights as ellipsoid ones.
      // A plain globe's triangles also sag below its own shape, by under 0.1%.
      // Until a shape model has loaded nothing occludes its names, so they get
      // the plain globe's horizon test.
      const rugged = body.hasTerrain || (body.body.geometryType === 'Dsk' && (!!body.drawnDskRefinement || body.getDskMeshes().length > 0));
      const relief = rugged ? body.displayRadius * .01 + 30 : hasDrawnSurface(body) ? body.displayRadius * .001 : 0;
      const ratio = eye.length() / (Math.max(body.displayRadius * .5, body.displayRadius - relief) * scale);
      const angle = Math.min(100, Math.max(.1, Math.acos(Math.min(1, 1 / Math.max(1, ratio))) * 180 / Math.PI * 1.5));
      const region = this.bodies.has(name) ? this.index.nearby(name, lon, lat, angle, PLACE_LIMIT) : [];
      // Retained IDs bypass regional and candidate admission limits so ordinary
      // scale/frustum exits can transition using a freshly projected anchor.
      for (const id of this.layout.states.keys()) {
        const retained = this.index.byRef.get(id);
        if (retained?.layer.body === name && !region.includes(retained)) region.push(retained);
      }
      if (selected?.layer.body === name && !region.includes(selected)) region.push(selected);
      for (const place of region) {
        this.metrics.scanned++;
        if (place !== selected && (!this.bodies.has(name) || this.hiddenLayers.has(place.layer.id))) { invalidated.add(place.ref); continue; }
        considered.add(place.ref);
        const cached = this.anchors.get(place.ref);
        if (!cached) continue;
        const normal = cached.normal.clone().applyQuaternion(toWorld);
        const sampled = this.visibility.get(place.ref)?.anchor;
        if (cached.seatedFor !== body) { cached.seated = cached.heightless ? seatOnGlobe(cached.offset, body) : cached.offset; cached.seatedFor = body; }
        const world = (sampled?.offsetKm ?? cached.seated).clone().multiplyScalar(scale).applyQuaternion(toWorld).add(body.position);
        const view = camera.position.clone().sub(world);
        const provisional = cached.heightless && view.length() < relief * scale * 2;
        // Full physical disk, independent of Sun lighting. Ellipsoid normals
        // are geodetic, not radial. Hide immediately on a proven backside.
        if (normal.dot(rugged || provisional ? camera.position.clone().sub(body.position) : view) <= 0) { invalidated.add(place.ref); continue; }
        const p = world.clone().project(camera);
        if (!provisional && (p.z < -1 || p.z > 1)) { invalidated.add(place.ref); continue; }
        const inViewport = Math.abs(p.x) <= 1 && Math.abs(p.y) <= 1;
        if (!provisional && !inViewport && !this.layout.states.has(place.ref)) continue;
        const depth = -world.clone().applyMatrix4(camera.matrixWorldInverse).z;
        const extent = place.diameterKm ?? body.displayRadius * .005;
        const apparent = extent * scale * focalPixels / Math.max(1e-12, depth);
        let eligibility = place === selected ? 10 : apparent / place.label.minPixels;
        if (!provisional && eligibility < .75) {
          // Still project a retained label while it fades at the exit threshold.
          if (!this.layout.states.has(place.ref)) continue;
        }
        const font = place === selected ? 14 : place.label.class === 'major' ? 13 : 12;
        const key = `${place.ref}:${font}`;
        let textWidth = this.widths.get(key);
        if (textWidth === undefined) {
          if (this.text) this.text.font = `${font}px system-ui, sans-serif`;
          textWidth = this.text?.measureText(place.name).width ?? place.name.length * font * .6;
          this.widths.set(key, textWidth);
        }
        const box = placeLabelBox((p.x + 1) * width / 2, (1 - p.y) * height / 2, textWidth, font);
        if (!provisional && (box.x0 < 8 || box.x1 > width - 8 || box.y0 < 8 || box.y1 > height - 8)) {
          if (!this.layout.states.has(place.ref)) continue;
          eligibility = 0;
        }
        candidates.push({ id: place.ref, place, world, source: 'reference-shape', font, box, selected: place === selected,
          eligibility, priority: place.label.importance + Math.min(6, Math.log2(Math.max(1, apparent))) });
      }
    }
    // Projection/eligibility precede the cap. No cell quota can starve a major
    // visible feature behind a dense catalog cell or the invisible hemisphere.
    candidates.sort((a,b) => Number(!!b.selected) - Number(!!a.selected)
      || (b.priority + (this.layout.states.get(b.id)?.accepted ? 8 : 0)) - (a.priority + (this.layout.states.get(a.id)?.accepted ? 8 : 0)) || a.id.localeCompare(b.id));
    const retained = candidates.filter(p => this.layout.states.has(p.id));
    const retainedIds = new Set(retained.map(p => p.id));
    const projected = [...retained, ...candidates.filter(p => !retainedIds.has(p.id)).slice(0, 512 - retained.length)];
    for (const id of this.layout.states.keys()) if (!candidates.some(p => p.id === id)) invalidated.add(id);
    this.metrics.candidates = projected.length;
    const budget = new AnnotationBudget(this.instantFades ? 100 : 2);
    // Results whose line of sight was taken from a view the user has left.
    const obsolete = new Set<string>();
    // Oldest result first guarantees refresh progress during continuous motion.
    const scheduled = [...projected].sort((a,b) => Number(!!b.selected) - Number(!!a.selected)
      || Number(!!this.layout.states.get(b.id)?.accepted) - Number(!!this.layout.states.get(a.id)?.accepted)
      || (this.advancedAt.get(a.id) ?? -Infinity) - (this.advancedAt.get(b.id) ?? -Infinity)
      || (this.visibility.get(a.id)?.at ?? -Infinity) - (this.visibility.get(b.id)?.at ?? -Infinity) || b.priority - a.priority);
    for (const p of scheduled) {
      const body = meshes.get(p.place.layer.body)!;
      const los = this.visibility.get(p.id);
      const tolerance = Math.max(1e-10, camera.position.distanceTo(p.world) * .002);
      const due = !los || los.body !== body || los.revision !== body.terrainRevision || start - los.at >= 200 || los.eye.distanceTo(camera.position) > tolerance || los.point.distanceTo(p.world) > tolerance * .1;
      if (due) {
        let result: { value: Visibility | null } | undefined;
        if (work) {
          let pending = this.pending.get(p.id);
          if (pending && pending.body !== body) { pending.steps.return(null); this.pending.delete(p.id); pending = undefined; }
          if (!pending) {
            const eye = camera.position.clone(), revision = body.terrainRevision;
            const refresh = !los || los.body !== body || los.revision !== revision || start - los.anchoredAt >= 200;
            const query = work(p.place, body, los?.body === body ? los.anchor : undefined, refresh);
            const steps = (function* (): Generator<void, Visibility | null> {
              const value = yield* query;
              if (!value) return null;
              const point = value.point ?? value.anchor.offsetKm.clone().multiplyScalar(scale).applyQuaternion(placeToWorldQuaternion(body)).add(body.position);
              return { ...value, point, eye: value.eye ?? eye, at: performance.now(), takenAt: start, anchoredAt: refresh || value.anchor !== los?.anchor ? performance.now() : los!.anchoredAt, revision, body };
            })();
            pending = { body, takenAt: start, steps };
            this.pending.set(p.id, pending);
          }
          // Advance small chunks under one shared deadline, including cold queries.
          let step = budget.run(() => pending!.steps.next());
          let chunks = 0;
          const turnLimit = this.instantFades ? Infinity : this.layout.states.get(p.id)?.accepted ? 64 : 16;
          while (step) {
            this.advancedAt.set(p.id, start);
            if (step.value.done) { result = { value: step.value.value }; this.pending.delete(p.id); break; }
            if (++chunks >= turnLimit) break;
            step = budget.run(() => pending!.steps.next());
          }
        } else result = budget.run(() => {
          const refreshAnchor = !los || los.body !== body || los.revision !== body.terrainRevision || start - los.anchoredAt >= 200;
          let anchor = refreshAnchor ? placeAnchor(p.place, body, 'resident') : los.anchor;
          if (refreshAnchor && anchor && renderedAnchor && anchor.source !== 'source-height') anchor = renderedAnchor(p.place, body, anchor) ?? anchor;
          if (!anchor) return null;
          const world = anchor.offsetKm.clone().multiplyScalar(scale).applyQuaternion(placeToWorldQuaternion(body)).add(body.position);
          return { anchor, eye: camera.position.clone(), point: world, hidden: occluded(world), at: start, takenAt: start, anchoredAt: refreshAnchor ? start : los!.anchoredAt, revision: body.terrainRevision, body };
        });
        if (result) {
          if (result.value) this.visibility.set(p.id, result.value);
          else { this.visibility.delete(p.id); invalidated.add(p.id); }
          this.metrics.losChecks++;
        } else this.metrics.losDeferred++;
      }
      const checked = this.visibility.get(p.id);
      if (!checked) continue;
      p.source = checked.anchor.source;
      p.world.copy(checked.anchor.offsetKm).multiplyScalar(scale).applyQuaternion(placeToWorldQuaternion(body)).add(body.position);
      // The surface anchor is body-fixed and survives any view change, but
      // `hidden` holds only for the view the query started from. Judge it by
      // that frame, never by when it finished: a result taken before the
      // body's last jump or seek is obsolete.
      if (checked.takenAt < (this.views.get(body)?.jumpedAt ?? -Infinity)) obsolete.add(p.id);
      // Refinement can move a point. Cheap projection still runs every frame,
      // using the last completed surface anchor if expensive work is deferred.
      const screen = p.world.clone().project(camera);
      if (screen.z < -1 || screen.z > 1) { invalidated.add(p.id); continue; }
      const cx = (p.box.x0 + p.box.x1) / 2, cy = (p.box.y0 + p.box.y1) / 2;
      const dx = (screen.x + 1) * width / 2 - cx, dy = (1 - screen.y) * height / 2 - cy;
      p.box = { x0:p.box.x0+dx, x1:p.box.x1+dx, y0:p.box.y0+dy, y1:p.box.y1+dy };
      const depth = -p.world.clone().applyMatrix4(camera.matrixWorldInverse).z;
      const extent = p.place.diameterKm ?? body.displayRadius * .005;
      p.eligibility = p.selected ? 10 : extent * scale * focalPixels / Math.max(1e-12, depth) / p.place.label.minPixels;
      if (p.box.x0 < 8 || p.box.x1 > width - 8 || p.box.y0 < 8 || p.box.y1 > height - 8) p.eligibility = 0;
    }
    // An obsolete result says nothing about the current view, so it admits no
    // name: a cold one waits for a query from the new view. A name already on
    // screen holds its place until that query answers (incumbents are queried
    // first), so a jump that still sees it does not make it flash out and back.
    const current = (p: Projection) => {
      const los = this.visibility.get(p.id);
      const body = meshes.get(p.place.layer.body)!;
      if (!los || obsolete.has(p.id) || los.body !== body || los.revision !== body.terrainRevision) return false;
      const tolerance = Math.max(1e-10, camera.position.distanceTo(p.world) * .002);
      return los.eye.distanceTo(camera.position) <= tolerance && los.point.distanceTo(p.world) <= tolerance * .1;
    };
    const answered = new Set(projected.filter(current).map(p => p.id));
    this.settled = projected.every(p => answered.has(p.id) || (!this.visibility.has(p.id) && invalidated.has(p.id)));
    // A still picture shows no name on an answer for another view or place.
    const unproven = (id: string) => this.instantFades ? !answered.has(id) : obsolete.has(id) && !this.layout.states.has(id);
    for (const p of projected) {
      if (this.visibility.get(p.id)?.hidden) invalidated.add(p.id);
    }
    // Area-aware spacing: sparse at a whole globe, progressively more at a
    // regional/surface view. This is a layout clearance, not a source footprint.
    const clearance = (p: Projection) => {
      const body = meshes.get(p.place.layer.body)!;
      const disk = body.displayRadius * scale * focalPixels / Math.max(1e-12, camera.position.distanceTo(body.position));
      const spacing = p.selected ? 6 : Math.max(12, Math.min(100, 45000 / Math.max(200, disk)));
      const gap = Math.max(12, spacing * .25);
      return { spacing, entryBox: { x0:p.box.x0-spacing-gap, x1:p.box.x1+spacing+gap, y0:p.box.y0-spacing*.45-gap, y1:p.box.y1+spacing*.45+gap } };
    };
    // Cooperative completion order must not let a cheap low-priority query
    // claim incumbency before a higher-priority cold candidate has answered.
    // A waiting candidate holds back only lower-priority candidates whose
    // entry footprint overlaps its own (a plausible layout conflict), and only
    // for PLACE_ADMISSION_HOLD_MS; unrelated labels enter as soon as their own
    // query completes. Existing labels remain eligible throughout.
    const holding: ScreenRect[] = [];
    const admitted = new Set<string>();
    for (const p of projected) {
      const waiting = (!this.visibility.has(p.id) || unproven(p.id)) && !invalidated.has(p.id);
      if (!waiting) this.waitingSince.delete(p.id);
      else if (!this.waitingSince.has(p.id)) this.waitingSince.set(p.id, start);
      const { entryBox } = clearance(p);
      if (!work || this.layout.states.get(p.id)?.accepted || !holding.some(box => rectsOverlap(box, entryBox))) admitted.add(p.id);
      if (work && waiting && start - this.waitingSince.get(p.id)! < PLACE_ADMISSION_HOLD_MS) holding.push(entryBox);
    }
    const visible = projected.filter(p => admitted.has(p.id) && !invalidated.has(p.id) && !unproven(p.id)
      && this.visibility.get(p.id)?.hidden === false);
    const layoutCandidates = visible.map(p => {
      const { spacing, entryBox } = clearance(p);
      // Entry clearance applies to viewport edges as well as neighboring names.
      // A collision loser near an edge must not briefly reclaim a departing
      // neighbor's slot just before its own text leaves the viewport. Incumbents
      // retain their ordinary text bounds, so panning still gives a smooth exit.
      const enteringAtEdge = !this.layout.states.get(p.id)?.accepted
        && (entryBox.x0 < 8 || entryBox.x1 > width-8 || entryBox.y0 < 8 || entryBox.y1 > height-8);
      return { ...p, renderBox: p.box, eligibility: enteringAtEdge && !p.selected ? 0 : p.eligibility, entryBox,
        box: { x0: p.box.x0-spacing, x1:p.box.x1+spacing, y0:p.box.y0-spacing*.45, y1:p.box.y1+spacing*.45 } };
    });
    const wanted = layoutCandidates.find(p => p.selected && p.eligibility > 0);
    // Wider than the layout needs, because body labels answer a frame later
    // and must stay clear while the camera moves.
    this.selectedRect = wanted ? { x0: wanted.box.x0 - 8, x1: wanted.box.x1 + 8, y0: wanted.box.y0 - 3, y1: wanted.box.y1 + 3 } : null;
    const states = this.layout.update(layoutCandidates, obstacles, start, invalidated);
    this.drawn = [];
    const alive = new Set<string>();
    const byId = new Map(visible.map(p => [p.id,p]));
    for (const state of states) {
      const p = byId.get(state.id)!;
      alive.add(p.id);
      let el = this.labels.get(p.id);
      if (!el) {
        el = document.createElement('div'); el.className = 'cl-place-name';
        el.style.cssText = 'position:absolute;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:280px;font-family:system-ui,sans-serif;line-height:1;letter-spacing:.02em;pointer-events:none;text-shadow:-1px -1px 1px #10151bed,1px -1px 1px #10151bed,-1px 1px 1px #10151bed,1px 1px 1px #10151bed,0 0 3px #000';
        el.dataset.placeRef = p.id;
        this.container.appendChild(el); this.labels.set(p.id, el);
      }
      // No drawn surface is under this name now: say that its position is approximate.
      const label = p.source === 'reference-shape' || p.source === 'last-surface' ? `≈ ${p.place.name}` : p.place.name;
      if (el.textContent !== label) el.textContent = label;
      el.style.display = 'block'; el.style.left = `${p.box.x0 + 3}px`; el.style.top = `${p.box.y0 + 3}px`;
      el.style.fontSize = `${p.font}px`; el.style.fontWeight = p.selected ? '600' : '400';
      el.style.color = p.selected ? '#ffe2a6' : p.place.label.class === 'major' ? '#e4e5df' : '#cbd0d0';
      el.style.opacity = String(state.opacity * (p.selected ? 1 : .85));
      el.dataset.accepted = String(state.accepted);
      el.dataset.anchor = p.source; el.dataset.labelClass = p.place.label.class;
      if (state.accepted && state.opacity >= .5) this.drawn.push({ place:p.place, box:p.box });
      this.metrics[p.source === 'terrain-sample' ? 'terrain' : p.source === 'rendered-surface' ? 'rendered' : 'reference']++;
    }
    for (const [id,el] of this.labels) if (!alive.has(id)) { el.remove(); this.labels.delete(id); }
    const projectedIds = new Set(projected.map(p => p.id));
    // Keep offscreen samples in the current region: deleting them on a
    // frustum exit would admit their provisional reference points again next
    // frame and repeatedly raycast them. Bound the warm cache independently.
    for (const id of this.advancedAt.keys()) if (!considered.has(id)) this.advancedAt.delete(id);
    for (const id of this.waitingSince.keys()) if (!considered.has(id)) this.waitingSince.delete(id);
    const live = new Set(meshes.values());
    for (const body of this.views.keys()) if (!live.has(body)) this.views.delete(body);
    for (const id of this.visibility.keys()) if (!considered.has(id)) this.visibility.delete(id);
    for (const [id, pending] of this.pending) if (!considered.has(id)) { pending.steps.return(null); this.pending.delete(id); }
    if (this.visibility.size > 1024) {
      const cold = [...this.visibility].filter(([id]) => !projectedIds.has(id)).sort((a,b) => a[1].at-b[1].at);
      for (const [id] of cold) { if (this.visibility.size <= 1024) break; this.visibility.delete(id); }
    }
    this.metrics.drawn = this.drawn.length;
    this.metrics.handoffs = this.layout.handoffs;
    this.metrics.enters = this.layout.enters; this.metrics.exits = this.layout.exits;
    this.metrics.cpuMs = performance.now() - start;
  }
  dispose(): void { for (const pending of this.pending.values()) pending.steps.return(null); this.pending.clear(); this.unsubscribe(); for (const label of this.labels.values()) label.remove(); this.labels.clear(); this.layout.clear(); }
}
