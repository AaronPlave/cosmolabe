import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { injectAerialPerspectiveIntoShader, injectAtmosphericLightingIntoShader, setAtmosphereLightingTerms } from '../AerialPerspective.js';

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
  const skyLine = 'irradiance += computeSkyIrradiance(vAPWorldPos, inverseTransformDirection(geometryNormal, viewMatrix)) * directionalLights[ 0 ].color;';

  it.each(['lambert', 'phong', 'standard', 'physical'] as const)('adds sky light to %s indirect diffuse before it is applied', name => {
    const shader = stockShader(name);
    injectAerialPerspectiveIntoShader(shader, {});
    const source = shader.fragmentShader;
    const sky = source.indexOf(skyLine);
    expect(sky).toBeGreaterThan(source.indexOf('#include <lights_fragment_maps>'));
    expect(sky).toBeLessThan(source.indexOf('#include <lights_fragment_end>'));
    expect(source.split(skyLine)).toHaveLength(2);
  });

  it('gives models incident light only, without the body\'s eclipse uniforms', () => {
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
    expect(shader.fragmentShader.startsWith('#define COSMOLABE_TERRAIN_VISIBILITY_DIRECT\n')).toBe(true);
    expect(shader.fragmentShader).not.toContain('computeAerialPerspective(vAPWorldPos)');
  });

  it('leaves unlit model materials untouched', () => {
    const shader = stockShader('basic');
    const before = shader.fragmentShader;
    injectAtmosphericLightingIntoShader(shader, { uAPStrength: { value: 1 } });
    expect(shader.fragmentShader).toBe(before);
    expect(shader.uniforms).toEqual({});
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

});
