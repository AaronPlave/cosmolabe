import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import type { Body } from '@cosmolabe/core';
import { EventMarkers, clipSegmentInFront, eventAnchorOpacityAtSphere, pickEventMarkerGroups, type EventMarker } from './EventMarkers.js';
import { TrajectoryLine } from './TrajectoryLine.js';
import { EVENT_LEAD_POLICY, UniverseRenderer, eventLeadRequest, eventPiecesOnLines, selectEventTrajectoryBody, trajectoryLineResolver } from './UniverseRenderer.js';
import {
  BODY_FIXED, Body as CoreBody, FixedPointTrajectory, UniformRotation, Universe, type GeometryEvent,
} from '@cosmolabe/core';

const body = { name: 'Europa Clipper' } as Body;

function marker(overrides: Partial<EventMarker> = {}): EventMarker {
  return {
    id: 'e1', queryId: 'q1', kind: 'future-kind', temporality: 'instant',
    startEt: 100, endEt: 100, ...overrides,
  };
}

afterEach(() => vi.restoreAllMocks());

describe('EventMarkers', () => {
  it('reads draw-enabled selected geometry without counting unavailable, occluded or hidden glyphs', () => {
    let available = false;
    const group = new EventMarkers(body, { sampleAvailable: () => available });
    group.setMarkers([marker({ selected: true })]);
    group.update(1, [0, 0, 0], (_name, et) => [et, 0, 0], [0, 100]);
    expect(group.visibilityFor('e1', 'q1')).toEqual({ glyphs: 0, spans: 0 });
    available = true;
    group.update(1, [0, 0, 0], (_name, et) => [et, 0, 0], [0, 100]);
    expect(group.visibilityFor('e1', 'q1').glyphs).toBe(1);
    expect(group.visibilityFor('e1', 'different-query').glyphs).toBe(0);
    group.applyAnchorOpacity(() => 0);
    expect(group.visibilityFor('e1', 'q1').glyphs).toBe(0);
    group.applyAnchorOpacity(() => 1);
    group.visible = false;
    expect(group.visibilityFor('e1', 'q1').glyphs).toBe(0);
    group.dispose();
  });
  it('keeps cached glyphs and span anchors registered as a local plot rotates and translates', () => {
    const transform = new THREE.Matrix4().makeRotationZ(Math.PI/2).setPosition(10,20,30);
    const positions = new Float32Array([1,0,0,2,0,0,3,0,0]);
    const group = new EventMarkers(body,{depthTest:true,path:()=>[{positions,times:new Float64Array([10,15,20]),count:3}],transform:()=>transform});
    group.setMarkers([marker({temporality:'interval',startEt:10,endEt:20,selected:true})]);
    const resolve=vi.fn((_name:string,t:number):[number,number,number]=>[1+(t-10)/5,0,0]);
    group.update(1,[0,0,0],resolve,[10,20]);
    expect(group.anchorAt('e1','q1',15)?.toArray()).toEqual([10,22,30]);
    const sprites=group.children.filter(c=>c instanceof THREE.Sprite);
    expect(sprites.some(s=>s.position.distanceTo(new THREE.Vector3(10,22,30))<1e-10)).toBe(true);
    expect((sprites[0] as THREE.Sprite).material.depthTest).toBe(true);
    const calls=resolve.mock.calls.length;transform.makeRotationZ(Math.PI).setPosition(40,50,60);
    group.update(1,[0,0,0],resolve,[10,20]);
    expect(resolve.mock.calls.length).toBe(calls); // cached native positions remain valid
    expect(group.anchorAt('e1','q1',15)?.distanceTo(new THREE.Vector3(38,50,60))).toBeLessThan(1e-10);
    expect(sprites.some(s=>s.position.distanceTo(new THREE.Vector3(38,50,60))<1e-10)).toBe(true);group.dispose();
  });

  it('fades a whole glyph across a planet limb and hides it well behind the body', () => {
    const camera = new THREE.Vector3(0, 0, 10);
    const center = new THREE.Vector3();
    const opacity = (x: number, z = -10) => eventAnchorOpacityAtSphere(
      new THREE.Vector3(x, 0, z), camera, center, 2, 100,
    );
    expect(opacity(0)).toBe(0);
    expect(opacity(4)).toBeGreaterThan(0);
    expect(opacity(4)).toBeLessThan(1);
    expect(opacity(5)).toBe(1);
    expect(opacity(0, 5)).toBe(1); // anchor in front of the body
  });

  it('applies anchor opacity to the entire sprite, without overriding the trail fade', () => {
    const group = new EventMarkers(body);
    group.setMarkers([marker({ selected: true })]);
    group.update(1, [0, 0, 0], () => [0, 0, 0], [90, 100]);
    const sprite = group.children[0] as THREE.Sprite;
    const material = sprite.material as THREE.SpriteMaterial;
    expect(material.depthTest).toBe(false);
    group.applyAnchorOpacity(() => 0.4);
    expect(material.opacity).toBeCloseTo(0.4);
    expect(sprite.visible).toBe(true);
    group.applyAnchorOpacity(() => 0);
    expect(sprite.visible).toBe(false);
    group.applyAnchorOpacity(() => 1);
    expect(sprite.visible).toBe(true);
    group.update(1, [0, 0, 0], () => [0, 0, 0], [101, 200]);
    group.applyAnchorOpacity(() => 1);
    expect(sprite.visible).toBe(false);
    group.dispose();

    const faded = new EventMarkers(body);
    faded.setMarkers([marker()]);
    faded.update(1, [0, 0, 0], () => [0, 0, 0], [90, 100], () => 0.5);
    faded.applyAnchorOpacity(() => 0.4);
    expect(((faded.children[0] as THREE.Sprite).material as THREE.SpriteMaterial).opacity).toBeCloseTo(0.2);
    faded.dispose();
  });

  it('places an instant through its trajectory-frame resolver and center offset', () => {
    const group = new EventMarkers(body);
    group.setMarkers([marker({ selected: true })]);
    // Local Clipper-on-Jupiter-arc position + Jupiter's current scene offset.
    group.update(0.01, [1000, 2000, 3000], (_name, et) => [et, et + 1, et + 2], [90, 100]);

    const sprite = group.children.find((child): child is THREE.Sprite => child instanceof THREE.Sprite);
    expect(sprite?.position.toArray()).toEqual([11, 21.01, 31.02]);
    group.dispose();
  });

  it('draws a compact midpoint diamond and two boundary caps without a duplicate trajectory', () => {
    const group = new EventMarkers(body, { intervalSamples: 5 });
    group.setMarkers([marker({ temporality: 'interval', startEt: 10, endEt: 20, selected: true })]);
    group.update(1, [1, 2, 3], (_name, et) => [et, et * 2, et * 3], [10, 20]);

    const sprites = group.children.filter((child): child is THREE.Sprite => child instanceof THREE.Sprite);
    expect(group.children.some((child) => child instanceof THREE.Line)).toBe(false);
    expect(sprites.map((sprite) => sprite.name)).toEqual([
      'future-kind_e1_midpoint', 'future-kind_e1_start', 'future-kind_e1_end',
    ]);
    expect(sprites[0].position.toArray()).toEqual([16, 32, 48]);
    expect(sprites[1].position.toArray()).toEqual([11, 22, 33]);
    expect(sprites[2].position.toArray()).toEqual([21, 42, 63]);
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 500);
    camera.position.set(0, 0, 200);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld();
    for (const [sprite, et] of sprites.map((sprite, i) => [sprite, [15, 10, 20][i]] as const)) {
      const projected = sprite.position.clone().project(camera);
      const hit = group.pick(camera, (projected.x + 1) * 500, (1 - projected.y) * 500, 1000, 1000);
      expect(hit?.marker.id).toBe('e1');
      expect(hit?.et).toBe(et);
    }
    group.dispose();
  });

  it('keeps future results off the scene until their owning trail reaches them', () => {
    const group = new EventMarkers(body);
    group.setMarkers([marker()]);
    group.update(1, [0, 0, 0], (_name, et) => [et, 0, 0], [0, 99]);
    // Not reached yet: nothing drawn, and no sprite made for it.
    expect(group.children.some(child => child.visible)).toBe(false);
    expect(group.spriteCount()).toBe(0);
    group.update(1, [0, 0, 0], (_name, et) => [et, 0, 0], [90, 100]);
    const sprite = group.children[0] as THREE.Sprite;
    expect(sprite.visible).toBe(true);
    group.update(1, [0, 0, 0], (_name, et) => [et, 0, 0], [101, 200]);
    expect(sprite.visible).toBe(false);
    group.dispose();
  });

  it('clips interval annotations to the visible trail and hides a stale selection', () => {
    const group = new EventMarkers(body, { intervalSamples: 5 });
    group.setMarkers([marker({ temporality: 'interval', startEt: 10, endEt: 20, selected: true })]);
    group.update(1, [0, 0, 0], (_name, et) => [et, 0, 0], [0, 15]);
    const sprites = group.children.filter((child): child is THREE.Sprite => child instanceof THREE.Sprite);
    expect(sprites.map((sprite) => sprite.visible)).toEqual([true, true, false]);
    group.update(1, [0, 0, 0], (_name, et) => [et, 0, 0], [30, 40]);
    expect(sprites.every((sprite) => !sprite.visible)).toBe(true);
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
    camera.position.z = 10;
    camera.updateMatrixWorld();
    expect(group.pick(camera, 100, 100, 200, 200)).toBeNull();
    group.update(1, [0, 0, 0], (_name, et) => [et, 0, 0], [10, 20]);
    expect(sprites[0].visible).toBe(true);
    group.dispose();
  });

  it('keeps caps attached to the resolved trajectory while the playhead advances', () => {
    const group = new EventMarkers(body, { intervalSamples: 5 });
    group.setMarkers([marker({ temporality: 'interval', startEt: 10, endEt: 20, selected: true })]);
    const resolve = (_name: string, et: number): [number, number, number] => [et, et * et, 0];
    group.update(2, [1, 0, 0], resolve, [10, 16]);
    const start = group.children.find((child): child is THREE.Sprite => child instanceof THREE.Sprite && child.name.endsWith('_start'))!;
    const end = group.children.find((child): child is THREE.Sprite => child instanceof THREE.Sprite && child.name.endsWith('_end'))!;
    expect(start.position.toArray()).toEqual([22, 200, 0]);
    expect(end.position.toArray()).toEqual([42, 800, 0]);
    expect(end.visible).toBe(false);
    group.update(2, [1, 0, 0], resolve, [10, 17.5]);
    expect(end.visible).toBe(false);
    group.update(2, [1, 0, 0], resolve, [10, 13]);
    expect(start.visible).toBe(true);
    group.update(2, [1, 0, 0], resolve, [10, 20]);
    expect(end.visible).toBe(true);
    group.dispose();
  });

  it('does not move the interval glyph to the advancing trail edge before its midpoint', () => {
    const group = new EventMarkers(body, { intervalSamples: 5 });
    group.setMarkers([marker({ temporality: 'interval', startEt: 10, endEt: 20, selected: true })]);
    group.update(1, [0, 0, 0], (_name, et) => [et, 0, 0], [10, 12.5]);
    const span = group.children.find((child): child is THREE.Sprite => child instanceof THREE.Sprite && child.name.endsWith('_midpoint'))!;

    expect(span.position.x).toBe(15);
    expect(span.visible).toBe(false);

    group.update(1, [0, 0, 0], (_name, et) => [et, 0, 0], [10, 15]);
    expect(span.position.x).toBe(15);
    expect(span.visible).toBe(true);

    group.update(1, [0, 0, 0], (_name, et) => [et, 0, 0], [12.5, 17.5]);
    expect(span.position.x).toBe(15);
    expect(span.visible).toBe(true);

    group.update(1, [0, 0, 0], (_name, et) => [et, 0, 0], [17.5, 20]);
    expect(span.visible).toBe(false);
    group.dispose();
  });

  it('picks only sprites currently visible in the scene', () => {
    const group = new EventMarkers(body);
    group.setMarkers([marker()]);
    group.update(1, [0, 0, 0], () => [0, 0, 0], [0, 99]);
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
    camera.position.z = 10;
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld();
    expect(group.pick(camera, 100, 100, 200, 200)).toBeNull();
    group.update(1, [0, 0, 0], () => [0, 0, 0], [90, 100]);
    expect(group.pick(camera, 100, 100, 200, 200)?.marker.id).toBe('e1');
    group.dispose();
  });

  it('chooses the visually nearest marker across trajectory groups', () => {
    const far = new EventMarkers(body);
    const near = new EventMarkers(body);
    far.setMarkers([marker({ id: 'far' })]);
    near.setMarkers([marker({ id: 'near' })]);
    far.update(1, [0, 0, 0], () => [0.4, 0, 0], [90, 100]);
    near.update(1, [0, 0, 0], () => [0.1, 0, 0], [90, 100]);
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
    camera.position.z = 10;
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld();
    expect(pickEventMarkerGroups([far, near], camera, 102, 100, 200, 200)?.marker.id).toBe('near');
    expect(pickEventMarkerGroups([far, near], camera, 118, 100, 200, 200)).toBeNull();
    far.dispose();
    near.dispose();
  });

  it('skips an occluded candidate and still finds another event on the same arc', () => {
    const group = new EventMarkers(body);
    group.setMarkers([marker({ id: 'behind', startEt: 100, endEt: 100 }), marker({ id: 'visible', startEt: 101, endEt: 101 })]);
    group.update(1, [0, 0, 0], (_name, et) => [et === 100 ? 0 : 0.05, 0, 0], [90, 101]);
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
    camera.position.z = 10;
    camera.updateMatrixWorld();
    const hit = group.pick(camera, 100, 100, 200, 200, 11, (point) => point.x > 0);
    expect(hit?.marker.id).toBe('visible');
    group.dispose();
  });

  it('chooses the selected glyph when two marker centers overlap', () => {
    const ordinary = new EventMarkers(body);
    const selected = new EventMarkers(body);
    ordinary.setMarkers([marker({ id: 'ordinary' })]);
    selected.setMarkers([marker({ id: 'selected', selected: true })]);
    ordinary.update(1, [0, 0, 0], () => [0, 0, 0], [90, 100]);
    selected.update(1, [0, 0, 0], () => [0, 0, 0], [90, 100]);
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
    camera.position.z = 10;
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld();
    expect(pickEventMarkerGroups([selected, ordinary], camera, 100, 100, 200, 200)?.marker.id).toBe('selected');
    ordinary.dispose();
    selected.dispose();
  });

  it('carries state as open → softly filled → solid, not by size', () => {
    const group = new EventMarkers(body);
    group.setMarkers([marker({ color: 0x71b896 })]);
    group.update(1, [0, 0, 0], () => [0, 0, 0], [90, 100]);
    const sprite = group.children[0] as THREE.Sprite;
    const material = sprite.material as THREE.SpriteMaterial;
    const uniforms = material.userData.eventGlyphUniforms;
    const baseScale = sprite.scale.x;
    const baseStroke = uniforms.eventGlyphStrokeCssPx.value;
    expect(material.map).toBeNull();
    expect(uniforms.eventGlyphFill.value).toBe(0);
    const originalColor = material.color.getHex();

    group.setPreview({ id: 'e1', queryId: 'q1' });
    expect(uniforms.eventGlyphFill.value).toBeGreaterThan(0.2);
    expect(uniforms.eventGlyphFill.value).toBeLessThan(0.5);
    expect(uniforms.eventGlyphStrokeCssPx.value).toBeGreaterThan(baseStroke);
    expect(material.color.getHex()).toBe(originalColor);
    expect(sprite.scale.x / baseScale).toBeGreaterThan(1);
    expect(sprite.scale.x / baseScale).toBeLessThanOrEqual(1.05);
    group.setPreview(null);
    expect(uniforms.eventGlyphFill.value).toBe(0);
    expect(group.anchorFor('e1', 'q1')?.toArray()).toEqual([0, 0, 0]);

    group.setMarkers([marker({ color: 0x71b896, selected: true })]);
    group.update(1, [0, 0, 0], () => [0, 0, 0], [90, 100]);
    const selected = group.children[0] as THREE.Sprite;
    const selectedUniforms = (selected.material as THREE.SpriteMaterial).userData.eventGlyphUniforms;
    expect(selectedUniforms.eventGlyphFill.value).toBe(1);
    expect(selected.scale.x / baseScale).toBeLessThanOrEqual(1.15);
    group.dispose();
  });

  it('sizes glyphs in CSS pixels regardless of viewport height or FOV', () => {
    const pixelHeight = (fov: number, height: number) => {
      const group = new EventMarkers(body);
      group.setMarkers([marker()]);
      const camera = new THREE.PerspectiveCamera(fov, 1, 0.1, 100);
      group.update(1, [0, 0, 0], () => [0, 0, 0], [90, 100], () => 1, camera, 1, { width: height, height });
      const scale = (group.children[0] as THREE.Sprite).scale.y;
      group.dispose();
      return scale * (height / 2) / Math.tan(THREE.MathUtils.degToRad(fov) / 2);
    };
    expect(pixelHeight(45, 900)).toBeCloseTo(15);
    expect(pixelHeight(70, 500)).toBeCloseTo(15);
  });

  it('collapses a projected-short interval instead of piling caps on its midpoint', () => {
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
    camera.position.z = 100;
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld();
    const viewport = { width: 1000, height: 1000 };
    const layoutAtSpan = (span: number) => {
      const group = new EventMarkers(body, { intervalSamples: 5 });
      group.setMarkers([marker({ temporality: 'interval', startEt: 10, endEt: 20 })]);
      group.update(1, [0, 0, 0], (_name, et) => [(et - 15) / 10 * span, 0, 0], [10, 20], () => 1, camera, 1, viewport);
      const sprites = group.children.filter((child): child is THREE.Sprite => child instanceof THREE.Sprite);
      const result = {
        layout: group.layoutFor('e1', 'q1'),
        visible: sprites.map((sprite) => sprite.visible),
        startAnchor: group.anchorFor('e1', 'q1', 'start')?.x,
      };
      group.dispose();
      return result;
    };
    // At z=100 with a 60° FOV, 1 world unit ≈ 8.66 px on a 1000 px viewport.
    expect(layoutAtSpan(1)).toEqual({ layout: 'point', visible: [true, false, false], startAnchor: 0 });
    expect(layoutAtSpan(3).layout).toBe('caps');
    expect(layoutAtSpan(3).visible).toEqual([false, true, true]);
    expect(layoutAtSpan(20)).toEqual({ layout: 'full', visible: [true, true, true], startAnchor: -10 });
  });

  it('draws one glyph for coincident ordinary results but always keeps the selected one', () => {
    const group = new EventMarkers(body);
    group.setMarkers([
      marker({ id: 'a', startEt: 95, endEt: 95 }),
      marker({ id: 'b', startEt: 96, endEt: 96 }),
      marker({ id: 'c', startEt: 97, endEt: 97, selected: true }),
      marker({ id: 'far', startEt: 98, endEt: 98 }),
    ]);
    // a, b, c project to (nearly) the same pixel; far is well apart.
    group.update(1, [0, 0, 0], (_name, et) => [et === 98 ? 1 : (et - 95) * 1e-4, 0, 0], [90, 100]);
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
    camera.position.z = 10;
    camera.updateMatrixWorld();
    const viewport = { width: 1000, height: 1000 };
    const occupied = new Map<string, Array<[number, number]>>();
    group.thinCoincidentGlyphs(camera, viewport, occupied, true);
    group.thinCoincidentGlyphs(camera, viewport, occupied, false);
    const visible = Object.fromEntries(group.children.map((child) => [child.name.split('_').pop(), child.visible]));
    expect(visible).toEqual({ a: false, b: false, c: true, far: true });
    group.dispose();
  });

  it('grows the selected-span stroke with the playhead in one fixed GPU buffer', () => {
    const group = new EventMarkers(body, { intervalSamples: 5 });
    group.setMarkers([marker({ temporality: 'interval', startEt: 10, endEt: 20, selected: true })]);
    const geometry = group.spanEmphasis.geometry;
    const buffer = (geometry.attributes.instanceStart as THREE.InterleavedBufferAttribute).data;
    const resolve = (_name: string, et: number): [number, number, number] => [et, 0, 0];
    // Selected at the start: only the first sample pair is on the trail.
    group.update(1, [0, 0, 0], resolve, [0, 12.5]);
    expect(geometry.instanceCount).toBe(1);
    // Playback advances; the stroke must follow instead of freezing at the
    // draw count three.js cached on first render.
    group.update(1, [0, 0, 0], resolve, [0, 20]);
    expect(geometry.instanceCount).toBe(4);
    expect((geometry.attributes.instanceStart as THREE.InterleavedBufferAttribute).data).toBe(buffer);
    expect(Array.from(buffer.array.slice(18, 24))).toEqual([17.5, 0, 0, 20, 0, 0]);
    group.update(1, [0, 0, 0], resolve, [30, 40]);
    expect(group.spanEmphasis.visible).toBe(false);
    group.dispose();
  });

  it('retraces the owning trail to its live head instead of the last interval sample', () => {
    const trail = { positions: new Float32Array(0), times: new Float64Array(0), count: 0 };
    const setTrail = (times: number[]) => {
      trail.times = Float64Array.from(times);
      trail.positions = Float32Array.from(times.flatMap((t) => [t, t * t, 0]));
      trail.count = times.length;
    };
    const group = new EventMarkers(body, { intervalSamples: 5, path: () => [trail] });
    group.setMarkers([marker({ temporality: 'interval', startEt: 10, endEt: 20, selected: true })]);
    const resolve = (_name: string, et: number): [number, number, number] => [et, et * et, 0];
    const geometry = group.spanEmphasis.geometry;
    const points = () => {
      const g = group.spanEmphasis.geometry;
      const a = (g.attributes.instanceStart as THREE.InterleavedBufferAttribute).data.array;
      return Array.from({ length: g.instanceCount + 1 }, (_, i) =>
        i < g.instanceCount ? a[i * 6] : a[(i - 1) * 6 + 3]);
    };
    // Playhead at 14.3: interval samples are 2.5 s apart, so the old stroke
    // stopped at 12.5. The trail's newest vertex is the live head sample.
    setTrail([0, 4, 8, 11, 13, 14.3]);
    group.update(1, [0, 0, 0], resolve, [0, 14.3]);
    expect(points()[0]).toBeCloseTo(10); // cut exactly at the event start
    expect(points().slice(1)).toEqual([11, 13, Math.fround(14.3)]);
    // After the event: cut exactly at its end, not at the next trail vertex.
    setTrail([8, 11, 13, 19, 23, 30]);
    group.update(1, [0, 0, 0], resolve, [0, 30]);
    expect(points()[0]).toBeCloseTo(10);
    expect(points().at(-1)).toBeCloseTo(20);
    // A dense trail outgrows the initial buffer; the swapped geometry draws it all.
    setTrail(Array.from({ length: 2001 }, (_, i) => 10 + i * 0.005));
    group.update(1, [0, 0, 0], resolve, [0, 20]);
    expect(group.spanEmphasis.geometry).not.toBe(geometry);
    expect(group.spanEmphasis.geometry.instanceCount).toBe(2000);
    group.dispose();
  });

  it('uses derivative AA and scales the stroke in CSS pixels at DPR 2', () => {
    const group = new EventMarkers(body);
    group.setMarkers([marker()]);
    group.update(1, [0, 0, 0], () => [0, 0, 0], [90, 100]);
    const material = (group.children[0] as THREE.Sprite).material as THREE.SpriteMaterial;
    const shader = { uniforms: {}, vertexShader: 'void main() {', fragmentShader: 'void main() {\n#include <map_fragment>' };
    material.onBeforeCompile(shader as never, {} as never);
    expect(shader.fragmentShader).toContain('fwidth(glyphDistance)');
    expect(shader.fragmentShader).toContain('glyphNearest');
    expect(shader.fragmentShader).toContain('dFdx(glyphDistance)');
    expect(shader.fragmentShader).toContain('glyphKnockoutAlpha');
    expect(shader.fragmentShader).toContain('eventGlyphDpr');
    expect(shader.vertexShader).toContain('vEventUv = uv');
    group.update(1, [0, 0, 0], () => [0, 0, 0], [90, 100], () => 1, undefined, 2);
    expect(material.userData.eventGlyphUniforms.eventGlyphDpr.value).toBe(2);
    group.dispose();
  });

  it('hit-tests glyphs before the span that runs through them', () => {
    const group = new EventMarkers(body, { intervalSamples: 5 });
    group.setMarkers([marker({ temporality: 'interval', startEt: 10, endEt: 20 })]);
    group.update(1, [0, 0, 0], (_name, et) => [et - 15, 0, 0], [10, 20]);
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
    camera.position.z = 10;
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld();
    // On the span (distance 0) but ~9 px from the start cap: the cap wins.
    const point = new THREE.Vector3(-4.5, 0, 0).project(camera);
    const hit = group.pick(camera, (point.x + 1) * 100, 100, 200, 200);
    expect(hit?.boundary).toBe('start');
    expect(hit?.span).toBeUndefined();
    expect(pickEventMarkerGroups([group], camera, (point.x + 1) * 100, 100, 200, 200)?.boundary).toBe('start');
    group.dispose();
  });

  it('thickens the hovered span in its event color and eases it in and out', () => {
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const group = new EventMarkers(body, { intervalSamples: 5 });
    group.setMarkers([marker({ temporality: 'interval', startEt: 10, endEt: 20, color: 0x4fd1c5 })]);
    const resolve = (_name: string, et: number): [number, number, number] => [et, 0, 0];
    const frame = (ms: number) => { now += ms; group.update(1, [0, 0, 0], resolve, [0, 20]); };
    const material = group.spanPreview.material as LineMaterial;
    frame(0);
    expect(group.spanPreview.visible).toBe(false);
    group.setPreview({ id: 'e1', queryId: 'q1' });
    frame(16);
    expect(group.spanPreview.visible).toBe(true);
    expect(group.spanPreview.geometry.instanceCount).toBe(4);
    expect(material.color.getHex()).toBe(0x4fd1c5);
    expect(material.opacity).toBeGreaterThan(0);
    expect(material.opacity).toBeLessThan(0.3);
    frame(200);
    expect(material.opacity).toBeCloseTo(0.8);
    // Hover ends: the stroke keeps tracing the span while it fades.
    group.setPreview(null);
    frame(60);
    expect(group.spanPreview.visible).toBe(true);
    expect(material.opacity).toBeCloseTo(0.4);
    frame(70);
    expect(material.opacity).toBe(0);
    frame(16);
    expect(group.spanPreview.visible).toBe(false);
    // Selecting it hands over to the gold stroke; no second stroke on top.
    group.setMarkers([marker({ temporality: 'interval', startEt: 10, endEt: 20, selected: true })]);
    group.setPreview({ id: 'e1', queryId: 'q1' });
    frame(16);
    expect(group.spanEmphasis.visible).toBe(true);
    expect(group.spanPreview.visible).toBe(false);
    group.dispose();
  });

  it('picks the interval trajectory span between its small visible glyphs', () => {
    const group = new EventMarkers(body, { intervalSamples: 5 });
    group.setMarkers([marker({ temporality: 'interval', startEt: 10, endEt: 20 })]);
    group.update(1, [0, 0, 0], (_name, et) => [et - 15, 0, 0], [10, 20]);
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
    camera.position.z = 10;
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld();
    const point = new THREE.Vector3(-2.5, 0, 0).project(camera);
    const hit = group.pick(camera, (point.x + 1) * 100, 100, 200, 200);
    expect(hit?.marker.id).toBe('e1');
    expect(hit?.et).toBeCloseTo(12.5);
    expect(hit?.boundary).toBeUndefined();
    group.dispose();
  });
});

describe('interval pieces and span hits', () => {
  const camera = () => {
    const c = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
    c.position.z = 10;
    c.lookAt(0, 0, 0);
    c.updateMatrixWorld();
    return c;
  };
  const screenX = (c: THREE.Camera, x: number) => (new THREE.Vector3(x, 0, 0).project(c).x + 1) * 100;

  it('draws only true bounds as caps and the midpoint glyph on the piece that owns it', () => {
    // Event 0..20 split at 8 across two arcs; its midpoint (10) is on the second.
    const first = new EventMarkers(body, { intervalSamples: 5 });
    const second = new EventMarkers(body, { intervalSamples: 5 });
    const event = { temporality: 'interval' as const, startEt: 0, endEt: 20 };
    first.setMarkers([marker({ ...event, pieceStartEt: 0, pieceEndEt: 8 })]);
    second.setMarkers([marker({ ...event, pieceStartEt: 8, pieceEndEt: 20 })]);
    const resolve = (_name: string, et: number): [number, number, number] => [et - 10, 0, 0];
    first.update(1, [0, 0, 0], resolve, [0, 20]);
    second.update(1, [0, 0, 0], resolve, [0, 20]);
    const shown = (group: EventMarkers) => group.children
      .filter((child): child is THREE.Sprite => child instanceof THREE.Sprite && child.visible)
      .map((sprite) => sprite.name.split('_').pop());
    expect(shown(first)).toEqual(['start']);
    expect(shown(second)).toEqual(['midpoint', 'end']);
    expect(second.anchorFor('e1', 'q1')?.x).toBeCloseTo(0); // the event midpoint, exactly
    expect(first.anchorFor('e1', 'q1')).toBeNull(); // leaves the callout to the owner
    expect(first.anchorFor('e1', 'q1', 'start')?.x).toBeCloseTo(-10);
    first.dispose();
    second.dispose();
  });

  it('keeps a selected split interval anchored before its midpoint arc is drawn', () => {
    // Event 0..20 split at 8, selected; selection seeks to t = 0, so only the
    // first arc's piece is on the trail and the midpoint (10) is not.
    const first = new EventMarkers(body, { intervalSamples: 5 });
    const second = new EventMarkers(body, { intervalSamples: 5 });
    const event = { temporality: 'interval' as const, startEt: 0, endEt: 20, selected: true };
    first.setMarkers([marker({ ...event, pieceStartEt: 0, pieceEndEt: 8 })]);
    second.setMarkers([marker({ ...event, pieceStartEt: 8, pieceEndEt: 20 })]);
    const resolve = (_name: string, et: number): [number, number, number] => [et - 10, 0, 0];
    first.update(1, [0, 0, 0], resolve, [-10, 0]);
    second.update(1, [0, 0, 0], resolve, [-10, 0]);
    // The midpoint owner has nothing drawn; strict anchoring finds nothing.
    expect(second.anchorFor('e1', 'q1')).toBeNull();
    expect(second.anchorFor('e1', 'q1', undefined, true)).toBeNull();
    expect(first.anchorFor('e1', 'q1')).toBeNull();
    // The fallback offers the visible first piece's true start cap.
    expect(first.anchorFor('e1', 'q1', undefined, true)?.x).toBeCloseTo(-10);
    // With the start cap behind the trail window, a point on the visible span.
    first.update(1, [0, 0, 0], resolve, [3, 5]);
    expect(first.anchorFor('e1', 'q1', undefined, true)?.x).toBeCloseTo(-6);
    first.dispose();
    second.dispose();
  });

  it('anchors a split interval on a drawn lead run without crossing a gap', () => {
    const run = (times: number[]) => ({
      times: Float64Array.from(times),
      positions: Float32Array.from(times.flatMap((t) => [t - 10, 0, 0])),
      count: times.length,
    });
    let path = [run([3, 5]), run([7, 8])];
    const group = new EventMarkers(body, { path: () => path });
    group.setMarkers([marker({
      temporality: 'interval', startEt: 0, endEt: 20,
      pieceStartEt: 0, pieceEndEt: 8, selected: true,
    })]);
    const resolve = (_name: string, et: number): [number, number, number] => [et - 10, 0, 0];
    group.update(1, [0, 0, 0], resolve, [3, 8]);
    expect(group.anchorFor('e1', 'q1', undefined, true)?.x).toBeCloseTo(-6);
    path = [run([7, 8])];
    expect(group.anchorFor('e1', 'q1', undefined, true)?.x).toBeCloseTo(-2.5);
    group.dispose();
  });

  it('anchors a span hit where the pointer is, and picks the stretch up to the trail head', () => {
    // Trail vertices every 4 s, head sample at 13.9: the last coarse interval
    // sample (12.5) is behind the head, but the drawn span reaches it.
    const times = [0, 4, 8, 12, 13.9];
    const trail = {
      times: Float64Array.from(times),
      positions: Float32Array.from(times.flatMap((t) => [t - 10, 0, 0])),
      count: times.length,
    };
    const group = new EventMarkers(body, { intervalSamples: 5, path: () => [trail] });
    group.setMarkers([marker({ temporality: 'interval', startEt: 2, endEt: 20 })]);
    group.update(1, [0, 0, 0], (_name, et) => [et - 10, 0, 0], [0, 13.9]);
    const c = camera();
    // Between the last sample and the head (x = 3.4 → et 13.4).
    const hit = group.pick(c, screenX(c, 3.4), 100, 200, 200);
    expect(hit?.span).toBe(true);
    expect(hit?.et).toBeCloseTo(13.4, 1);
    expect(group.anchorAt('e1', 'q1', 13.4)?.x).toBeCloseTo(3.4);
    expect(group.anchorAt('e1', 'q1', 1)).toBeNull(); // before the event
    expect(group.anchorAt('e1', 'q1', 15)).toBeNull(); // not drawn yet
    group.dispose();
  });
});

describe('trajectory-line event placement', () => {
  it('splits an interval straddling two arcs into one piece per arc', () => {
    const clipper = { name: 'Europa Clipper', labelColor: [1, 1, 1], trajectory: { startTime: 0, endTime: 400 } } as Body;
    const arc0 = new TrajectoryLine(clipper, { minTime: 0, maxTime: 100 });
    const arc1 = new TrajectoryLine(clipper, { minTime: 100 });
    const lines = [['Europa Clipper__arc0', arc0], ['Europa Clipper__arc1', arc1]] as const;
    const interval = {
      id: 'r0', queryId: 'q', kind: 'occultation', temporality: 'interval', start: 60, end: 180,
      bodies: {}, label: 'eclipse',
    } as GeometryEvent;
    expect(eventPiecesOnLines(interval, lines).map(({ key, start, end }) => [key, start, end])).toEqual([
      ['Europa Clipper__arc0', 60, 100],
      ['Europa Clipper__arc1', 100, 180],
    ]);
    // Instants still go to the one arc that owns them.
    const instant = { ...interval, temporality: 'instant', et: 150 } as GeometryEvent;
    expect(eventPiecesOnLines(instant, lines).map(({ key }) => key)).toEqual(['Europa Clipper__arc1']);
    arc0.dispose();
    arc1.dispose();
  });

  it('gives an interval starting on an arc boundary no empty piece on the arc before', () => {
    const clipper = { name: 'Europa Clipper', labelColor: [1, 1, 1], trajectory: { startTime: 0, endTime: 400 } } as Body;
    const arc0 = new TrajectoryLine(clipper, { minTime: 0, maxTime: 100 });
    const arc1 = new TrajectoryLine(clipper, { minTime: 100 });
    const interval = {
      id: 'r0', queryId: 'q', kind: 'occultation', temporality: 'interval', start: 100, end: 180,
      bodies: {}, label: 'eclipse',
    } as GeometryEvent;
    expect(eventPiecesOnLines(interval, [['arc0', arc0], ['arc1', arc1]] as const)
      .map(({ key, start, end }) => [key, start, end])).toEqual([['arc1', 100, 180]]);
    arc0.dispose();
    arc1.dispose();
  });

  it('places markers on a body-fixed trail exactly where the trail and body are', () => {
    // A ground station stated in its spinning parent's body-fixed frame: its
    // trail and event markers must both turn with the parent (frame registry,
    // #104), or markers drift off the trajectory they annotate.
    const universe = new Universe();
    const spin = new UniformRotation(86400, 0, 0, 0, Math.PI / 2, 'EME2000');
    universe.addBody(new CoreBody({ name: 'Earth', trajectory: new FixedPointTrajectory([0, 0, 0]), rotation: spin }));
    const station = new CoreBody({
      name: 'Station', parentName: 'Earth',
      trajectory: new FixedPointTrajectory([6378, 0, 0], { frame: BODY_FIXED }),
    });
    universe.addBody(station);
    const line = new TrajectoryLine(station, { trailDuration: 43200, fadeFraction: 0 });
    const resolver = trajectoryLineResolver(universe, line)!;
    const et = 21600;
    // Scene origin on the station, as when it is tracked.
    const origin = universe.absolutePositionOf('Station', et);
    const earth = universe.absolutePositionOf('Earth', et);
    const offset: [number, number, number] = [earth[0] - origin[0], earth[1] - origin[1], earth[2] - origin[2]];
    line.update(et, 1, resolver, undefined, undefined, offset);

    const markers = new EventMarkers(station, { path: () => line.drawnPath() });
    const earlier = et - 10800;
    markers.setMarkers([
      marker({ id: 'now', startEt: et, endEt: et }),
      marker({ id: 'earlier', startEt: earlier, endEt: earlier }),
    ]);
    markers.update(1, offset, (_name, t) => line.positionAt(t, resolver), line.visibleTimeRange(et));
    const sprite = (id: string) => markers.children.find((child) => child.name.endsWith(`_${id}`)) as THREE.Sprite;
    const { positions, count } = line.drawnTrail();
    const head = new THREE.Vector3(positions[(count - 1) * 3], positions[(count - 1) * 3 + 1], positions[(count - 1) * 3 + 2]);
    // At the playhead: marker, trail head, and the body (the origin) coincide.
    expect(sprite('now').position.distanceTo(head)).toBeLessThan(1e-6);
    expect(sprite('now').position.length()).toBeLessThan(1e-6);
    // Three hours earlier the station was an eighth of a turn back: the marker is
    // where the body was, which a non-rotating (inertial) offset would miss.
    const then = universe.absolutePositionOf('Station', earlier);
    const expected = new THREE.Vector3(then[0] - origin[0], then[1] - origin[1], then[2] - origin[2]);
    expect(sprite('earlier').position.distanceTo(expected)).toBeLessThan(1e-6);
    expect(expected.length()).toBeGreaterThan(1000);
    markers.dispose();
    line.dispose();
  });

  it('uses the composite arc fixed resolver and its epoch bounds', () => {
    const line = new TrajectoryLine(
      { name: 'Europa Clipper', labelColor: [1, 1, 1], trajectory: { startTime: 100, endTime: 200 } } as Body,
      {
        minTime: 100,
        maxTime: 200,
        fixedResolver: (_name, et) => [et, et * 2, et * 3],
      },
    );
    expect(line.containsTime(99)).toBe(false);
    expect(line.containsTime(150)).toBe(true);
    expect(line.positionAt(150, () => [999, 999, 999])).toEqual([150, 300, 450]);
    line.dispose();
  });

  it('uses the same trailing window and fade for scene annotations', () => {
    const line = new TrajectoryLine(
      { name: 'Cassini', labelColor: [1, 1, 1], trajectory: { startTime: 0, endTime: 200 } } as Body,
      { trailDuration: 100, fadeFraction: 1 },
    );
    expect(line.visibleTimeRange(100)).toEqual([0, 100]);
    expect(line.trailAlphaAt(0, 100)).toBe(0);
    expect(line.trailAlphaAt(50, 100)).toBe(0.5);
    expect(line.trailAlphaAt(100, 100)).toBe(1);
    expect(line.trailAlphaAt(101, 100)).toBe(0);
    line.dispose();
  });

  it('eases hover emphasis instead of switching it in one frame', () => {
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const line = new TrajectoryLine(
      { name: 'Cassini', labelColor: [1, 1, 1], trajectory: { startTime: 0, endTime: 200 } } as Body,
      { trailDuration: 10, numKeySamples: 5 },
    );
    const trail = line.children.find((child): child is THREE.Line => child instanceof THREE.Line)!;
    const opacity = () => ([trail.material].flat()[0] as THREE.LineBasicMaterial).opacity;
    const resolve = (_name: string, et: number): [number, number, number] => [et, 0, 0];
    line.update(10, 1, resolve);
    const rest = opacity();
    line.setEmphasis('highlight');
    now += 60;
    line.update(10, 1, resolve);
    const halfway = opacity();
    now += 100;
    line.update(10, 1, resolve);
    const lit = opacity();
    expect(halfway).toBeGreaterThan(rest);
    expect(halfway).toBeLessThan(lit);
    expect(halfway).toBeCloseTo((rest + lit) / 2);
    line.dispose();
  });

  it('reports drawn vertex epochs ending at the live head sample', () => {
    const line = new TrajectoryLine(
      { name: 'Cassini', labelColor: [1, 1, 1], trajectory: { startTime: 0, endTime: 200 } } as Body,
      { trailDuration: 100, numKeySamples: 5, fadeFraction: 0 },
    );
    const resolve = (_name: string, et: number): [number, number, number] => [et, 0, 0];
    line.update(100, 1, resolve);
    line.update(137.25, 1, resolve); // within the resample throttle: only the tail moves
    const { positions, times, count } = line.drawnTrail();
    expect(times[count - 1]).toBe(137.25);
    expect(positions[(count - 1) * 3]).toBe(137.25);
    for (let i = 1; i < count; i++) expect(times[i]).toBeGreaterThanOrEqual(times[i - 1]);
    for (let i = 0; i < count; i++) expect(positions[i * 3]).toBeCloseTo(times[i], 3);
    line.dispose();
  });

  it('recolors the owning trail and exact live tail immediately when interval emphasis changes', () => {
    const line = new TrajectoryLine(
      { name: 'Cassini', labelColor: [1, 1, 1], trajectory: { startTime: 0, endTime: 200 } } as Body,
      { trailDuration: 10, numKeySamples: 5, fadeFraction: 0 },
    );
    const resolve = (_name: string, et: number): [number, number, number] => [et, 0, 0];
    const trail = line.children.find((child): child is THREE.Line => child instanceof THREE.Line)!;
    const tailColor = () => {
      const color = trail.geometry.getAttribute('color') as THREE.BufferAttribute;
      const last = trail.geometry.drawRange.start + trail.geometry.drawRange.count - 1;
      return [color.getX(last), color.getY(last), color.getZ(last)];
    };
    line.update(10, 1, resolve);
    expect(tailColor()).toEqual([1, 1, 1]);
    line.setColorSegments([{ startEt: 9, endEt: 10, color: 0xffc857 }]);
    line.update(10, 1, resolve);
    expect(tailColor()[0]).toBeCloseTo(1);
    expect(tailColor()[1]).toBeLessThan(1);
    line.clearColorSegments();
    line.update(10, 1, resolve);
    expect(tailColor()).toEqual([1, 1, 1]);
    line.dispose();
  });

  it('prefers the spacecraft path over the UI-primary planet', () => {
    const clipper = { name: 'Europa Clipper', classification: 'spacecraft' } as Body;
    const jupiter = { name: 'Jupiter', classification: 'planet' } as Body;
    expect(selectEventTrajectoryBody([clipper, jupiter], 'Jupiter')).toBe(clipper);
  });
});

describe('events on the future lead (#105)', () => {
  it('requests a current-arc stub and a distant event excerpt without exposing intervening composite arcs', () => {
    const day = 86400;
    const universe = new Universe();
    const spacecraft = new CoreBody({ name: 'Craft', classification: 'spacecraft', trajectory: new FixedPointTrajectory([0, 0, 0]) });
    universe.addBody(spacecraft);
    const lines = [0, 1, 2].map((arc) => new TrajectoryLine(spacecraft, {
      minTime: arc * day, maxTime: (arc + 1) * day,
      fixedResolver: (_name, t) => [t, 0, 0],
    }));
    // Exercise the renderer's public event API without constructing WebGL.
    const renderer = Object.create(UniverseRenderer.prototype) as UniverseRenderer;
    Object.assign(renderer, {
      universe, scene: new THREE.Scene(), _markerScene: new THREE.Scene(),
      trajectoryLines: new Map(lines.map((line, arc) => [`Craft__arc${arc}`, line])),
      eventMarkerGroups: new Map(), trajectoryPlotFrames: new WeakMap(), bodyMeshes: new Map(), _eventPreview: null,
      timeController: { et: day / 2 }, _eventObservedEt: day / 2,
      camera: new THREE.PerspectiveCamera(), renderer: { domElement: { clientWidth: 800, clientHeight: 600 } },
    });
    const event: GeometryEvent = {
      id: 'future', queryId: 'q', kind: 'distance-range', temporality: 'interval',
      start: 2 * day + 7200, end: 2 * day + 10800, bodies: { observer: 'Craft' }, label: '',
    };
    renderer.setEventResults([event], event);
    expect(renderer.getEventVisualization()).toMatchObject({ observedEt: null, selected: { query: 'q', id: 'future' }, visibleGlyphs: 0 });
    const observation = renderer as unknown as { _eventObservedEt: number; _eventObservedView: string; viewObservationSignature(): string };
    observation._eventObservedEt = day / 2;
    observation._eventObservedView = observation.viewObservationSignature();
    expect(renderer.getEventVisualization().observedEt).toBe(day / 2);
    (renderer.timeController as unknown as { et: number }).et = day / 2 + 1;
    expect(renderer.getEventVisualization().observedEt).toBe(day / 2);
    renderer.camera.position.x++;
    expect(renderer.getEventVisualization().observedEt).toBeNull();
    observation._eventObservedView = observation.viewObservationSignature();
    renderer.camera.fov++;
    renderer.camera.updateProjectionMatrix();
    expect(renderer.getEventVisualization().observedEt).toBeNull();
    for (const line of lines) line.update(day / 2, 1);
    expect(lines[0].leadWindows()).toEqual([{ start: day / 2, end: day / 2 + 1800, kind: 'continuous' }]);
    expect(lines[1].leadWindows()).toEqual([]);
    expect(lines[2].leadWindows()).toEqual([{ start: 2 * day + 5400, end: 2 * day + 12600, kind: 'context' }]);
    // Removing the event-owned requests preserves an independent catalog lead.
    lines[0].setLeadRequest('catalog', { duration: 3600 });
    renderer.setEventResults([event]);
    for (const line of lines) line.update(day / 2, 1);
    expect(lines[0].leadWindows()).toEqual([{ start: day / 2, end: day / 2 + 3600, kind: 'continuous' }]);
    expect(lines[1].leadWindows()).toEqual([]);
    expect(lines[2].leadWindows()).toEqual([]);
    renderer.setEventResults([]);
    for (const line of lines) line.dispose();
  });

  it('reveals only active future events and retains ordinary historical markers', () => {
    const group = new EventMarkers(body);
    group.setMarkers([
      marker({ id: 'history', startEt: 5, endEt: 5 }),
      marker({ id: 'selected', startEt: 20, endEt: 20, selected: true }),
      marker({ id: 'other', startEt: 25, endEt: 25 }),
      marker({ id: 'preview', startEt: 30, endEt: 30 }),
    ]);
    const update = () => group.update(1, [0, 0, 0], (_name, t) => [t, 0, 0], [0, 10], () => 0.8,
      undefined, 1, undefined, { range: [0, 40], alphaAt: () => 1 });
    // Sprites exist only for results that have been drawn; look them up by result.
    const sprite = (id: string) => group.children.find((child) => child.name === `future-kind_${id}`) as THREE.Sprite | undefined;
    const shown = () => ['history', 'selected', 'other', 'preview'].map(id => !!sprite(id)?.visible);
    update();
    expect(shown()).toEqual([true, true, false, false]);
    group.setContextActive(true);
    group.setPreview({ id: 'preview', queryId: 'q1' });
    update();
    expect(shown()).toEqual([true, true, false, true]);
    expect(sprite('history')!.material.opacity).toBeCloseTo(0.8 * 0.35);
    expect(sprite('selected')!.material.opacity).toBe(1);
    group.setPreview(null);
    update();
    expect(sprite('preview')!.visible).toBe(false);
    expect(group.anchorFor('other', 'q1')).toBeNull();
    group.dispose();
  });

  it('does not show an active future glyph inside the gap between lead excerpts', () => {
    const group = new EventMarkers(body);
    group.setMarkers([marker({ startEt: 20, endEt: 20, selected: true })]);
    group.update(1, [0, 0, 0], (_name, t) => [t, 0, 0], [0, 10], () => 1,
      undefined, 1, undefined, { range: [0, 40], alphaAt: (t) => t > 30 ? 1 : 0 });
    expect(group.children[0].visible).toBe(false);
    expect(group.anchorFor('e1', 'q1')).toBeNull();
    group.dispose();
  });

  it('clips an ordinary interval\'s span picking and anchors to history even when a future lead is drawn', () => {
    const times = Float64Array.from([0, 5, 10, 15, 20]);
    const group = new EventMarkers(body, { path: () => [{ times, positions: Float32Array.from(Array.from(times).flatMap((t) => [t, 0, 0])), count: 5 }] });
    group.setMarkers([marker({ temporality: 'interval', startEt: 5, endEt: 20 })]);
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
    camera.position.set(0, 0, 100);
    camera.updateMatrixWorld();
    group.update(1, [0, 0, 0], (_name, t) => [t, 0, 0], [0, 10], () => 1,
      camera, 1, { width: 1000, height: 1000 }, { range: [0, 20], alphaAt: () => 1 });
    expect(group.anchorAt('e1', 'q1', 8)?.x).toBeCloseTo(8);
    expect(group.anchorAt('e1', 'q1', 18)).toBeNull();
    const at = new THREE.Vector3(18, 0, 0).project(camera);
    expect(group.pick(camera, (at.x + 1) * 500, (1 - at.y) * 500, 1000, 1000)).toBeNull();
    group.dispose();
  });

  it('traces a span across trail and lead runs without bridging a gap between them', () => {
    // Trail to the playhead at 14, the lead from there to 18, then a lead
    // excerpt around a later stretch: a gap from 18 to 30.
    const run = (times: number[]) => ({
      times: Float64Array.from(times),
      positions: Float32Array.from(times.flatMap((t) => [t, 0, 0])),
      count: times.length,
    });
    const path = [run([0, 6, 12, 14]), run([14, 16, 18]), run([30, 34, 38])];
    const group = new EventMarkers(body, { intervalSamples: 5, path: () => path });
    group.setMarkers([marker({ temporality: 'interval', startEt: 12, endEt: 36, selected: true })]);
    const resolve = (_name: string, et: number): [number, number, number] => [et, 0, 0];
    group.update(1, [0, 0, 0], resolve, [0, 38]);
    const g = group.spanEmphasis.geometry;
    const a = (g.attributes.instanceStart as THREE.InterleavedBufferAttribute).data.array;
    const segments = Array.from({ length: g.instanceCount }, (_, i) => [a[i * 6], a[i * 6 + 3]]);
    expect(segments.length).toBeGreaterThan(0);
    // Every drawn segment lies inside one run: nothing spans the 18 → 30 gap.
    for (const [x0, x1] of segments) expect(x0 >= 30 || x1 <= 18).toBe(true);
    // Both ends of the event are cut exactly, the far one on the excerpt.
    expect(Math.min(...segments.flat())).toBeCloseTo(12);
    expect(Math.max(...segments.flat())).toBeCloseTo(36);
    // Picking and anchoring follow the lead too.
    expect(group.anchorAt('e1', 'q1', 32)?.x).toBeCloseTo(32);
    expect(group.anchorAt('e1', 'q1', 24)).toBeNull();
    group.dispose();
  });

  it('asks a line for the lead of the previewed or selected event only', () => {
    const events = [
      { id: 'a', queryId: 'q', kind: 'closest-approach', temporality: 'instant', et: 50, bodies: {}, label: '' },
      { id: 'b', queryId: 'q', kind: 'distance-range', temporality: 'interval', start: 60, end: 90, bodies: {}, label: '' },
    ] as unknown as GeometryEvent[];
    expect(eventLeadRequest(events, null)).toBeNull();
    expect(eventLeadRequest(events, { id: 'a', queryId: 'other' })).toBeNull();
    expect(eventLeadRequest(events, { id: 'a', queryId: 'q' })).toEqual({ target: { start: 50, end: 50 }, policy: EVENT_LEAD_POLICY });
    expect(eventLeadRequest(events, { id: 'b', queryId: 'q' })).toEqual({ target: { start: 60, end: 90 }, policy: EVENT_LEAD_POLICY });
    expect(eventLeadRequest(events, { id: 'b', queryId: 'q' }, [70, 80])).toEqual({ target: { start: 70, end: 80 }, policy: EVENT_LEAD_POLICY });
    expect(eventLeadRequest(events, { id: 'b', queryId: 'q' }, [100, 120])).toBeNull();
  });
});

describe('span strokes that run past the camera', () => {
  // Camera at the origin looking down -z: depth in front of it is -z.
  const plane = { origin: new THREE.Vector3(0, 0, 0), forward: new THREE.Vector3(0, 0, -1), minDepth: 0.5 };

  it('clips a segment to the space in front of the camera, in double precision', () => {
    const a = new THREE.Vector3(1, 0, -10);
    const b = new THREE.Vector3(1, 0, 10);
    expect(clipSegmentInFront(a, b, plane)).toBe(true);
    expect(a.z).toBe(-10);
    expect(b.z).toBeCloseTo(-0.5, 12);
    // Wholly behind (or nearer than minDepth): nothing to draw.
    expect(clipSegmentInFront(new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, 0, -0.2), plane)).toBe(false);
    // Wholly in front: untouched.
    const c = new THREE.Vector3(0, 0, -2), d = new THREE.Vector3(0, 0, -3);
    expect(clipSegmentInFront(c, d, plane)).toBe(true);
    expect([c.z, d.z]).toEqual([-2, -3]);
  });

  it('never hands the GPU a stroke vertex behind the camera', () => {
    // A selected interval whose drawn path runs from in front of the camera,
    // past it, and on behind it — the trail of a spacecraft tracked from
    // just behind.
    const times = Array.from({ length: 21 }, (_, i) => i);
    const run = {
      times: Float64Array.from(times),
      positions: Float32Array.from(times.flatMap((t) => [0.3, 0, -10 + t])),
      count: times.length,
    };
    const group = new EventMarkers(body, { intervalSamples: 5, path: () => [run] });
    group.setMarkers([marker({ temporality: 'interval', startEt: 0, endEt: 20, selected: true })]);
    const resolve = (_name: string, et: number): [number, number, number] => [0.3, 0, -10 + et];
    group.update(1, [0, 0, 0], resolve, [0, 20]);
    const camera = new THREE.PerspectiveCamera();
    camera.position.set(0, 0, 0);
    camera.lookAt(0, 0, -1);
    group.clipStrokesToCamera(camera, 0.5);
    const g = group.spanEmphasis.geometry;
    const arr = (g.attributes.instanceStart as THREE.InterleavedBufferAttribute).data.array;
    expect(g.instanceCount).toBeGreaterThan(0);
    for (let i = 0; i < g.instanceCount; i++) {
      expect(arr[i * 6 + 2]).toBeLessThanOrEqual(-0.5 + 1e-6);
      expect(arr[i * 6 + 5]).toBeLessThanOrEqual(-0.5 + 1e-6);
    }
    group.dispose();
  });
});

describe('camera-relative span strokes', () => {
  it('writes vertices relative to a camera far from the origin, keeping near-camera geometry exact', () => {
    // The scene origin is the tracked body; the camera sits 0.6 scene units
    // (600,000 km) away, and the selected path runs right past it.
    const C = new THREE.Vector3(0.6, 0, 0);
    const times = Array.from({ length: 11 }, (_, i) => i);
    // A path passing 1e-6 (1 km) beside the camera, from in front to behind.
    const xyz = (t: number): [number, number, number] => [0.6 + 1e-6, 0, -5e-5 + t * 1e-5];
    const run = { times: Float64Array.from(times), positions: Float32Array.from(times.flatMap(xyz)), count: times.length };
    const group = new EventMarkers(body, { intervalSamples: 5, path: () => [run] });
    group.setMarkers([marker({ temporality: 'interval', startEt: 0, endEt: 10, selected: true })]);
    group.update(1, [0, 0, 0], (_name, et) => xyz(et), [0, 10]);
    const camera = new THREE.PerspectiveCamera();
    camera.position.copy(C);
    camera.lookAt(C.x, C.y, C.z - 1);
    const minDepth = 1e-9; // 1 m
    group.clipStrokesToCamera(camera, minDepth);
    const stroke = group.spanEmphasis;
    expect(stroke.position.toArray()).toEqual(C.toArray());
    const g = stroke.geometry;
    const arr = (g.attributes.instanceStart as THREE.InterleavedBufferAttribute).data.array;
    expect(g.instanceCount).toBeGreaterThan(0);
    let nearest = Infinity;
    for (let i = 0; i < g.instanceCount; i++) {
      for (const k of [0, 3]) {
        // Camera-relative and small: float32 keeps them to well under a metre.
        expect(Math.abs(arr[i * 6 + k])).toBeLessThan(1e-4);
        const depth = -arr[i * 6 + k + 2];
        expect(depth).toBeGreaterThanOrEqual(minDepth * (1 - 1e-3));
        nearest = Math.min(nearest, depth);
      }
    }
    // The stroke reaches the clip plane right in front of the camera, rather
    // than stopping kilometres short of it.
    expect(nearest).toBeLessThan(2e-9);
    group.dispose();
  });
});

describe('thousands of results (#338 owner review)', () => {
  // 3,585 one-second-apart valleys, like a full Ingenuity window of raw local extrema.
  const many = Array.from({ length: 3585 }, (_, i) => marker({ id: `v${i}`, startEt: i, endEt: i }));
  const resolve = (_name: string, et: number): [number, number, number] => [et, 0, 0];
  it('touches and makes sprites only for results in the drawn range, plus the hovered one', () => {
    const group = new EventMarkers(body);
    group.setMarkers(many);
    expect(group.spriteCount()).toBe(0);
    group.update(1, [0, 0, 0], resolve, [1000, 1009]);
    expect(group.activeCount()).toBe(10);
    expect(group.spriteCount()).toBe(10);
    // Hovering a result outside the drawn range (with no lead shown) draws nothing more.
    group.setPreview({ id: 'v3000', queryId: 'q1' });
    group.update(1, [0, 0, 0], resolve, [1000, 1009]);
    expect(group.activeCount()).toBe(10);
    // With the lead showing ahead, the hovered result is drawn too, and only it.
    group.update(1, [0, 0, 0], resolve, [1000, 1009], () => 1, undefined, 1, undefined, { range: [1000, 3600], alphaAt: () => 1 });
    expect(group.activeCount()).toBe(11);
    group.setPreview(null);
    group.update(1, [0, 0, 0], resolve, [2000, 2004]);
    expect(group.activeCount()).toBe(5);
    expect(group.children.filter(child => child.visible)).toHaveLength(5);
    // Rerun or delete: everything is released.
    group.setMarkers([]);
    expect(group.spriteCount()).toBe(0);
    expect(group.children).toHaveLength(0);
    group.dispose();
  });
  it('keeps sprites bounded across a full sweep, a wide window, rerun, delete and a catalog change', async () => {
    const { IDLE_SPRITE_VISUALS } = await import('./EventMarkers');
    const selected = many.map(m => m.id === 'v42' ? { ...m, selected: true } : m);
    const group = new EventMarkers(body);
    group.setMarkers(selected);
    // Sweep a 20-result window across every result, as playback would.
    let most = 0;
    for (let start = 0; start < 3585; start += 7) {
      group.update(1, [0, 0, 0], resolve, [start, start + 19]);
      most = Math.max(most, group.spriteCount(), group.children.length);
      expect(group.idleCount()).toBeLessThanOrEqual(IDLE_SPRITE_VISUALS);
    }
    // In view (at most 20, plus the selected one) and the idle few, never all 3,585.
    expect(most).toBeLessThanOrEqual(21 + IDLE_SPRITE_VISUALS);
    // Sweeping back re-creates released sprites from the kept result data,
    // and the selection, released while far away, is drawn again with it.
    group.update(1, [0, 0, 0], resolve, [30, 49]);
    expect(group.activeCount()).toBe(20);
    expect(group.visibilityFor('v42', 'q1').glyphs).toBeGreaterThan(0);
    expect(group.anchorFor('v42', 'q1')).not.toBeNull();
    // A wide window draws every result in it, and only those: the bound is what is shown.
    group.update(1, [0, 0, 0], resolve, [0, 3584]);
    expect(group.activeCount()).toBe(3585);
    expect(group.spriteCount()).toBe(group.activeCount());
    // Narrowing again keeps only the idle few beyond what is in view.
    group.update(1, [0, 0, 0], resolve, [100, 119]);
    expect(group.spriteCount()).toBeLessThanOrEqual(21 + IDLE_SPRITE_VISUALS);
    expect(group.children.length).toBe(group.spriteCount());
    // Rerun with new results (a new search or catalog): the old sprites all go.
    group.setMarkers(many.slice(0, 50).map(m => ({ ...m, id: `w${m.id}` })));
    expect(group.spriteCount()).toBe(0);
    expect(group.idleCount()).toBe(0);
    expect(group.children).toHaveLength(0);
    group.update(1, [0, 0, 0], resolve, [0, 49]);
    expect(group.spriteCount()).toBe(50);
    // Delete: nothing left.
    group.setMarkers([]);
    expect(group.spriteCount()).toBe(0);
    expect(group.children).toHaveLength(0);
    group.dispose();
  });
  it('keeps a frame and a hover change cheap with the whole set loaded', () => {
    const group = new EventMarkers(body);
    group.setMarkers(many);
    group.update(1, [0, 0, 0], resolve, [1000, 1060]);
    const frames = 200, started = performance.now();
    for (let f = 0; f < frames; f++) {
      group.setPreview({ id: `v${1000 + (f % 60)}`, queryId: 'q1' });
      group.update(1, [0, 0, 0], resolve, [1000 + f, 1060 + f]);
    }
    const perFrame = (performance.now() - started) / frames;
    // Generous for shared CI runners; scanning all 3,585 results each frame took far longer.
    expect(perFrame).toBeLessThan(5);
    expect(group.activeCount()).toBeLessThanOrEqual(62);
    group.dispose();
  });
});
