import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Body } from '@cosmolabe/core';
import { ADAPTIVE_LENGTH, SensorFrustum, footprintLiftKm, footprintSegments, type SensorFovClipper } from '../SensorFrustum.js';
import { clipFovPerimeter, type FovSurfaceCandidate, type Vec3 } from '../surface/FovClipper.js';
import { ReferenceEllipsoidSurface } from '../surface/ReferenceEllipsoidSurface.js';

// SensorFrustum draws its label into a canvas; Node has no DOM, so stub the 2D context.
const g = globalThis as { document?: unknown };
let hadDocument = false;
beforeAll(() => {
  hadDocument = 'document' in g;
  if (!hadDocument) {
    g.document = {
      createElement: () => ({
        width: 0, height: 0,
        getContext: () => ({ measureText: () => ({ width: 40 }), fillText() {}, font: '', textBaseline: '', shadowColor: '', shadowBlur: 0, fillStyle: '' }),
      }),
    };
  }
});
afterAll(() => { if (!hadDocument) delete g.document; });

const R = 1000;
const target = { name: 'Target', stateAt: () => ({ position: [0, 0, 0] }) } as unknown as Body;

function sensor(geometryData: Record<string, unknown>): SensorFrustum {
  const body = { name: 'Cam', geometryData, stateAt: () => ({ position: [0, 0, 10000] }) } as unknown as Body;
  return new SensorFrustum(body);
}

function clipper(candidates: FovSurfaceCandidate[]): SensorFovClipper {
  return (originKm, directionAt, baseParams, maxRangeKm) => clipFovPerimeter(originKm, directionAt, baseParams, candidates, { maxRangeKm });
}

const ball: FovSurfaceCandidate = {
  id: 'Target', centerKm: [0, 0, 0], bodyToWorld: [1, 0, 0, 0, 1, 0, 0, 0, 1], boundingRadiusKm: R,
  surfaces: [new ReferenceEllipsoidSurface('Target', 'TARGET_FIXED', [R, R, R])],
};

/** World-space triangles of the filled frustum (scale factor 1 → km). */
function triangles(sf: SensorFrustum): Vec3[][] {
  const mesh = (sf as unknown as { frustumMesh: { geometry: { getAttribute(n: string): { array: Float32Array } } } }).frustumMesh;
  const a = mesh.geometry.getAttribute('position').array;
  const out: Vec3[][] = [];
  for (let i = 0; i < a.length; i += 9) {
    out.push([0, 3, 6].map(k => [a[i + k] + sf.position.x, a[i + k + 1] + sf.position.y, a[i + k + 2] + sf.position.z] as Vec3));
  }
  return out;
}

describe('SensorFrustum physical clipping (reference scene)', () => {
  it('draws to the target-center distance when no clipper is supplied', () => {
    const sf = sensor({ horizontalFov: 4, verticalFov: 4 });
    sf.update(0, 1, target);
    expect(sf.clipSummary).toMatchObject({ clipped: false, hitSamples: 0, maxRangeKm: 10000 });
    expect(sf.perimeter.every(s => s.distanceKm === 10000)).toBe(true);
    sf.dispose();
  });

  it('terminates a target-pointed FOV at the surface with no geometry through the body', () => {
    const sf = sensor({ horizontalFov: 8, verticalFov: 6, shape: 'rectangular', range: 30000 });
    sf.update(0, 1, target, undefined, undefined, clipper([ball]));
    expect(sf.clipSummary).toMatchObject({ clipped: true, bodies: ['Target'], sources: ['reference'], coarse: false, fallback: false, maxRangeKm: 30000 });
    expect(sf.clipSummary!.hitSamples).toBe(sf.clipSummary!.samples);
    // Any viewpoint sees only what exists: probe every face densely; nothing
    // may sit deeper inside the body than the bounded chord sag.
    let deepest = 0;
    for (const [o, p, q] of triangles(sf)) {
      for (let u = 0; u <= 1; u += 0.125) for (let v = 0; u + v <= 1; v += 0.125) {
        const x: Vec3 = [o[0] + u * (p[0] - o[0]) + v * (q[0] - o[0]), o[1] + u * (p[1] - o[1]) + v * (q[1] - o[1]), o[2] + u * (p[2] - o[2]) + v * (q[2] - o[2])];
        deepest = Math.max(deepest, R - Math.hypot(...x));
      }
    }
    expect(deepest).toBeLessThan(0.005 * R);
    // The label rides the clipped far boundary, not the old target-center plane.
    expect(Math.hypot(sf.labelSprite.position.x, sf.labelSprite.position.y, sf.labelSprite.position.z + 10000)).toBeCloseTo(R, 0);
    sf.dispose();
  });

  it('extends every LRO catalog sensor to the lunar surface above the former 60 km cap', () => {
    const catalog = JSON.parse(readFileSync(new URL('../../../../apps/viewer/test-catalogs/lro-moon.json', import.meta.url), 'utf8'));
    const instruments = catalog.items.find((item: { name: string }) => item.name === 'Moon').items[0].items;
    expect(instruments).toHaveLength(7);
    const radius = 1737.4, altitude = 76.7;
    const moon = { name: 'Moon', stateAt: () => ({ position: [0, 0, 0] }) } as unknown as Body;
    const surface: FovSurfaceCandidate = {
      id: 'Moon', centerKm: [0, 0, 0], bodyToWorld: ball.bodyToWorld, boundingRadiusKm: radius,
      surfaces: [new ReferenceEllipsoidSurface('Moon', 'IAU_MOON', [radius, radius, radius])],
    };
    for (const instrument of instruments) {
      const sf = new SensorFrustum({
        name: instrument.name, geometryData: instrument.geometry,
        stateAt: () => ({ position: [0, 0, radius + altitude] }),
      } as unknown as Body);
      sf.update(0, 1, moon, undefined, undefined, clipper([surface]));
      expect(sf.clipSummary!.maxRangeKm, instrument.name).toBeGreaterThan(altitude);
      expect(sf.perimeter.every(s => s.hit?.candidateId === 'Moon'), instrument.name).toBe(true);
      expect(sf.perimeter.every(s => s.distanceKm >= altitude - 0.002), instrument.name).toBe(true);
      sf.dispose();
    }
  });

  it('keeps a grazing FOV partially clipped and the rest at max range', () => {
    // Boresight from the catalog orientation is applied after target pointing;
    // tilt by the limb angle about the mesh horizontal axis.
    const limb = Math.asin(R / 10000);
    const sf = sensor({ horizontalFov: 6, verticalFov: 6, range: 15000, orientation: [Math.sin(limb / 2), 0, 0, Math.cos(limb / 2)] });
    sf.update(0, 1, target, undefined, undefined, clipper([ball]));
    const summary = sf.clipSummary!;
    expect(summary.hitSamples).toBeGreaterThan(0);
    expect(summary.hitSamples).toBeLessThan(summary.samples);
    expect(summary.samples).toBeGreaterThan(32); // limb refined
    expect(sf.perimeter.filter(s => !s.hit).every(s => s.distanceKm === 15000)).toBe(true);
    sf.dispose();
  });

  it('follows SPICE polygon bounds when pointing comes from SPICE', () => {
    const sf = sensor({ horizontalFov: 10, verticalFov: 10, range: 20000 });
    sf.spiceFovBoundary = { kind: 'polygon', vertices: [[-0.05, -0.02, 1], [0.05, -0.02, 1], [0, 0.06, 1]] };
    // Instrument +Z → world -Z (pointing at the target), rows of instrument→world.
    sf.update(0, 1, target, undefined, [1, 0, 0, 0, -1, 0, 0, 0, -1], clipper([ball]));
    expect(sf.perimeter.filter(s => s.base)).toHaveLength(3 * 11); // round(32 / 3) per edge
    expect(sf.clipSummary!.hitSamples).toBe(sf.clipSummary!.samples);
    sf.dispose();
  });
});

describe('sensor label', () => {
  it('is hidden when the catalog hides the sensor\'s label, and shown otherwise', () => {
    const labelled = (labelVisible?: boolean) => new SensorFrustum({
      name: 'Cam', geometryData: {}, labelVisible, stateAt: () => ({ position: [0, 0, 10000] }),
    } as unknown as Body);
    expect(labelled(false).labelSprite.visible).toBe(false);
    expect(labelled(true).labelSprite.visible).toBe(true);
    expect(labelled(undefined).labelSprite.visible).toBe(true);
  });
});

describe('footprintSegments', () => {
  /** A perimeter sample `rangeKm` along +Z from the sensor; on the ground, or a miss drawn to `rangeKm`. */
  const sample = (t: number, rangeKm: number, onGround = true) => ({
    t, direction: [0, 0, 1] as [number, number, number], base: true,
    distanceKm: onGround ? Math.max(0, rangeKm - 0.001) : rangeKm,
    hit: onGround ? { candidateId: 'Earth', surfaceDistanceKm: rangeKm, source: 'reference' as const, detail: 'sufficient' as const, fallback: false } : null,
  });
  const loop = (rangeKm: number) => [0, 0.25, 0.5, 0.75].map((t) => sample(t, rangeKm));

  it('outlines a FOV wholly on the ground as a closed loop, lifted off the surface', () => {
    const seg = footprintSegments(loop(500), 1);
    expect(seg.length / 6).toBe(4);
    expect(seg[2]).toBeCloseTo(499.5);
  });

  it('lifts a low sensor\'s outline by metres, not most of the way back to the sensor', () => {
    // 2 km up: the outline sits 2 m above the ground, not at 1.5 km (a fixed 500 m lift).
    expect(footprintSegments(loop(2), 1)[2]).toBeCloseTo(1.998, 6);
    // 300 m up: still on the ground side of the sensor.
    const z = footprintSegments(loop(0.3), 1)[2];
    expect(z).toBeGreaterThan(0.299);
    expect(z).toBeLessThan(0.3);
  });

  it('keeps an orbital outline within half a kilometre of the ground', () => {
    expect(footprintLiftKm(500)).toBeCloseTo(0.5);
    expect(footprintLiftKm(100_000)).toBe(0.5);
    expect(footprintSegments(loop(100_000), 1)[2]).toBeCloseTo(99_999.5);
    expect(footprintLiftKm(0)).toBe(0);
  });

  it('places the outline from the surface hit, and scales with the scene', () => {
    expect(footprintSegments(loop(2), 1e-3)[2]).toBeCloseTo(1.998e-3, 9);
  });

  it('draws only the edges on the ground when the FOV crosses the limb, and nothing when it misses', () => {
    const limb = [sample(0, 100), sample(0.25, 200), sample(0.5, 900, false), sample(0.75, 900, false)];
    const seg = footprintSegments(limb, 1);
    expect(seg.length / 6).toBe(1);
    // Each end lifted by its own range.
    expect(seg[2]).toBeCloseTo(99.9);
    expect(seg[5]).toBeCloseTo(199.8);
    expect(footprintSegments([0, 0.5].map((t) => sample(t, 2000, false)), 1).length).toBe(0);
  });

  it('stays on the ground for a real clip of an orbital and a low-altitude sensor over the limb', () => {
    const RE = 6378;
    const earth: FovSurfaceCandidate = {
      id: 'Earth', centerKm: [0, 0, 0], bodyToWorld: [1, 0, 0, 0, 1, 0, 0, 0, 1], boundingRadiusKm: RE,
      surfaces: [new ReferenceEllipsoidSurface('Earth', 'IAU_EARTH', [RE, RE, RE])],
    };
    for (const altitudeKm of [400, 3]) {
      // A 10° cone centred on the horizon: half of it on the ground, half over the limb.
      const h = Math.asin(RE / (RE + altitudeKm));
      const c: Vec3 = [Math.sin(h), 0, -Math.cos(h)], u: Vec3 = [Math.cos(h), 0, Math.sin(h)];
      const k = Math.tan((10 * Math.PI) / 180);
      const directionAt = (t: number): Vec3 => {
        const a = t * 2 * Math.PI;
        return [c[0] + k * Math.cos(a) * u[0], k * Math.sin(a), c[2] + k * Math.cos(a) * u[2]];
      };
      const origin: Vec3 = [0, 0, RE + altitudeKm];
      const perimeter = clipFovPerimeter(origin, directionAt, [0, 0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875], [earth], { maxRangeKm: 1e5 });
      expect(perimeter.some((s) => s.hit) && perimeter.some((s) => !s.hit)).toBe(true);
      const seg = footprintSegments(perimeter, 1);
      expect(seg.length).toBeGreaterThan(0);
      for (let i = 0; i < seg.length; i += 3) {
        const r = Math.hypot(seg[i] + origin[0], seg[i + 1] + origin[1], seg[i + 2] + origin[2]);
        // Above the ground, by no more than the bounded lift.
        expect(r - RE).toBeGreaterThanOrEqual(-1e-6);
        expect(r - RE).toBeLessThan(0.5);
      }
    }
  });

  it('draws no edge from one body to another', () => {
    const moonAt = (t: number) => ({ ...sample(t, 300), hit: { ...sample(t, 300).hit!, candidateId: 'Moon' } });
    // Two samples on a moon in front, two on the planet behind it: only the edge within each body.
    const mixed = [moonAt(0), moonAt(0.25), sample(0.5, 5000), sample(0.75, 5000)];
    const seg = footprintSegments(mixed, 1);
    expect(seg.length / 6).toBe(2);
    for (let i = 0; i < seg.length; i += 6) expect(seg[i + 2] > 1000).toBe(seg[i + 5] > 1000);
  });

  it('keeps a real clip of a moon in front of a planet to edges within each body', () => {
    const RE = 6378, RM = 600;
    const sphere = (id: string, centerKm: Vec3, r: number): FovSurfaceCandidate => ({
      id, centerKm, bodyToWorld: [1, 0, 0, 0, 1, 0, 0, 0, 1], boundingRadiusKm: r,
      surfaces: [new ReferenceEllipsoidSurface(id, `IAU_${id.toUpperCase()}`, [r, r, r])],
    });
    const origin: Vec3 = [0, 0, 20_000];
    // 5000 km ahead, the 10° cone is 881 km across its radius: the moon's limb crosses the perimeter.
    const moonCenter: Vec3 = [881, 0, 15_000];
    const bodies = [sphere('Earth', [0, 0, 0], RE), sphere('Moon', moonCenter, RM)];
    const k = Math.tan((10 * Math.PI) / 180);
    const directionAt = (t: number): Vec3 => [k * Math.cos(t * 2 * Math.PI), k * Math.sin(t * 2 * Math.PI), -1];
    const ts = Array.from({ length: 16 }, (_, i) => i / 16);
    const perimeter = clipFovPerimeter(origin, directionAt, ts, bodies, { maxRangeKm: 1e5 });
    const ids = new Set(perimeter.map((s) => s.hit?.candidateId));
    expect(ids).toEqual(new Set(['Earth', 'Moon']));
    const seg = footprintSegments(perimeter, 1);
    expect(seg.length).toBeGreaterThan(0);
    const bodyOf = (x: number, y: number, z: number) => {
      const w: Vec3 = [x + origin[0], y + origin[1], z + origin[2]];
      if (Math.abs(Math.hypot(w[0] - moonCenter[0], w[1] - moonCenter[1], w[2] - moonCenter[2]) - RM) < 1) return 'Moon';
      if (Math.abs(Math.hypot(...w) - RE) < 1) return 'Earth';
      return 'neither';
    };
    for (let i = 0; i < seg.length; i += 6) {
      const a = bodyOf(seg[i], seg[i + 1], seg[i + 2]), b = bodyOf(seg[i + 3], seg[i + 4], seg[i + 5]);
      expect(a).not.toBe('neither');
      expect(b, `edge ${i / 6}`).toBe(a);
    }
  });
});

describe('how far a cone is drawn', () => {
  const toTarget = (sf: SensorFrustum, cameraKm?: number, clip = clipper([ball])) => {
    sf.update(0, 1, target, undefined, undefined, clip, cameraKm);
    return { drawn: sf.drawnLengthKm, field: JSON.stringify(sf.perimeter), summary: sf.clipSummary };
  };
  const longest = (sf: SensorFrustum) => Math.max(...triangles(sf).flat().map(p => Math.hypot(p[0], p[1], p[2] - 10000)));
  const geometry = { horizontalFov: 8, verticalFov: 6, shape: 'rectangular', range: 5e7 };

  it('keeps an adaptive cone inside the view, and reaches the surface from farther out', () => {
    const sf = sensor({ ...geometry, displayLength: 'adaptive' });
    const near = toTarget(sf, 0.02);
    expect(near.drawn).toBeCloseTo(0.02 * ADAPTIVE_LENGTH, 12);
    expect(longest(sf)).toBeCloseTo(0.02 * ADAPTIVE_LENGTH, 6);
    const far = toTarget(sf, 1e6);
    expect(far.drawn).toBeGreaterThan(8999);
    // What the instrument sees is the same from anywhere, and so is the outline on the ground.
    expect(near.field).toBe(far.field);
    expect(near.summary).toEqual(far.summary);
    expect(near.summary!.hitSamples).toBeGreaterThan(0);
    sf.dispose();
  });

  it('by default reaches what it sees, and stays short when it sees nothing', () => {
    const sf = sensor(geometry);
    expect(toTarget(sf, 0.02).drawn).toBeGreaterThan(8999);
    const nothing = toTarget(sf, 0.02, clipper([]));
    expect(nothing.drawn).toBeCloseTo(0.02 * ADAPTIVE_LENGTH, 12);
    expect(nothing.summary).toMatchObject({ hitSamples: 0, maxRangeKm: 5e7 });
    // Without a viewer the range is the only bound, as before.
    expect(toTarget(sf, undefined, clipper([])).drawn).toBe(5e7);
    sf.dispose();
  });

  it('ends the sides that pass a limb beside the ones that land', () => {
    const sf = sensor({ ...geometry, horizontalFov: 30, verticalFov: 2 });
    const { drawn, summary } = toTarget(sf, 0.02);
    expect(summary!.hitSamples).toBeGreaterThan(0);
    expect(summary!.hitSamples).toBeLessThan(summary!.samples);
    expect(drawn).toBeLessThan(10100);
    sf.dispose();
  });

  it('takes a fixed length, and ignores one that is not a length', () => {
    const fixed = sensor({ ...geometry, displayLength: '50 m' }), bad = sensor({ ...geometry, displayLength: -1 });
    expect(toTarget(fixed, 1e6).drawn).toBeCloseTo(0.05, 12);
    expect(bad.displayLength).toBeUndefined();
    fixed.dispose(); bad.dispose();
  });
});
