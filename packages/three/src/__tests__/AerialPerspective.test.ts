import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { aerialPerspectiveCacheKey, viewAtmosphereFrom, injectAerialPerspectiveIntoShader, injectAtmosphericLightingIntoShader, makeAerialPerspectiveUniforms, setAtmosphereLightingTerms, type AerialPerspectiveUniforms } from '../AerialPerspective.js';
import { getAtmospherePreset } from '../AtmosphereMesh.js';
import { normalizeAtmosphere } from '../AtmosphereModel.js';
import { UniverseRenderer } from '../UniverseRenderer.js';
import { BodyMesh } from '../BodyMesh.js';
import { RING_TEXTURE_PENDING } from '../RingShadow.js';
import { Body, FixedPointTrajectory } from '@cosmolabe/core';

function stockShader(name: 'lambert' | 'phong' | 'standard' | 'physical' | 'basic') {
  return {
    vertexShader: THREE.ShaderLib[name].vertexShader,
    fragmentShader: THREE.ShaderLib[name].fragmentShader,
    uniforms: {} as Record<string, unknown>,
  };
}

describe('incident solar shader injection', () => {
  it.each(['phong', 'standard', 'physical'] as const)('attenuates %s directional radiance before the BRDF', name => {
    const shader = stockShader(name);
    injectAerialPerspectiveIntoShader(shader, {});
    const source = shader.fragmentShader;
    const solarInfo = source.indexOf('getDirectionalLightInfo( directionalLight, directLight );');
    const attenuation = source.indexOf('directLight.color *= computeSurfaceSunTransmittance(vAPWorldPos);');
    expect(solarInfo).toBeGreaterThan(-1);
    expect(attenuation).toBeGreaterThan(solarInfo);
    expect(attenuation).toBeLessThan(source.indexOf('RE_Direct(', solarInfo));
    expect(source).not.toContain('#include <lights_fragment_begin>');
    expect(source.match(/directLight.color \*= computeSurfaceSunTransmittance/g)).toHaveLength(1);
    expect(source).toContain('outgoingLight = outgoingLight * _ap.transmittance + _ap.inscatter;');
  });

  it('retains view transport without injecting solar lighting into unlit materials', () => {
    const shader = stockShader('basic');
    injectAerialPerspectiveIntoShader(shader, {});
    expect(shader.fragmentShader).not.toContain('directLight.color *=');
    expect(shader.fragmentShader).toContain('computeAerialPerspective(vAPWorldPos)');
  });

  it('compiles out the ring lookup (and its texture unit) on a ringless body, and keys the program by it', () => {
    const ringless = stockShader('standard'), ringed = stockShader('standard');
    const ring = { uRingMap: { value: new THREE.Texture() } };
    injectAerialPerspectiveIntoShader(ringless, {});
    injectAerialPerspectiveIntoShader(ringed, ring);
    expect(ringless.fragmentShader.startsWith('#define COSMOLABE_NO_RING_MAP\n')).toBe(true);
    expect(ringed.fragmentShader).not.toContain('#define COSMOLABE_NO_RING_MAP');
    expect(aerialPerspectiveCacheKey({})).not.toBe(aerialPerspectiveCacheKey(ring));
  });

  it('keeps a ring receiver\'s program variant when its texture arrives after compile', () => {
    const bm = new BodyMesh(new Body({ name: 'Saturn', trajectory: new FixedPointTrajectory([0, 0, 0]), geometryType: 'Globe' }));
    bm.enableShadowReceiving();
    const apu = makeAerialPerspectiveUniforms(normalizeAtmosphere(getAtmospherePreset('Earth')!), 1, 1, null);
    bm.enableAerialPerspective(apu);
    bm.enableRingShadowReceiving(RING_TEXTURE_PENDING, 1.2, 2.3); // structural, at scene build
    const globe = bm.mesh.material as THREE.Material, child = new THREE.MeshStandardMaterial();
    bm.applyAtmosphericsToChildMaterial(child);
    const compile = (m: THREE.Material) => {
      const shader = stockShader('standard');
      m.onBeforeCompile(shader as never, null as never);
      return [m.customProgramCacheKey(), shader.fragmentShader];
    };
    const before = [compile(globe), compile(child)];
    expect(before[0][0]).toContain('_ring');
    expect(before[1][0]).toContain('_ring');
    bm.enableRingShadowReceiving(new THREE.Texture(), 1.2, 2.3); // the loaded texture
    expect([compile(globe), compile(child)]).toEqual(before);
    expect(apu.uRingMap.value).not.toBe(RING_TEXTURE_PENDING);
  });

  it('fails explicitly if a Three.js update removes the directional-light hook', () => {
    const original = THREE.ShaderChunk.lights_fragment_begin;
    try {
      THREE.ShaderChunk.lights_fragment_begin = original.replace(
        'getDirectionalLightInfo( directionalLight, directLight );', '// changed upstream hook',
      );
      expect(() => injectAerialPerspectiveIntoShader(stockShader('standard'), {}))
        .toThrow('Three.js directional-light shader hook changed');
      expect(() => injectAerialPerspectiveIntoShader(stockShader('basic'), {})).not.toThrow();
    } finally {
      THREE.ShaderChunk.lights_fragment_begin = original;
    }
  });
});

describe('atmospheric sky irradiance injection (#209)', () => {
  const skyLine = 'if (any(greaterThan(apSkyLight, vec3(0.0)))) irradiance += computeSkyIrradiance(vAPWorldPos, inverseTransformDirection(geometryNormal, viewMatrix)) * apSkyLight;';

  it.each(['lambert', 'phong', 'standard', 'physical'] as const)('adds sky light to %s indirect diffuse before it is applied', name => {
    const shader = stockShader(name);
    injectAerialPerspectiveIntoShader(shader, {});
    const source = shader.fragmentShader;
    const sky = source.indexOf(skyLine);
    expect(sky).toBeGreaterThan(source.indexOf('#include <lights_fragment_maps>'));
    expect(sky).toBeLessThan(source.indexOf('#include <lights_fragment_end>'));
    expect(source.split(skyLine)).toHaveLength(2);
  });

  it('gives models the same light and haze, without the body\'s eclipse uniforms', () => {
    const shader = stockShader('standard');
    const own = { value: 'model' };
    shader.uniforms.uSunWorldPos = own;
    injectAtmosphericLightingIntoShader(shader, {
      uSunWorldPos: { value: 'body' }, uAPStrength: { value: 1 }, uAtmPlanetR: { value: 2 },
    }, true);
    expect(shader.uniforms.uSunWorldPos).toBe(own);
    expect(shader.uniforms.uAPStrength).toEqual({ value: 1 });
    expect(shader.uniforms.uAtmPlanetR).toEqual({ value: 2 });
    expect(shader.fragmentShader).toContain(skyLine);
    expect(shader.fragmentShader).toContain('directLight.color *= computeSurfaceSunTransmittance(vAPWorldPos) * uTerrainSunVisibility;');
    expect(shader.fragmentShader.startsWith('#define AP_MODEL_RECEIVER\n#define COSMOLABE_TERRAIN_VISIBILITY_DIRECT\n')).toBe(true);
    // The eclipse injection owns planet visibility; models take extinction only.
    expect(shader.fragmentShader).toMatch(/#ifdef AP_MODEL_RECEIVER\s*\/\/[^]*?atmRayTransmittance\(point[^]*?#else\s*vec3 transmittance = atmSunTransmittance/);
    // The haze in front of the model is shadowed by the body's eclipses, under their own names.
    expect(shader.fragmentShader).toContain('outgoingLight = outgoingLight * _ap.transmittance + _ap.inscatter;');
    expect(shader.uniforms.uAirSunWorldPos).toEqual({ value: 'body' });
  });

  it('hazes unlit model materials without lighting them', () => {
    const shader = stockShader('basic');
    injectAtmosphericLightingIntoShader(shader, { uAPStrength: { value: 1 } });
    expect(shader.fragmentShader).toContain('outgoingLight = outgoingLight * _ap.transmittance + _ap.inscatter;');
    expect(shader.fragmentShader).not.toContain(skyLine);
  });

  it('decomposes into direct, sky and total weights', () => {
    const u = { uAPLightingTerms: { value: new THREE.Vector2() } };
    setAtmosphereLightingTerms(u, 'direct');
    expect(u.uAPLightingTerms.value.toArray()).toEqual([1, 0]);
    setAtmosphereLightingTerms(u, 'sky');
    expect(u.uAPLightingTerms.value.toArray()).toEqual([0, 1]);
    setAtmosphereLightingTerms(u, 'total');
    expect(u.uAPLightingTerms.value.toArray()).toEqual([1, 1]);
  });

  it('evaluates the directional sky basis, keeping the isotropic dome behind a validation-only define', () => {
    const shader = stockShader('standard');
    injectAerialPerspectiveIntoShader(shader, {});
    const source = shader.fragmentShader;
    expect(source).toContain('return skyIrradianceSH(uAPSkyIrradianceLUT, uv, local)');
    expect(source).not.toMatch(/#define COSMOLABE_SKY_ISOTROPIC/);
    const iso = source.indexOf('#ifdef COSMOLABE_SKY_ISOTROPIC');
    expect(iso).toBeGreaterThan(0);
    expect(source.indexOf('k22 * (n.x * n.x - zz)')).toBeGreaterThan(iso); // the #else branch
  });


  // Renderer selection by physical position, in km (scene scale 1).
  describe('model atmosphere selection', () => {
    const atmosphere = (name: string, radius: number, center: THREE.Vector3) => {
      const model = normalizeAtmosphere(getAtmospherePreset(name)!);
      const u = makeAerialPerspectiveUniforms(model, radius, 1, null);
      u.uAPShellRadius.value = radius + model.heightKm;
      u.uAPWorldToPlanet.value.makeTranslation(center.clone().negate());
      u.uAPStrength.value = 1;
      viewAtmosphereFrom(u, new THREE.Vector3(0, 8e8, 0));
      return u;
    };
    const earth = atmosphere('Earth', 6371, new THREE.Vector3());
    const mars = atmosphere('Mars', 3389.5, new THREE.Vector3(2e8, 0, 0));
    const state = { aerialPerspectiveUniforms: new Map([['Earth', earth], ['Mars', mars]]) };
    const select = (UniverseRenderer.prototype as unknown as {
      modelAtmosphere: (bm: unknown) => AerialPerspectiveUniforms | null }).modelAtmosphere;
    const pick = (sun: THREE.Vector3, position: THREE.Vector3, current: AerialPerspectiveUniforms | null = null) => {
      for (const u of [earth, mars]) u.uAPSunWorldPos.value.copy(sun);
      return select.call(state, { position, modelAtmosphereUniforms: current });
    };
    const noonY = new THREE.Vector3(0, 1.5e8, 0);

    it('lights a landed Mars vehicle with Mars, day or night', () => {
      expect(pick(noonY, new THREE.Vector3(2e8, 3389.51, 0))).toBe(mars);
      expect(pick(noonY, new THREE.Vector3(2e8, -3389.51, 0))).toBe(mars);
    });

    it('follows an Earth spacecraft across the shell without flip-flopping', () => {
      const inside = new THREE.Vector3(0, 6371 + 50, 0);
      const leo = new THREE.Vector3(0, 6371 + 400, 0);
      expect(pick(noonY, inside)).toBe(earth);
      expect(pick(noonY, leo)).toBeNull(); // dayside, solar ray misses the gas
      expect(pick(noonY, leo, earth)).toBe(earth); // kept near the shell: no recompile
      expect(pick(noonY, new THREE.Vector3(0, 6371 * 3, 0), earth)).toBeNull();
      // Behind Earth the solar ray grazes or crosses the atmosphere (limb path).
      expect(pick(noonY, new THREE.Vector3(6371 + 50, -2000, 0))).toBe(earth);
    });

    it('does not give a lunar vehicle Earth\'s air except through it, in eclipse', () => {
      const moon = new THREE.Vector3(384400, 1737.5, 0);
      expect(pick(noonY, moon, null)).toBeNull();
      expect(pick(noonY, moon, earth)).toBeNull();
      expect(pick(new THREE.Vector3(-1.5e8, 0, 0), moon)).toBe(earth);
    });

    it('veils a spacecraft seen through the limb, and not one in front of it', () => {
      viewAtmosphereFrom(earth, new THREE.Vector3(-50000, 6371 + 40, 0));
      expect(pick(noonY, new THREE.Vector3(20000, 6371 + 40, 0))).toBe(earth);
      expect(pick(noonY, new THREE.Vector3(-20000, 6371 + 40, 0))).toBeNull();
      viewAtmosphereFrom(earth, new THREE.Vector3(0, 8e8, 0));
    });
  });
});
