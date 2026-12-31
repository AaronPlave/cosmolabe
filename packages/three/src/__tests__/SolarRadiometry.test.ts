import * as THREE from 'three';
import { expect, it } from 'vitest';
import { SunVisual } from '../SunVisual.js';
import {
  solarIrradiance, solarIlluminance, solarRadianceToScene, stellarIrradiance, SOLAR_CENTER_RADIANCE,
  SOLAR_REFERENCE_DISTANCE_KM, SOLAR_RADIUS_KM, FIXED_REFERENCE_SOLAR_EXPOSURE, SCENE_SOLAR_IRRADIANCE,
  SOLAR_V_MAGNITUDE, resolveSolarExposure, solarExposureMetadata,
} from '../SolarRadiometry.js';
import { normalizeAtmosphere, transmittanceToSpace } from '../AtmosphereModel.js';
import { AtmosphereMesh, getAtmospherePreset } from '../AtmosphereMesh.js';

it('relates irradiance to the integral of the limb-darkened physical disk', () => {
  // Independent equal-area integration of the photospheric profile.
  let average = 0;
  for (let i = 0; i < 10000; i++) average += (0.4 + 0.6 * Math.sqrt(1 - (i + 0.5) / 10000)) / 10000;
  const omega = Math.PI * (SOLAR_RADIUS_KM / SOLAR_REFERENCE_DISTANCE_KM) ** 2;
  const irradiance = solarIrradiance(SOLAR_REFERENCE_DISTANCE_KM);
  irradiance.forEach((value, i) => expect(value / omega).toBeCloseTo(SOLAR_CENTER_RADIANCE[i] * average, 5));
  expect(solarIrradiance(SOLAR_REFERENCE_DISTANCE_KM * 2)[0]).toBeCloseTo(irradiance[0] / 4, 10);
});

it('extinction alone does not introduce a reference-sphere horizon', () => {
  const model = normalizeAtmosphere({ ...getAtmospherePreset('Earth')!,
    rayleighCoeff: [0,0,0], mieCoeff: 0, mieExtinctionCoeff: [0,0,0], absorptionCoeff: [0,0,0] });
  const origin: [number,number,number] = [6371.001,0,0];
  const ray: [number,number,number] = [-0.01, Math.sqrt(1-0.01**2),0];
  expect(transmittanceToSpace(model,6371,origin,ray)).toEqual([0,0,0]);
  expect(transmittanceToSpace(model,6371,origin,ray,128,false)).toEqual([1,1,1]);
});

it.each(['Earth','Venus','Titan'])('%s does not turn a grazing direct solar source blue', name => {
  const radius = name === 'Earth' ? 6371 : name === 'Venus' ? 6052 : 2575;
  const model = normalizeAtmosphere(getAtmospherePreset(name)!);
  const t = transmittanceToSpace(model,radius,[radius+10,0,0],[0,1,0],1024,false);
  expect(t[0]).toBeGreaterThan(t[2]);
  expect(t.every(v=>Number.isFinite(v)&&v>=0&&v<=1)).toBe(true);
});

it('Mars dust produces the expected modest blue direct-light filtering', () => {
  const t = transmittanceToSpace(normalizeAtmosphere(getAtmospherePreset('Mars')!),3390,[3400,0,0],[0,1,0],1024,false);
  expect(t[2]).toBeGreaterThan(t[0]);
  expect(t[0]).toBeGreaterThan(0);
});

it('shows a white Lambertian surface the same from every body, and dims it only in fixed mode', () => {
  const au = SOLAR_REFERENCE_DISTANCE_KM;
  for (const d of [0.4, 1, 1.5, 9.5, 30].map(v => v * au)) {
    expect(solarIlluminance('normalized', d)).toBe(1);
    expect(solarIlluminance('fixed-reference', d)).toBeCloseTo((au / d) ** 2, 12);
    // Sky, haze and ground share the unit: E at the body is 2 on every channel.
    solarIrradiance(d).forEach((e, i) => expect(e * solarRadianceToScene(d)[i]).toBeCloseTo(SCENE_SOLAR_IRRADIANCE, 12));
  }
});

it('resolves every exposure policy to one multiplier', () => {
  const normalized = { policy: 'normalized', multiplier: 1, stops: 0, compensation: 0 };
  expect(resolveSolarExposure({ mode: 'normalized' })).toEqual(normalized);
  expect(resolveSolarExposure({ mode: 'legacy-observer-adapted' })).toEqual(normalized);
  expect(resolveSolarExposure({ mode: 'fixed-reference' })).toEqual({ ...normalized, policy: 'fixed-reference' });
  expect(resolveSolarExposure({ mode: 'fixed-reference', stops: 3 })).toMatchObject({ multiplier: 8, stops: 3 });
  expect(resolveSolarExposure({ mode: 'fixed-reference', multiplier: 3, stops: -1 }).multiplier).toBe(1.5);
  expect(resolveSolarExposure({ mode: 'fixed-reference', exposure: 2 * FIXED_REFERENCE_SOLAR_EXPOSURE }).multiplier).toBe(2);
});

it('rejects invalid exposures instead of contaminating shader uniforms', () => {
  for (const bad of [0, -1, NaN, Infinity, -Infinity]) {
    expect(() => resolveSolarExposure({ mode: 'fixed-reference', exposure: bad })).toThrow(/exposure/);
    expect(() => resolveSolarExposure({ mode: 'fixed-reference', multiplier: bad })).toThrow(/exposure/);
  }
  for (const stops of [NaN, Infinity, -Infinity, 5000]) {
    expect(() => resolveSolarExposure({ mode: 'fixed-reference', stops })).toThrow(/exposure/);
  }
  expect(() => resolveSolarExposure({ mode: 'fixed-reference', exposure: 1, stops: 1 })).toThrow(/combined/);
  for (const compensation of [NaN, Infinity, 10.1, -11]) expect(() => resolveSolarExposure({ mode: 'automatic', compensation })).toThrow(/compensation/);
  expect(() => resolveSolarExposure({ mode: 'auto' } as never)).toThrow(/Unknown/);
});

it('describes the exposure contract in metadata', () => {
  const common = { response: 'peak-shoulder-0.8', unit: 'white-lambertian-normal-incidence=2/pi',
    compensation: 0, referenceDistanceKm: SOLAR_REFERENCE_DISTANCE_KM, rendering: 'display' };
  expect(solarExposureMetadata({ mode: 'legacy-observer-adapted' })).toEqual({ ...common,
    mode: 'normalized', policy: 'normalized', multiplier: 1, stops: 0, starPolicy: 'display-boost', exposure: null });
  expect(solarExposureMetadata({ mode: 'fixed-reference', stops: 1 })).toEqual({ ...common,
    mode: 'fixed-reference', policy: 'fixed-reference', multiplier: 2, stops: 1, starPolicy: 'physical-flux',
    exposure: 2 * FIXED_REFERENCE_SOLAR_EXPOSURE });
});

it('puts stellar flux on the solar zero point', () => {
  expect(stellarIrradiance(SOLAR_V_MAGNITUDE)).toBe(SCENE_SOLAR_IRRADIANCE);
  expect(stellarIrradiance(0) / stellarIrradiance(5)).toBeCloseTo(100, 9);
  expect(stellarIrradiance(0)).toBeCloseTo(2 * 2.0137e-11, 14);
});

it('exposes the solar disk for the body whose sky it is seen through, never for the camera distance', () => {
  const sun = new SunVisual();
  const atmosphere = new AtmosphereMesh(2575, getAtmospherePreset('Titan')!);
  try {
    const camera = new THREE.PerspectiveCamera(60, 1, 1e-6, 1e10);
    const center = new THREE.Vector3();
    const value = sun.uniforms.uSolarExposure.value;
    const oneAu = solarRadianceToScene();
    for (const distance of [1, 30]) {
      camera.position.set(distance, 0, 0);
      sun.update(camera, center, 0.00465, 800, SOLAR_RADIUS_KM);
      expect(value.toArray()).toEqual(oneAu);
    }
    // One scene unit is a shell radius here, so Titan's shell sits 9.5 AU from the Sun.
    const shells = 9.5 * SOLAR_REFERENCE_DISTANCE_KM / atmosphere.shellRadius;
    atmosphere.position.set(shells, 0, 0);
    atmosphere.updateMatrixWorld(true);
    camera.position.set(shells + 0.99, 0, 0);
    sun.update(camera, center, 1, 800, SOLAR_RADIUS_KM, { policy: 'normalized', multiplier: 1 });
    sun.selectAtmosphere(camera, center, [atmosphere]);
    expect(value.x / oneAu[0]).toBeCloseTo(9.5 ** 2, 3);
    sun.update(camera, center, 1, 800, SOLAR_RADIUS_KM, { policy: 'fixed-reference', multiplier: 4 });
    sun.selectAtmosphere(camera, center, [atmosphere]);
    expect(value.x / oneAu[0]).toBeCloseTo(4, 9);
    expect(sun.material.toneMapped).toBe(false);
    // The source pass continues to emit linear radiance before display response.
    expect(sun.material.fragmentShader).toContain('gl_FragColor = vec4(radiance, limb)');
  } finally {
    sun.material.dispose();
    atmosphere.dispose();
  }
});
