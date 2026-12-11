/**
 * ObservationsVisualizer, headless: real Cassini ISS NAC pointing (CK + IK)
 * during the SOI Titan mosaic ISS_000TI_2X2WIND101_PRIME, through the runtime
 * engine (@cosmolabe/frames' heritage adapter) — which also proves that
 * engine satisfies core's FootprintGeometryProvider.
 *
 * Pins the Phase-2 behaviours of issue #28 that are about rendering rather
 * than numbers: `obsRate: 0` is a continuous swath and a nonzero rate is
 * discrete footprints; `fillInObservations` is filled vs outlined, not
 * accumulation; footprints accumulate with the clock; and a given (ODE-style)
 * footprint renders through the same item.
 */
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as THREE from 'three';
import { createHeritageSpice } from '@cosmolabe/frames';
import { createSpiceBindings } from 'cspice-wasm';
import { Universe, MAX_GROUP_SAMPLES, observationFromSensorActive, type CatalogJson, type SpiceInstance } from '@cosmolabe/core';
import { ObservationsVisualizer, MAX_FILL_VERTICES, MAX_LINE_VERTICES } from '../plugins/ObservationsVisualizer.js';
import type { RendererContext } from '../plugins/RendererContext.js';

const KERNELS = join(__dirname, '../../../../kernels/test-data');
const FILES = [
  'naif0012.tls',
  'pck00010.tpc',
  'cassini/040909R_SCPSE_04183_04185_subset.bsp',
  'cassini/cas_v43.tf',
  'cassini/cas00172.tsc',
  'cassini/cas_iss_v10.ti',
  'cassini/04183_04185ra.bc',
];

// First and last frame of the mosaic (archive IMAGE_MID_TIMEs, UTC).
const START = '2004-184T01:58:32.775';
const END = '2004-184T02:16:07.764';

function catalog(observation: Record<string, unknown>, item: Record<string, unknown> = {}, aperture?: string): CatalogJson {
  return {
    items: [
      { name: 'Saturn', center: 'SSB', trajectory: { type: 'Spice', target: 'SATURN', center: 'SSB' } },
      {
        name: 'Titan',
        center: 'Saturn',
        trajectoryFrame: 'J2000',
        trajectory: { type: 'Spice', target: 'TITAN', center: 'SATURN' },
        rotationModel: { type: 'Spice', bodyFrame: 'IAU_TITAN' },
        geometry: { type: 'Globe', radius: 2575 },
      },
      {
        name: 'Cassini',
        center: 'Saturn',
        trajectoryFrame: 'J2000',
        trajectory: { type: 'Spice', target: 'CASSINI', center: 'SATURN' },
        items: [
          {
            name: 'ISS NAC',
            class: 'instrument',
            center: 'Cassini',
            trajectoryFrame: 'J2000',
            trajectory: aperture ? { type: 'Spice', target: aperture, center: 'CASSINI' }
              : { type: 'FixedPoint', position: [0, 0, 0] },
            geometry: { type: 'Sensor', spiceId: -82360, target: 'Titan' },
          },
        ],
      },
      // As Cosmographia writes it: no trajectory, body-fixed on the target.
      {
        name: 'Titan mosaic',
        class: 'observation',
        center: 'Titan',
        trajectoryFrame: { type: 'BodyFixed', body: 'Titan' },
        bodyFrame: { type: 'BodyFixed', body: 'Titan' },
        ...item,
        geometry: { type: 'Observations', ...observation },
      },
    ],
  } as unknown as CatalogJson;
}

describe('ObservationsVisualizer (Cassini ISS NAC, Titan, SOI)', () => {
  let spice: SpiceInstance;
  let startEt: number;
  let endEt: number;

  beforeAll(async () => {
    spice = (await createHeritageSpice()) as unknown as SpiceInstance;
    for (const f of FILES) {
      const buf = readFileSync(join(KERNELS, f));
      const data = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
      await spice.furnish({ type: 'buffer', data, filename: f.split('/').pop()! });
    }
    startEt = spice.str2et(START);
    endEt = spice.str2et(END);
  });

  function scene(
    observation: Record<string, unknown>,
    engine: SpiceInstance = spice,
    options: ConstructorParameters<typeof ObservationsVisualizer>[0] = {},
    item: Record<string, unknown> = {},
    aperture?: string,
  ) {
    const universe = new Universe(engine);
    universe.loadCatalog(catalog(observation, item, aperture));
    const ctx = {
      universe,
      scaleFactor: 1e-6,
      getBodyMesh: (name: string) => (universe.getBody(name) ? { position: new THREE.Vector3() } : undefined),
    } as unknown as RendererContext;
    const body = universe.getBody('Titan mosaic')!;
    const vis = new ObservationsVisualizer(options);
    const obj = vis.createVisual(body, ctx);
    const meshes = obj.children as [THREE.Mesh, THREE.LineSegments];
    let frameTime = 0;
    const at = (et: number, frames = 40) => {
      // Advance between frames and let the footprint count limit govern each frame.
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => frameTime);
      try {
        for (let i = 0; i < frames; i++) {
          frameTime += 16;
          vis.updateVisual(obj, body, et, [0, 0, 0], ctx);
        }
      } finally {
        clock.mockRestore();
      }
      return { visible: obj.visible, fill: meshes[0], outline: meshes[1] };
    };
    return { at, body, vis, obj, radii: universe.getBody('Titan')!.radii! };
  }

  const vertexCount = (m: THREE.Object3D) =>
    ((m as THREE.Mesh).geometry.getAttribute('position')?.count ?? 0);

  const groups = (obsRate: number) => [{ startTime: START, endTime: END, obsRate }];
  // 50 minutes later the same day during which every NAC footprint is wholly
  // on Titan (scanned at 20 s), so a swath's triangle counts are exact.
  const C0 = 142029600;
  const C1 = 142032600;
  const steady = [{ startTime: C0, endTime: C1, obsRate: 0 }];

  it('uses the explicit aperture state and never substitutes the spacecraft when the aperture is unavailable', async () => {
    const aperture = -98760;
    const writer = await createSpiceBindings();
    writer.writeSpkType13('test-aperture.bsp', aperture, -82, 'J2000', 'Offset camera regression', 3,
      new Float64Array([C0 - 60, C1 + 60]), new Float64Array([30, -50, 70, 0, 0, 0, 30, -50, 70, 0, 0, 0]));
    const bytes = Uint8Array.from(writer.readKernelBytes('test-aperture.bsp')).buffer;
    await spice.furnish({ type: 'buffer', data: bytes, filename: 'test-aperture.bsp' });

    const spec = { sensor: 'ISS NAC', groups: [{ startTime: C0, endTime: C0 }], sideDivisions: 4 };
    const carrier = scene(spec);
    const offset = scene(spec, spice, {}, {}, String(aperture));
    const missing = scene(spec, spice, {}, {}, '-98761');
    expect(vertexCount(carrier.at(C0).outline)).toBeGreaterThan(0);
    expect(vertexCount(offset.at(C0).outline)).toBeGreaterThan(0);
    expect(vertexCount(missing.at(C0).outline)).toBe(0);
    const firstCenter = (s: ReturnType<typeof scene>): number[] => s.obj.userData.observation.exposureShapes[0].shape.c;
    const difference = firstCenter(carrier).map((v, i) => v - firstCenter(offset)[i]!);
    expect(Math.hypot(...difference)).toBeGreaterThan(1e-3);
  });

  it('loads a Cosmographia observation item that names no trajectory, at its target', () => {
    const { body } = scene({ sensor: 'ISS NAC', groups: groups(0) });
    expect(body.stateAt(startEt).position).toEqual([0, 0, 0]);
  });

  it('draws nothing before the window opens', () => {
    expect(scene({ sensor: 'ISS NAC', groups: groups(60) }).at(startEt - 600).visible).toBe(false);
  });

  it('obsRate > 0 gives discrete footprints; obsRate 0 a continuous swath', () => {
    const discrete = scene({ sensor: 'ISS NAC', groups: groups(120), sideDivisions: 4, fillInObservations: true }).at(endEt);
    const swath = scene({ sensor: 'ISS NAC', groups: groups(0), sideDivisions: 4, alongTrackDivisions: 9, fillInObservations: true }).at(endEt);
    // 4 sides × 4 rays: a whole footprint is 16 outline segments = 32 vertices.
    const discretePrints = vertexCount(discrete.outline) / 32;
    expect(discretePrints).toBeGreaterThanOrEqual(3);
    expect(vertexCount(discrete.fill)).toBeGreaterThan(0);
    // The swath's ten samples are all drawn, and filled as one sweep (the
    // exact composition is pinned by the gap test below).
    expect(vertexCount(swath.outline)).toBeGreaterThan(0);
    expect(vertexCount(swath.fill)).toBeGreaterThan(0);
  });

  it('fillInObservations is filled or outlined — never both — and not accumulation', () => {
    const outlined = scene({ sensor: 'ISS NAC', groups: groups(120), sideDivisions: 4 }).at(endEt);
    const filled = scene({ sensor: 'ISS NAC', groups: groups(120), sideDivisions: 4, fillInObservations: true }).at(endEt);
    const fillShown = (m: THREE.Mesh) => m.visible && (m.material as THREE.Material).visible;
    expect(fillShown(outlined.fill)).toBe(false);
    expect(outlined.outline.visible).toBe(true);
    expect(fillShown(filled.fill)).toBe(true);
    expect(filled.outline.visible).toBe(false);
    // Same footprints either way.
    expect(vertexCount(outlined.outline)).toBe(vertexCount(filled.outline));
  });

  it('accumulates with the clock', () => {
    const s = scene({ sensor: 'ISS NAC', groups: groups(120), sideDivisions: 4 });
    const early = vertexCount(s.at(startEt + 130).outline);
    const late = vertexCount(s.at(endEt).outline);
    expect(early).toBeGreaterThan(0);
    expect(late).toBeGreaterThan(early);
    // And back: scrubbing before the window clears it.
    expect(s.at(startEt - 1).visible).toBe(false);
  });

  it('is contextual: gone after its window unless focused or shown-all', () => {
    const s = scene({ sensor: 'ISS NAC', groups: groups(120), sideDivisions: 4 });
    expect(s.at(endEt).visible).toBe(true);
    expect(s.at(endEt + 3600).visible).toBe(false);
    s.vis.setFocus(['Titan mosaic']);
    const focused = s.at(endEt + 3600);
    expect(focused.visible).toBe(true);
    expect(vertexCount(focused.outline)).toBeGreaterThan(0);
    s.vis.setFocus([]);
    expect(s.at(endEt + 3600).visible).toBe(false);
    s.vis.setShowAll(true);
    expect(s.at(endEt + 3600).visible).toBe(true);
  });

  /** A world-space point on Titan's surface along a body-fixed direction. */
  function surfacePoint(obj: THREE.Object3D, dir: readonly number[]): THREE.Vector3 {
    const r = 2575;
    const l = Math.hypot(dir[0]!, dir[1]!, dir[2]!);
    obj.updateMatrixWorld(true);
    return obj.localToWorld(new THREE.Vector3((dir[0]! / l) * r, (dir[1]! / l) * r, (dir[2]! / l) * r));
  }

  type PickState = { exposureShapes: { shape: { c: number[] }; exposure: { groupIndex: number; et: number } }[]; pickShapes: { c: number[] }[]; leadPickShapes: { c: number[] }[]; leading: { fp: { boundary: (number[] | null)[]; boresight: number[] | null } | null } | null };

  it('a click on a drawn footprint is on the observation — by surface containment, not by raycasting its fill', () => {
    const s = scene({ sensor: 'ISS NAC', groups: groups(120), sideDivisions: 4 });
    s.at(endEt);
    const state = s.obj.userData.observation as PickState;
    expect(state.exposureShapes.length).toBeGreaterThan(0);
    const c = state.exposureShapes[0]!.shape.c;
    expect(s.vis.pickOnSurface(s.obj, 'Titan', surfacePoint(s.obj, c))).toBe(true);
    // The far side of Titan, another body, or a hidden observation: no.
    expect(s.vis.pickOnSurface(s.obj, 'Titan', surfacePoint(s.obj, c.map((x) => -x)))).toBe(false);
    expect(s.vis.pickOnSurface(s.obj, 'Saturn', surfacePoint(s.obj, c))).toBe(false);
    s.at(startEt - 1);
    expect(s.vis.pickOnSurface(s.obj, 'Titan', surfacePoint(s.obj, c))).toBe(false);
  });

  it('the live leading edge is pickable between grid samples, where only it is drawn', () => {
    // A coarse grid (1,000 s steps), paused near the next sample: the leading
    // footprint has moved well past the last settled one.
    const step = (C1 - C0) / 3;
    const s = scene({ sensor: 'ISS NAC', groups: steady, alongTrackDivisions: 3, sideDivisions: 4, fillInObservations: true });
    s.at(C0 + 1.9 * step);
    const state = s.obj.userData.observation as PickState;
    const lead = state.leading?.fp;
    expect(lead && state.leadPickShapes.length).toBeTruthy();
    // Points on the leading footprint (pulled 2% toward its centre) that no
    // settled shape covers: the newest ground, drawn only by the leading mesh.
    const centre = lead!.boresight!;
    const onlyLead = lead!.boundary
      .filter((p): p is number[] => p !== null)
      .map((p) => p.map((x, k) => x + 0.02 * (centre[k]! - x)))
      .filter((p) => {
        const saved = state.leadPickShapes;
        state.leadPickShapes = [];
        const settled = s.vis.pickOnSurface(s.obj, 'Titan', surfacePoint(s.obj, p));
        state.leadPickShapes = saved;
        return !settled;
      });
    expect(onlyLead.length).toBeGreaterThan(0);
    for (const p of onlyLead) expect(s.vis.pickOnSurface(s.obj, 'Titan', surfacePoint(s.obj, p))).toBe(true);
  });

  /** The engine with a CK gap: sincpt fails for `inGap` instants, as it does
   *  with no attitude, and every call is counted. */
  function withGap(inGap: (et: number) => boolean) {
    const calls = { total: 0 };
    const gapped = new Proxy(spice, {
      get(target, key) {
        if (key === 'sincpt') {
          return (...args: unknown[]) => {
            calls.total++;
            if (inGap(args[2] as number)) throw new Error('SPICE(NOFRAMECONNECT): no CK at this instant');
            return (target as unknown as { sincpt: (...a: unknown[]) => unknown }).sincpt(...args);
          };
        }
        const v = (target as unknown as Record<string | symbol, unknown>)[key];
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    }) as SpiceInstance;
    return { gapped, calls };
  }

  it('a CK gap before valid coverage does not starve the later footprints', () => {
    // 40 samples; the first 30 — more than one frame's budget — have no CK.
    const step = (C1 - C0) / 39;
    const { gapped, calls } = withGap((et) => et < C0 + 29.5 * step);
    const s = scene({ sensor: 'ISS NAC', groups: steady, alongTrackDivisions: 39, sideDivisions: 4 }, gapped);
    const r = s.at(C1);
    const validOnly = scene({ sensor: 'ISS NAC', alongTrackDivisions: 9, sideDivisions: 4,
      groups: [{ startTime: C0 + 30 * step, endTime: C1, obsRate: 0 }] }).at(C1);
    expect(vertexCount(r.outline)).toBeGreaterThan(0);
    expect(vertexCount(r.outline)).toBe(vertexCount(validOnly.outline));
    // With the clock paused at C1 throughout: progress came from frames, not
    // from the clock moving. And failures are remembered: further frames at
    // the same instant call nothing.
    const before = calls.total;
    s.at(C1);
    expect(calls.total).toBe(before);
  });

  it('a swath is not bridged across a gap inside it', () => {
    const step = (C1 - C0) / 9;
    const opts = { sensor: 'ISS NAC', alongTrackDivisions: 9, sideDivisions: 4, fillInObservations: true };
    const whole = scene({ ...opts, groups: steady }).at(C1);
    expect(vertexCount(whole.outline)).toBeGreaterThan(10 * 32);
    // Samples 4 and 5 fail. What is drawn must be exactly the two runs on
    // either side drawn on their own — samples 0–3 and 6–9 at the same
    // instants — and nothing joining them.
    const { gapped } = withGap((et) => et > C0 + 3.5 * step && et < C0 + 5.5 * step);
    const gappy = scene({ ...opts, groups: steady }, gapped).at(C1);
    // Each drawn at its own end (after it, it is out of context and hidden).
    const before = scene({ ...opts, alongTrackDivisions: 3, groups: [{ startTime: C0, endTime: C0 + 3 * step, obsRate: 0 }] }).at(C0 + 3 * step);
    const after = scene({ ...opts, alongTrackDivisions: 3, groups: [{ startTime: C0 + 6 * step, endTime: C1, obsRate: 0 }] }).at(C1);
    expect(vertexCount(gappy.outline)).toBeLessThan(vertexCount(whole.outline));
    expect(vertexCount(gappy.outline)).toBe(vertexCount(before.outline) + vertexCount(after.outline));
    expect(vertexCount(gappy.fill)).toBe(vertexCount(before.fill) + vertexCount(after.fill));
  });

  it('is hidden in the gap between two disjoint groups', () => {
    const s = scene({
      sensor: 'ISS NAC', sideDivisions: 4,
      groups: [{ startTime: C0, endTime: C0 + 600, obsRate: 120 }, { startTime: C0 + 1800, endTime: C1, obsRate: 120 }],
    });
    expect(s.at(C0 + 300).visible).toBe(true);
    expect(s.at(C0 + 1200).visible).toBe(false); // between the groups
    const second = s.at(C0 + 2000);
    expect(second.visible).toBe(true);
    // Inside the second group, the first group's footprints are still part
    // of what this observation has taken.
    expect(vertexCount(second.outline)).toBeGreaterThan(6 * 32);
  });

  it('an item that declares its own window stays shown through it, gaps included', () => {
    const groups2 = [{ startTime: C0, endTime: C0 + 600, obsRate: 120 }, { startTime: C0 + 1800, endTime: C1, obsRate: 120 }];
    const s = scene({ sensor: 'ISS NAC', sideDivisions: 4, groups: groups2 }, spice, {}, { startTime: C0, endTime: C1 });
    s.at(C0 + 300);
    const gap = s.at(C0 + 1200);
    expect(gap.visible).toBe(true);
    expect(vertexCount(gap.outline)).toBeGreaterThan(0);
  });

  it('a paused clock costs no SPICE calls once warmed up, leading edge included', () => {
    const step = (C1 - C0) / 9;
    const { gapped, calls } = withGap(() => false);
    const s = scene({ sensor: 'ISS NAC', groups: steady, alongTrackDivisions: 9, sideDivisions: 4, fillInObservations: true }, gapped);
    const paused = C0 + 4.5 * step; // between grid samples: the leading edge is live
    const r = s.at(paused);
    expect(vertexCount(s.obj.children[3]!)).toBeGreaterThan(0); // the leading-edge outline mesh
    expect(r.visible).toBe(true);
    const warmed = calls.total;
    s.at(paused, 20);
    expect(calls.total).toBe(warmed);
    // Moving the clock recomputes the leading edge only: one footprint.
    s.at(paused + 1, 1);
    expect(calls.total - warmed).toBe(4 * 4 + 1);
  });

  /** Reuse the intercepts from C0 so large fixtures exercise the geometry budget. */
  function withFastIntercepts() {
    const cache = new Map<string, unknown>();
    return new Proxy(spice, {
      get(target, key) {
        if (key === 'sincpt') {
          return (...args: unknown[]) => {
            const k = JSON.stringify(args[7]);
            if (!cache.has(k)) {
              args[2] = C0;
              cache.set(k, (target as unknown as { sincpt: (...a: unknown[]) => unknown }).sincpt(...args));
            }
            return cache.get(k);
          };
        }
        const v = (target as unknown as Record<string | symbol, unknown>)[key];
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    }) as SpiceInstance;
  }

  it('bounds numerous instant groups and picks only the rendered overlap', () => {
    const groups = Array.from({ length: 64 }, (_, i) => ({ startTime: C0 + i, endTime: C0 + i, obsRate: 0 }));
    const geometry = { sensor: 'ISS NAC', groups, fillInObservations: true, sideDivisions: 4 };
    const engine = withFastIntercepts();
    const single = scene(geometry, engine).at(C0);
    const budget = { maxFillVertices: 3 * vertexCount(single.fill), maxLineVertices: 3 * vertexCount(single.outline) };
    const s = scene(geometry, engine, budget);
    s.vis.setShowAll(true);
    const drawn = s.at(C0 + 70);
    const state = s.obj.userData.observation as PickState;
    expect(vertexCount(drawn.outline)).toBeLessThanOrEqual(budget.maxLineVertices);
    expect(vertexCount(drawn.fill)).toBeLessThanOrEqual(budget.maxFillVertices);
    expect(state.exposureShapes.length).toBeGreaterThan(0);
    expect(state.exposureShapes.length).toBeLessThan(groups.length);
    const { shape, exposure } = state.exposureShapes[state.exposureShapes.length - 1]!;
    const point = surfacePoint(s.obj, shape.c);
    const selection = s.vis.selectionAt(s.obj, 'Titan', point);
    expect(selection?.exposure?.groupIndex).toBe(exposure.groupIndex);
    const settled = drawn.fill.geometry.getAttribute('position');
    s.vis.setSelection(selection);
    s.vis.setFocus(['Titan mosaic']);
    s.at(C0 + 70);
    expect(drawn.fill.geometry.getAttribute('position')).toBe(settled);
    expect(s.obj.children[4]!.visible).toBe(true);
    s.at(C0);
    expect(state.exposureShapes).toHaveLength(1);
    s.at(C0 + 70);
    expect(s.vis.selectionAt(s.obj, 'Titan', point)?.exposure?.groupIndex).toBe(exposure.groupIndex);
    s.vis.setVisible(false);
    expect(s.vis.selectionAt(s.obj, 'Titan', point)).toBeNull();
    const dispose = vi.spyOn(drawn.fill.geometry, 'dispose');
    s.vis.dispose(s.obj);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('draws a 10,000-sample swath at a stride within the default geometry budget', { timeout: 60_000 }, () => {
    const s = scene(
      { sensor: 'ISS NAC', groups: steady, alongTrackDivisions: MAX_GROUP_SAMPLES - 1, fillInObservations: true },
      withFastIntercepts(),
    );
    const state = s.obj.userData.observation as { groups: { cursor: number }[]; stride: number };
    let frames = 0;
    while (state.groups[0]!.cursor < MAX_GROUP_SAMPLES && frames < 20_000) {
      s.at(C1, 1);
      frames++;
    }
    expect(state.groups[0]!.cursor).toBe(MAX_GROUP_SAMPLES);
    const r = s.at(C1, 1);
    expect(state.stride).toBeGreaterThan(1);
    const fillVertices = vertexCount(r.fill);
    const outlineVertices = vertexCount(r.outline);
    expect(fillVertices).toBeGreaterThan(0);
    expect(outlineVertices).toBeGreaterThan(0);
    expect(fillVertices).toBeLessThanOrEqual(MAX_FILL_VERTICES);
    expect(outlineVertices).toBeLessThanOrEqual(MAX_LINE_VERTICES);
    expect(Math.max(fillVertices / MAX_FILL_VERTICES, outlineVertices / MAX_LINE_VERTICES)).toBeGreaterThan(0.25);

    const pick = s.obj.userData.observation as PickState;
    const c = pick.pickShapes[0]!.c;
    expect(s.vis.pickOnSurface(s.obj, 'Titan', surfacePoint(s.obj, c))).toBe(true);
    expect(s.vis.pickOnSurface(s.obj, 'Titan', surfacePoint(s.obj, c.map(x => -x)))).toBe(false);
  });

  it('computed orbital coverage tessellates on the SPICE surface with no radial lift', () => {
    const { outline, fill } = scene({ sensor: 'ISS NAC', groups: groups(120), sideDivisions: 4, fillInObservations: true }).at(endEt);
    const [a, b, c] = spice.bodvcd(606, 'RADII') as [number, number, number];
    expect(vertexCount(fill)).toBeGreaterThan(vertexCount(outline) * 1.5);
    for (const m of [outline, fill]) {
      const pos = m.geometry.getAttribute('position');
      let maxRadialError = 0;
      for (let i = 0; i < pos.count; i++) {
        const normalizedRadius = Math.hypot(pos.getX(i) / a, pos.getY(i) / b, pos.getZ(i) / c);
        maxRadialError = Math.max(maxRadialError, Math.abs(normalizedRadius - 1));
      }
      expect(maxRadialError).toBeLessThan(0.5e-6);
    }
  });

  it('places a small supplied footprint on the catalog reference surface to within a metre', () => {
    const ring = [[10, 5], [10.01, 5], [10.01, 5.01], [10, 5.01]];
    const s = scene({ coverage: { kind: 'footprint', polygonLonLat: [ring] }, groups: groups(0) });
    const { outline, fill } = s.at(startEt);
    const [a, b, c] = s.radii;
    for (const mesh of [outline, fill]) {
      const pos = mesh.geometry.getAttribute('position');
      expect(pos.count).toBeGreaterThan(0);
      for (let i = 0; i < pos.count; i++) {
        const norm = Math.hypot(pos.getX(i) / a, pos.getY(i) / b, pos.getZ(i) / c);
        expect(Math.abs(norm - 1) * Math.max(a, b, c)).toBeLessThan(0.001);
      }
    }
  });

  it('renders a given footprint through the same item, holes left unfilled', () => {
    const ring = [[10, 5], [20, 5], [20, 15], [10, 15], [10, 5]];
    const hole = [[13, 8], [17, 8], [17, 12], [13, 12], [13, 8]];
    const s = scene({ coverage: { kind: 'footprint', polygonLonLat: [ring], holesLonLat: [[hole]] }, groups: groups(0) });
    expect(s.at(startEt - 1).visible).toBe(false);
    const { visible, outline, fill } = s.at(startEt);
    expect(visible).toBe(true);
    // Both rings outlined, with the long edges subdivided along the surface.
    expect(vertexCount(outline)).toBeGreaterThan(8 * 2);
    const lineVertices = outline.geometry.getAttribute('position');
    const fillVertices = fill.geometry.getAttribute('position');
    const pointKey = (v: typeof lineVertices, i: number) =>
      [v.getX(i), v.getY(i), v.getZ(i)].map(x => x.toFixed(4)).join(',');
    const fillPoints = new Set(Array.from({ length: fillVertices.count }, (_, i) => pointKey(fillVertices, i)));
    for (let i = 0; i < lineVertices.count; i++) {
      expect(fillPoints.has(pointKey(lineVertices, i))).toBe(true);
    }
    // No fill triangle lies inside the hole.
    const pos = fill.geometry.getAttribute('position');
    expect(pos.count).toBeGreaterThan(0);
    for (let i = 0; i < pos.count; i += 3) {
      const c = new THREE.Vector3();
      for (let k = 0; k < 3; k++) c.add(new THREE.Vector3(pos.getX(i + k), pos.getY(i + k), pos.getZ(i + k)));
      const lon = (Math.atan2(c.y, c.x) * 180) / Math.PI;
      const lat = (Math.atan2(c.z, Math.hypot(c.x, c.y)) * 180) / Math.PI;
      expect(lon > 13.01 && lon < 16.99 && lat > 8.01 && lat < 11.99, `triangle centred at ${lon}, ${lat}`).toBe(false);
    }
  });

  it('draws and picks a polygon enclosing the pole with vertices at one latitude', () => {
    const ring = [[0, -86], [-90, -86], [180, -86], [90, -86]];
    const s = scene({ coverage: { kind: 'footprint', polygonLonLat: [ring] }, groups: groups(0), fillInObservations: true });
    const { fill, outline } = s.at(startEt);
    expect(vertexCount(fill)).toBeGreaterThan(0);
    expect(vertexCount(outline)).toBeGreaterThan(0);
    expect(fill.layers.isEnabled(2)).toBe(true);
    expect(fill.layers.isEnabled(0)).toBe(false);
    expect(s.vis.pickOnSurface(s.obj, 'Titan', surfacePoint(s.obj, [0, 0, -1]))).toBe(true);
  });

  it('draws a sensor `active` window through the same model', () => {
    const universe = new Universe(spice);
    universe.loadCatalog(catalog({ sensor: 'ISS NAC', groups: groups(0) }));
    const ctx = {
      universe, scaleFactor: 1e-6,
      getBodyMesh: (name: string) => (universe.getBody(name) ? { position: new THREE.Vector3() } : undefined),
    } as unknown as RendererContext;
    const obs = observationFromSensorActive('ISS NAC', { target: 'Titan', active: [{ start: START, end: END }] }, (t) => spice.str2et(String(t)))!;
    const vis = new ObservationsVisualizer();
    const obj = vis.createVisualForObservation({ ...obs, sideDivisions: 4, alongTrackDivisions: 9 }, ctx);
    // Exercise the frame count budget without depending on how fast SPICE runs.
    let frameTime = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => frameTime);
    try {
      for (let i = 0; i < 40; i++) {
        frameTime += 16;
        vis.updateObservation(obj, endEt, ctx);
      }
    } finally {
      clock.mockRestore();
    }
    expect(obj.visible).toBe(true);
    expect(vertexCount(obj.children[1]!)).toBeGreaterThan(0);
  });
});
