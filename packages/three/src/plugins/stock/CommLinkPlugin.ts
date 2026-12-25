import * as THREE from 'three';
import { exploratoryData, hasLineOfSight, PLUGIN_DATA_COLORS, type ContactWindow, type ExploratoryData, type HostData } from '@cosmolabe/core';
import type { RendererPlugin } from '../RendererPlugin.js';
import { SURFACE_TILE_HOLDOUT_LAYER } from '../../SurfaceTileHoldout.js';
import type { RendererContext } from '../RendererContext.js';

/** A communication link between two bodies during a time window. */
export interface CommLink extends ContactWindow {
  /** @deprecated Colors follow data authority; this override is ignored. */
  color?: number | string;
}

/**
 * Stock plugin: draws lines between spacecraft and ground stations/relays
 * during host contact windows, or exploratory line-of-sight within candidate windows.
 *
 * Usage:
 *   const plugin = new CommLinkPlugin();
 *   plugin.setLinks([
 *     { spacecraft: 'SC', station: 'DSN-Goldstone', startEt: 100, endEt: 500 },
 *   ]);
 *   renderer.use(plugin);
 */
export class CommLinkPlugin implements RendererPlugin {
  readonly name = 'comm-link';

  private links: CommLink[] = [];
  private contacts: HostData<readonly ContactWindow[]> | undefined;

  /** Undefined enables geometry fallback. An empty host schedule means no
   * contacts: it must not fall back to viewer computations. */
  setContactWindows(contacts: HostData<readonly ContactWindow[]> | undefined): void {
    const interval = (i: { startEt: number; endEt: number }) =>
      Number.isFinite(i.startEt) && Number.isFinite(i.endEt) && i.endEt >= i.startEt;
    if (contacts) {
      for (const window of contacts.value) {
        if (!interval(window)) throw new Error('Invalid contact window');
      }
      const bounds = contacts.provenance.validity;
      if (bounds && !interval(bounds)) throw new Error('Invalid contact validity');
    }
    // Copy so later mutation of the host's retained arrays, windows or validity
    // bounds cannot bypass validation/rebuild.
    const validity = contacts?.provenance.validity;
    this.contacts = contacts && Object.freeze({
      ...contacts,
      provenance: Object.freeze({ ...contacts.provenance, validity: validity && Object.freeze({ startEt: validity.startEt, endEt: validity.endEt }) }),
      value: Object.freeze(contacts.value.map(w => Object.freeze({ ...w }))),
    });
    if (this.ctx) this.rebuild();
  }

  /** The validated, immutable copy of the host's contacts, if any. */
  get contactWindows(): HostData<readonly ContactWindow[]> | undefined {
    return this.contacts;
  }

  /** The current strategy's product, available to inspectors and hosts. */
  get data(): HostData<readonly ContactWindow[]> | ExploratoryData<{ readonly candidateWindows: readonly ContactWindow[] }> {
    return this.contacts ?? exploratoryData({ candidateWindows: Object.freeze(this.links.map(l => Object.freeze({ ...l }))) }, {
      id: 'comm-link:line-of-sight', kind: 'analysis', classification: 'exploratory',
      source: 'Viewer straight-line geometry; link intervals are candidate bounds',
    });
  }
  private lines: Array<{ link: ContactWindow; line: THREE.Line }> = [];
  private ctx: RendererContext | null = null;

  /** Set the communication links. Rebuilds visuals if already attached. */
  setLinks(links: CommLink[]): void {
    this.links = links.map(link => ({ ...link }));
    if (this.ctx) this.rebuild();
  }

  onSceneSetup(ctx: RendererContext): void {
    this.ctx = ctx;
    this.rebuild();
  }

  onBeforeRender(et: number, ctx: RendererContext): void {
    for (const entry of this.lines) {
      const { link, line } = entry;
      const validity = this.contacts?.provenance.validity;
      const active = Number.isFinite(et) && et >= link.startEt && et <= link.endEt
        && (!validity || (et >= validity.startEt && et <= validity.endEt))
        && (this.contacts !== undefined || hasLineOfSight(ctx.universe, link.spacecraft, link.station, et));
      if (!active) {
        line.visible = false;
        continue;
      }

      // Meshes keep their last position while a body is absent or its ephemeris
      // has a gap, so check presence/coverage here; this is not a LOS check.
      const scBm = ctx.getBodyMesh(link.spacecraft);
      const stBm = ctx.getBodyMesh(link.station);
      if (!scBm || !stBm || ![link.spacecraft, link.station].every(name =>
        ctx.universe.isPresentAt(name, et) && ctx.universe.absolutePositionOf(name, et).every(Number.isFinite))) {
        line.visible = false;
        continue;
      }

      const ends = inFrontOfCamera(scBm.position, stBm.position, ctx.camera);
      if (!ends) {
        line.visible = false;
        continue;
      }
      line.visible = true;
      const positions = line.geometry.attributes.position as THREE.BufferAttribute;
      positions.setXYZ(0, ends[0].x, ends[0].y, ends[0].z);
      positions.setXYZ(1, ends[1].x, ends[1].y, ends[1].z);
      positions.needsUpdate = true;
      line.geometry.computeBoundingSphere();
    }
  }

  dispose(): void {
    for (const entry of this.lines) {
      entry.line.geometry.dispose();
      (entry.line.material as THREE.Material).dispose();
      this.ctx?.scene.remove(entry.line);
    }
    this.lines = [];
    this.ctx = null;
  }

  private rebuild(): void {
    if (!this.ctx) return;
    const ctx = this.ctx;
    this.dispose();
    this.ctx = ctx;

    for (const link of this.contacts?.value ?? this.links) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 0, 0, 0], 3));

      const material = new THREE.LineBasicMaterial({
        toneMapped: false,
        color: this.contacts ? PLUGIN_DATA_COLORS.host : PLUGIN_DATA_COLORS.exploratory,
        transparent: true,
        opacity: 0.6,
        depthWrite: false,
      });

      const line = new THREE.Line(geometry, material);
      line.visible = false;
      line.renderOrder = -1;
      // Keep the link in front of streamed surface tiles, which draw in a later pass.
      line.layers.enable(SURFACE_TILE_HOLDOUT_LAYER);
      this.ctx.scene.add(line);
      this.lines.push({ link, line });
    }
  }
}

const _forward = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _offset = new THREE.Vector3();
/** How far in front of the camera a clipped end goes, relative to the other end's depth. */
const CLIP_DEPTH = 1e-3;

/**
 * The part of the segment in front of the camera, or null when none is. A
 * link to a far body often runs past the camera (up from a station toward a
 * spacecraft overhead). Left to the GPU, the end behind the camera is clipped
 * against the renderer's tiny near plane, and the whole line can be lost; so
 * it is clipped here, to a point just in front of the camera, instead.
 */
function inFrontOfCamera(a: THREE.Vector3, b: THREE.Vector3, camera: THREE.Camera | undefined): [THREE.Vector3, THREE.Vector3] | null {
  _a.copy(a);
  _b.copy(b);
  if (!camera) return [_a, _b];
  camera.getWorldDirection(_forward);
  const da = _forward.dot(_offset.subVectors(_a, camera.position));
  const db = _forward.dot(_offset.subVectors(_b, camera.position));
  if (da <= 0 && db <= 0) return null;
  if (da > 0 && db > 0) return [_a, _b];
  // One end is behind: move it along the segment to just in front.
  const [front, back, dFront, dBack] = da > 0 ? [_a, _b, da, db] : [_b, _a, db, da];
  const t = (dFront - dFront * CLIP_DEPTH) / (dFront - dBack);
  back.lerpVectors(front, back, t);
  return [_a, _b];
}
