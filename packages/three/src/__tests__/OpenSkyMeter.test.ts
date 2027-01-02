import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { getAtmospherePreset } from '../AtmosphereMesh.js';
import { normalizeAtmosphere } from '../AtmosphereModel.js';
import { METER_MAX_STOPS, SkyMeter, limitStops, meteredStops } from '../ExposureMeter.js';
import { airStops, openSkyStops, sunBehind, type OpenSkySource } from '../OpenSkyMeter.js';

const rad = Math.PI / 180, V = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
/** Looks along -z, turned `yaw` degrees to the left. */
function camera(yaw = 0, fov = 60, aspect = 16 / 9) {
  const c = new THREE.PerspectiveCamera(fov, aspect); c.rotation.y = yaw * rad; c.updateMatrixWorld(); return c;
}
const earth = new SkyMeter(normalizeAtmosphere(getAtmospherePreset('Earth')!), 6378);
const globe = (center: THREE.Vector3, radius: number, toSun = V(0, 0, 1), sky: SkyMeter | null = null, left = 1): OpenSkySource => ({ kind: 'globe', center, radius, toSun, sky, shown: 1, left });
/** A lit world of this angular radius, `off` degrees right of the axis at yaw 0. */
const ahead = (degrees: number, off = 0, toSun?: THREE.Vector3) => globe(V(1e6 * Math.sin(off * rad), 0, -1e6 * Math.cos(off * rad)), 1e6 * Math.sin(degrees * rad), toSun);

describe('open space', () => {
  it('is wide open in the dark and shut with anything sunlit in the picture', () => {
    expect(openSkyStops(camera(), [])).toBe(METER_MAX_STOPS);
    expect(openSkyStops(camera(), [ahead(5)])).toBe(0);
    // A thin crescent, lit from nearly behind, and a corner of the frame.
    expect(openSkyStops(camera(), [ahead(5, 0, V(0.98, 0, -0.2).normalize())])).toBeLessThan(0.05);
    expect(openSkyStops(camera(), [ahead(5, 48)])).toBe(0);
    // Behind the camera, hidden or in shadow, or only its night side: nothing sunlit.
    expect(openSkyStops(camera(180), [ahead(5)])).toBe(METER_MAX_STOPS);
    expect(openSkyStops(camera(), [{ ...ahead(5), left: 0 }])).toBe(METER_MAX_STOPS);
    // Lit from straight behind, only peaks at its very edge could still catch the Sun.
    expect(openSkyStops(camera(), [ahead(5, 0, V(0, 0, -1))])).toBeGreaterThan(METER_MAX_STOPS - 0.1);
    // A far world is a star among stars, and the Sun never is.
    expect(openSkyStops(camera(), [ahead(0.01)])).toBe(METER_MAX_STOPS);
    for (const au of [1, 30]) expect(openSkyStops(camera(), [{ kind: 'sun', center: V(0, 0, -au), radius: 0.00465, light: au ** -2, left: 1 }])).toBe(0);
  });

  it('shuts before a sunlit thing enters, evenly, at any lens and size', () => {
    const things: [string, (off: number) => OpenSkySource][] = [
      ['a moon', off => ahead(0.5, off)], ['a world', off => ahead(8, off)], ['a crescent', off => ahead(8, off, V(-1, 0, -0.5).normalize())],
      ['a spacecraft', off => ({ kind: 'object', center: V(Math.sin(off * rad), 0, -Math.cos(off * rad)), radius: 0.1, shown: 1, left: 1 })],
      ['the Sun', off => ({ kind: 'sun', center: V(Math.sin(off * rad), 0, -Math.cos(off * rad)), radius: 0.0046, light: 1, left: 1 })],
      ['rings', off => ({ kind: 'ring', center: V(10 * Math.sin(off * rad), 0, -10 * Math.cos(off * rad)), inner: 1.3, outer: 2.3, normal: V(0, 0.9, 0.3).normalize(), toSun: V(1, 0, 0), planetRadius: 1, left: 1 })]];
    for (const fov of [60, 20]) for (const [name, source] of things) {
      const frames = 1800, stops = Array.from({ length: frames + 1 }, (_, i) => openSkyStops(camera(-180 * i / frames, fov), [source(0)]));
      expect(stops[0], name).toBe(0);
      expect(stops[frames], name).toBe(METER_MAX_STOPS);
      // A turn of a hundredth of the picture's width moves it by less than a stop, and never back.
      const step = fov * 16 / 9 / 100 / (180 / frames);
      let most = 0;
      for (let i = 1; i <= frames; i++) { most = Math.max(most, Math.abs(stops[i] - stops[i - 1])); expect(stops[i], `${name} at ${i}`).toBeGreaterThan(stops[i - 1] - 0.05); }
      expect(most * step, `${name}, ${fov} degrees`).toBeLessThan(1);
    }
  });

  it('finds the first light at the edge of a dark world as soon as it shows, so a climb has no jump', () => {
    const toSun = V(Math.cos(5 * rad), -Math.sin(5 * rad), 0), c = new THREE.PerspectiveCamera(50, 1);
    c.lookAt(1, -1, 0); c.updateMatrixWorld();
    for (const sky of [earth, null]) {
      const step = (frames: number) => { let last = NaN, most = 0; for (let i = 0; i <= frames; i++) { const stops = openSkyStops(c, [globe(V(0, -(6378 + 10 ** (1 + 2 * i / frames)), 0), 6378, toSun, sky)]); if (i) most = Math.max(most, Math.abs(stops - last)); last = stops; } return most; };
      expect(step(800)).toBeLessThan(0.5 * step(200));
    }
  });

  it('closes before the Sun comes out from behind a world, and not for how much of it shows', () => {
    const sun = V(0, 0, -1), radius = 0.00465, depth = (degrees: number) => sunBehind(sun, radius, V(0.01 * Math.sin((10 + 0.2664 - degrees) * -rad), 0, -0.01 * Math.cos((10 + 0.2664 - degrees) * rad)), 0.01 * Math.sin(10 * rad));
    expect(depth(0)).toBeCloseTo(0, 6);
    expect(depth(-0.3)).toBe(0);
    expect(depth(5.9)).toBe(1);
    for (let d = 0; d < 6; d += 0.05) { expect(depth(d + 0.05)).toBeGreaterThanOrEqual(depth(d)); expect(depth(d + 0.05) - depth(d)).toBeLessThan(0.02); }
  });

  it('opens steadily on the way into a shadow, and as a world shrinks', () => {
    let last = 0;
    for (let i = 0; i <= 400; i++) { const stops = openSkyStops(camera(), [{ ...ahead(5), left: 1 - i / 400 }]); expect(stops).toBeGreaterThanOrEqual(last - 1e-9); last = stops; }
    last = 0;
    for (let size = 1; size > 0.01; size *= 0.99) { const stops = openSkyStops(camera(), [ahead(size)]); expect(stops - last).toBeGreaterThanOrEqual(-1e-9); expect(stops - last).toBeLessThan(0.2); last = stops; }
    expect(last).toBe(METER_MAX_STOPS);
  });

  it('on the far side of Earth opens with the twilight that is left at its edge', () => {
    // 2000 km up over the night side, looking straight down; the Sun `beyond` degrees past the horizon below.
    const at = (sun: number) => openSkyStops(camera(), [globe(V(0, 0, -8378), 6378, V(Math.cos(sun * rad), 0, Math.sin(sun * rad)), earth)]);
    const stops = [0, -10, -20, -30, -40, -60, -80].map(at);
    expect(stops[0]).toBe(0);
    expect(stops.at(-1)).toBe(METER_MAX_STOPS);
    for (let i = 1; i < stops.length; i++) expect(stops[i]).toBeGreaterThanOrEqual(stops[i - 1]);
  });
});

it('leaves the air without a step at the shell, by day and by night', () => {
  for (const sun of [60, 5, -40]) {
    let last = airStops(earth, 0, Math.sin(sun * rad));
    for (let h = 0.5; h < 300; h += 0.5) { const stops = airStops(earth, h, Math.sin(sun * rad)); expect(Math.abs(stops - last), `${h} km, Sun ${sun}`).toBeLessThan(0.1); last = stops; }
    expect(last).toBe(METER_MAX_STOPS);
  }
});

it('on airless ground opens for the stars only with nothing sunlit in the picture', () => {
  const stand = (sun: number, open: number) => meteredStops([{ radiusKm: 1737, altitudeKm: 0, sunUp: Math.sin(sun * rad), sunRadius: 0.00465, sky: null, visible: null }], open);
  expect(stand(40, 0)).toBe(stand(40, 0.1));
  expect(stand(40, METER_MAX_STOPS)).toBe(METER_MAX_STOPS);
  expect(stand(-40, 0)).toBeLessThan(3);
  expect(stand(-40, METER_MAX_STOPS)).toBe(METER_MAX_STOPS);
});

it('eases into the limit without a corner', () => {
  const slope = (x: number) => (limitStops(x + 1e-4) - limitStops(x - 1e-4)) / 2e-4;
  expect(limitStops(10)).toBe(10);
  expect(limitStops(40)).toBe(METER_MAX_STOPS);
  for (let x = 0; x < 30; x += 0.05) { expect(slope(x)).toBeGreaterThanOrEqual(0); expect(Math.abs(slope(x + 0.05) - slope(x))).toBeLessThan(0.02); }
});
