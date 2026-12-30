import { expect, it } from 'vitest';
import { getAtmospherePreset } from '../AtmosphereMesh.js';
import { normalizeAtmosphere } from '../AtmosphereModel.js';
import { METER_DAYLIGHT_STOPS, METER_MAX_STOPS, SkyMeter, meteredStops, type MeteredBody } from '../ExposureMeter.js';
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
  expect(resolveSolarExposure({ mode: 'automatic' })).toEqual({ policy: 'automatic', multiplier: 1, stops: 0 });
  expect(solarExposureMetadata({ mode: 'automatic' }, 3)).toMatchObject({ mode: 'automatic', stops: 3, multiplier: 8, exposure: null, starPolicy: 'display-boost' });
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
