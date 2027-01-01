import { expect, it } from 'vitest';
import { displayResponse } from '../DisplayResponse.js';
import { getAtmospherePreset } from '../AtmosphereMesh.js';
import { normalizeAtmosphere } from '../AtmosphereModel.js';
import { METER_DAYLIGHT_STOPS, METER_MAX_STOPS, SkyMeter, meteredStops, pictureSamples, type MeteredBody } from '../ExposureMeter.js';
import { resolveSolarExposure, solarExposureMetadata, solarIlluminance } from '../SolarRadiometry.js';

const WORLDS = { Earth: [6378.1, 1], Mars: [3396.2, 1.524], Titan: [2575, 9.58], Moon: [1737.4, 1] } as const;
type World = keyof typeof WORLDS;
const meter = (name: World) => (name === 'Moon' ? null : new SkyMeter(normalizeAtmosphere(getAtmospherePreset(name)!), WORLDS[name][0]));
const stand = (name: World, sky: SkyMeter | null, sun: number, altitudeKm = 0, visible: MeteredBody['visible'] = null): MeteredBody =>
  ({ radiusKm: WORLDS[name][0], altitudeKm, sunUp: Math.sin(sun * Math.PI / 180), sunRadius: 0.00465 / WORLDS[name][1], sky, visible });

it.each(Object.keys(WORLDS) as World[])('%s: opens up steadily from noon to night, never over the cap, and not in space', name => {
  const sky = meter(name);
  expect(meteredStops([stand(name, sky, 90)])).toBeGreaterThan(METER_DAYLIGHT_STOPS - 0.05);
  expect(meteredStops([stand(name, sky, 90)])).toBeLessThan(1);
  let last = 0;
  for (let sun = 60; sun >= -18; sun -= 2) {
    const stops = meteredStops([stand(name, sky, sun)]);
    expect(stops).toBeGreaterThanOrEqual(last - 0.02);
    expect(stops).toBeLessThanOrEqual(METER_MAX_STOPS);
    last = stops;
  }
  for (const sun of [90, 10, -10, -90]) expect(meteredStops([stand(name, sky, sun, WORLDS[name][0])])).toBeLessThan(0.01);
  expect(meteredStops([])).toBe(0);
});

it('without air, a shadow opens no further than a low Sun does', () => {
  expect(meteredStops([stand('Moon', null, -60)])).toBeCloseTo(meteredStops([stand('Moon', null, 0)]), 9);
  expect(meteredStops([stand('Moon', null, -60)])).toBeLessThan(3);
});

it('does not depend on what was metered before', () => {
  const at = [[50, 0], [-3, 2], [4, 30], [-8, 0], [12, 7]] as const, first = meter('Mars'), second = meter('Mars');
  const there = at.map(([sun, h]) => meteredStops([stand('Mars', first, sun, h)]));
  const back = [...at].reverse().map(([sun, h]) => meteredStops([stand('Mars', second, sun, h)])).reverse();
  expect(back).toEqual(there);
});

it('follows an eclipse from nothing to totality, and stays the same where no shadow falls', () => {
  const sky = meter('Earth'), clear = meteredStops([stand('Earth', sky, 40)]);
  expect(meteredStops([stand('Earth', sky, 40, 0, () => 1)])).toBeCloseTo(clear, 9);
  let last = clear;
  for (const left of [0.75, 0.5, 0.25, 0.1, 0.01, 0]) {
    const stops = meteredStops([stand('Earth', sky, 40, 0, () => left)]);
    expect(stops).toBeGreaterThan(last);
    last = stops;
  }
  expect(last).toBe(METER_MAX_STOPS);
});

it('reports the mode and what it was metered at', () => {
  expect(resolveSolarExposure({ mode: 'automatic' })).toEqual({ policy: 'automatic', multiplier: 1, stops: 0, compensation: 0 });
  expect(resolveSolarExposure({ mode: 'automatic', compensation: -1 })).toEqual({ policy: 'automatic', multiplier: 0.5, stops: -1, compensation: -1 });
  expect(solarExposureMetadata({ mode: 'automatic' }, 3)).toMatchObject({ mode: 'automatic', stops: 3, multiplier: 8, exposure: null, starPolicy: 'physical-flux', compensation: 0 });
  expect(solarExposureMetadata({ mode: 'automatic' }, 3, true)).toMatchObject({ stops: 3, starPolicy: 'display-boost' });
  // The stops shown include the compensation, which is also reported by itself.
  expect(solarExposureMetadata({ mode: 'automatic', compensation: 1 }, 4)).toMatchObject({ stops: 4, multiplier: 16, compensation: 1 });
  expect(solarExposureMetadata({ mode: 'normalized' }, 3)).toMatchObject({ mode: 'normalized', stops: 0, multiplier: 1 });
  expect(solarIlluminance('automatic', 1e10)).toBe(1);
});

it('meters a shadow the same on either side of the Sun, with both sides of the sky counted', () => {
  const sky = meter('Earth');
  // Shadows whose edge is off to one side: everything beyond z = edge is dark.
  for (const sun of [40, 5, -4]) for (const edge of [-60, -5, 0, 5, 60]) {
    const left = meteredStops([stand('Earth', sky, sun, 0, (_x, _y, z) => (z > edge ? 0 : 1))]);
    const right = meteredStops([stand('Earth', sky, sun, 0, (_x, _y, z) => (-z > edge ? 0 : 1))]);
    expect(right).toBeCloseTo(left, 9);
  }
  // Half the sky dark is half the skylight, whichever half.
  const h = 0, mu = Math.sin(0.5), open = sky!.skylight(h, mu);
  for (const side of [1, -1]) expect(sky!.skylight(h, mu, (_x, _y, z) => (side * z > 0 ? 0 : 1)) / open).toBeCloseTo(0.5, 6);
});

/** A picture 50 degrees high and 73 wide, `yaw` degrees from the Sun and `pitch` up, in the meter's frame. */
function picture(yaw: number, pitch: number, half = 25): number[] {
  const rad = Math.PI / 180, c = Math.cos(pitch * rad), s = Math.sin(pitch * rad), cy = Math.cos(yaw * rad), sy = Math.sin(yaw * rad);
  return pictureSamples.flatMap(([sx, y0, weight]) => {
    const y = y0 * Math.tan(half * rad), x = sx * 1.6 * Math.tan(half * rad), l = Math.hypot(1, x, y), f = (c - y * s) / l, r = x / l;
    return [f * cy - r * sy, (s + y * c) / l, f * sy + r * cy, weight];
  });
}

it('weighs a picture as a whole, its middle most', () => {
  expect(pictureSamples.reduce((sum, [, , w]) => sum + w, 0)).toBeCloseTo(1, 12);
  // By (1 - x²)(1 - y²): the ninth in the middle counts for 23%, and the outer 10% all around, 36% of the picture, for 11%.
  const share = (inside: (x: number, y: number) => boolean) => pictureSamples.reduce((sum, [x, y, w]) => sum + (inside(x, y) ? w : 0), 0);
  expect(Math.abs(share((x, y) => Math.max(Math.abs(x), Math.abs(y)) < 1 / 3) - 0.232)).toBeLessThan(0.03);
  expect(Math.abs(share((x, y) => Math.max(Math.abs(x), Math.abs(y)) > 0.8) - 0.109)).toBeLessThan(0.03);
});

it.each(['Earth', 'Mars', 'Titan'] as World[])('%s: closes toward a low Sun, opens toward the ground, and turns without a jump', name => {
  const sky = meter(name), at = (sun: number, yaw: number, pitch: number, half?: number) =>
    meteredStops([{ ...stand(name, sky, sun), view: picture(yaw, pitch, half) }]);
  for (const sun of [14, 3, -3]) {
    expect(at(sun, 0, -5)).toBeLessThan(at(sun, 90, -5) - 0.2);
    expect(at(sun, 0, -90)).toBeGreaterThan(at(sun, 0, -5) + 0.4);
    for (let a = 0; a < 180; a += 2) {
      expect(Math.abs(at(sun, a + 1, -5) - at(sun, a, -5))).toBeLessThan(0.05);
      expect(Math.abs(at(sun, 0, a / 2 - 89.5) - at(sun, 0, a / 2 - 90))).toBeLessThan(0.15);
    }
  }
  // At noon the ground sets it in every direction, and a dark sky overhead does not open it.
  expect(at(60, 180, 90)).toBeLessThan(at(60, 90, -90) + 1e-9);
  // A telescope on the glow around the Sun closes further than a wide view does.
  expect(at(3, 0, 3, 2)).toBeLessThan(at(3, 0, 3));
});

it('exposes a lit world for itself when it fills the picture, not when it is a dot', () => {
  const night = stand('Earth', meter('Earth'), -40), moon = (share: number, up = 0.5) => meteredStops([{ ...night, seen: [{ share, lit: 1, up }] }]);
  expect(moon(0)).toBe(METER_MAX_STOPS);
  expect(moon(1e-5)).toBeGreaterThan(9);
  expect(moon(0.8)).toBeLessThan(2);
  expect(moon(0.8, -0.5)).toBe(METER_MAX_STOPS);
  let last = moon(0);
  for (let share = 1e-11; share < 1; share *= 1.1) { const stops = moon(share); expect(last - stops).toBeGreaterThanOrEqual(0); expect(last - stops).toBeLessThan(0.2); last = stops; }
});

it('closes and opens evenly while an eclipse passes beside the picture', () => {
  // A shadow 100 km wide with a soft edge of 900 km crosses the sky from one side to the other, 200 km off centre.
  const sky = meter('Earth'), at = (offset: number, side: number) => meteredStops([{ ...stand('Earth', sky, 40), view: picture(90 * side, 5),
    visible: (x, _y, z) => { const t = Math.min(1, Math.max(0, (Math.hypot(x - 200, z * side - offset) - 100) / 900)); return t * t * (3 - 2 * t); } }]);
  let last = at(-2000, 1), most = last;
  const clear = last;
  for (let o = -1990; o <= 2000; o += 10) {
    const stops = at(o, 1);
    expect(Math.abs(stops - last)).toBeLessThan(0.15);
    // The mirrored view of the mirrored shadow is the same picture.
    if (o % 200 === 0) expect(at(o, -1)).toBeCloseTo(stops, 9);
    last = stops; most = Math.max(most, stops);
  }
  expect(most).toBeGreaterThan(clear + 1);
  expect(last).toBeCloseTo(clear, 2);
});

/** Radiance as the picture shows it, in sRGB levels: `light` is what would make a white level surface as bright. */
const shown = (light: number, stops: number) => { const v = displayResponse(Array(3).fill(2 / Math.PI * 2 ** stops * light))[0]; return 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055); };
/** A picture 16:9 of any height and roll, tilted up from `el` degrees above the horizon toward the Sun. */
function tilted(el: number, fov: number, roll: number): number[] {
  const rad = Math.PI / 180, th = Math.tan(fov / 2 * rad), c = Math.cos(roll * rad), d = Math.sin(roll * rad);
  return pictureSamples.flatMap(([sx, sy, weight]) => {
    const u = sx * th * 16 / 9, v = sy * th, x = u * c - v * d, y = u * d + v * c, l = Math.hypot(1, x, y);
    return [(Math.cos(el * rad) - Math.sin(el * rad) * y) / l, (Math.sin(el * rad) + Math.cos(el * rad) * y) / l, x / l, weight];
  });
}

it('tilts from the horizon to the zenith without pumping, at any roll and lens, from day to night', () => {
  const lenses = [[60, 0], [60, 30], [60, 90], [30, 0], [30, 90], [90, 0], [90, 30], [90, 90]];
  for (const [name, some] of [['Earth', lenses], ['Mars', [lenses[0], lenses[6]]]] as [World, number[][]][]) {
    const sky = meter(name);
    for (const [fov, roll] of some) for (const sun of [14, 3, 0, -3, -6, -8, -10, -12, -14, -16, -18, -24]) {
      // Three seconds, 60 pictures a second.
      const stops = Array.from({ length: 181 }, (_, i) => meteredStops([{ ...stand(name, sky, sun, 0.002), view: tilted(-5 + i / 2, fov, roll) }]));
      let turns = 0, way = 0, from = stops[0], fastest = 0;
      stops.forEach((v, i) => {
        if (i) fastest = Math.max(fastest, 60 * Math.abs(v - stops[i - 1]));
        if (Math.abs(v - from) > 0.1) { const now = Math.sign(v - from); if (way && now !== way) turns++; way = now; from = v; }
      });
      // The Sun's glow goes by once. A narrow lens sees more of it at a time.
      const about = `${name}, Sun ${sun}, ${fov} degrees, roll ${roll}`;
      expect(turns, about).toBeLessThanOrEqual(2);
      expect(fastest, about).toBeLessThan(fov < 60 ? 5 : 3.5);
    }
  }
}, 20_000);

it('on Earth, day, a low Sun, dusk and night are each clearly darker than the one before, and noon is not', () => {
  const sky = meter('Earth')!, at = (sun: number, yaw: number) => {
    const mu = Math.sin(sun * Math.PI / 180), stops = meteredStops([{ ...stand('Earth', sky, sun, 0.002), view: picture(yaw, 5, 30) }]), e = 10 * Math.PI / 180;
    return { sky: shown(sky.skyToward(Math.cos(e) * (yaw ? -1 : 1), Math.sin(e), 0, 0.002, mu), stops),
      ground: shown(0.18 * (Math.max(0, mu) * sky.sunlightAt(0.002, mu) + sky.skylight(0.002, mu)), stops) };
  };
  for (const yaw of [0, 180]) {
    const [noon, low, dusk, late, night] = [60, 3, -3, -6, -18].map(sun => at(sun, yaw));
    expect(noon.ground).toBeGreaterThan(100); expect(noon.sky).toBeGreaterThan(95);
    // Toward a low Sun the sky holds its glow: it is the ground that says how late it is.
    expect(low.ground).toBeLessThan(0.5 * noon.ground);
    for (const [a, b] of [[noon, dusk], [dusk, late], [late, night]]) expect(b.sky).toBeLessThan(a.sky - 10);
    expect(dusk.sky).toBeLessThan(0.75 * noon.sky); expect(dusk.ground).toBeLessThan(low.ground);
    expect(night.sky).toBeLessThan(2);
  }
});
