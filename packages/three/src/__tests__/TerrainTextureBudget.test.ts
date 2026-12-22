import { describe, expect, it } from 'vitest';
import { SOLAR_SHADOW_SAMPLERS } from '../SolarShadowClipmap.js';
import {
  MAX_IMAGERY_OVERLAYS, WEBGL2_MIN_TEXTURE_UNITS, linkedSamplerUnits, materialTextureUnits, planTerrainTextures, type SamplerQueryContext,
} from '../TerrainTextureBudget.js';

// Fragment units of the programs scripts/test-texture-units.mjs measured before #428, shadows (then 9 units) aside.
const JEZERO_BASE = 2 + 3 + 1 + 1; // cube pages + page table, atmosphere tables, dfgLUT, the Sun's shadow map
const GALE_BASE = 15 - 9;

describe('planTerrainTextures (#428)', () => {
  it('leaves Jezero and Gale at least two spare units with #205 shadows on', () => {
    const jezero = planTerrainTextures(WEBGL2_MIN_TEXTURE_UNITS, { base: JEZERO_BASE, solarShadow: SOLAR_SHADOW_SAMPLERS, overlays: 0 });
    expect(jezero).toMatchObject({ solarShadow: true, used: 10, headroom: 6, dropped: [] });
    const gale = planTerrainTextures(WEBGL2_MIN_TEXTURE_UNITS, { base: GALE_BASE, solarShadow: SOLAR_SHADOW_SAMPLERS, overlays: 0 });
    expect(gale.headroom).toBeGreaterThanOrEqual(2);
  });

  it('gives overlays what the base and shadows leave, never more than ImageOverlayPlugin composites', () => {
    // Saturn-like: tile map, dfgLUT, Sun shadow map, three atmosphere tables and the ring lookup.
    const ringed = planTerrainTextures(16, { base: 7, solarShadow: SOLAR_SHADOW_SAMPLERS, overlays: 10 });
    expect(ringed).toMatchObject({ solarShadow: true, overlayCapacity: 6, overlays: 6, used: 16, headroom: 0, dropped: ['overlays'] });
    const roomy = planTerrainTextures(32, { base: 3, solarShadow: 0, overlays: 12 });
    expect(roomy).toMatchObject({ overlayCapacity: MAX_IMAGERY_OVERLAYS, overlays: MAX_IMAGERY_OVERLAYS, dropped: ['overlays'] });
  });

  it('degrades in a fixed order as the limit falls: overlays first, then shadows, never past the limit', () => {
    const demand = { base: 7, solarShadow: SOLAR_SHADOW_SAMPLERS, overlays: 4 };
    let previous = planTerrainTextures(32, demand);
    expect(previous.dropped).toEqual([]);
    for (let units = 31; units >= 0; units--) {
      const plan = planTerrainTextures(units, demand);
      expect(plan.used).toBeLessThanOrEqual(Math.max(units, demand.base));
      // Overlays go before shadows: shadows are dropped only once no overlay is left.
      if (!plan.solarShadow) expect(plan.overlays).toBe(Math.max(0, Math.min(demand.overlays, units - demand.base)));
      if (plan.solarShadow && plan.overlays < demand.overlays) expect(plan.dropped).toEqual(['overlays']);
      if (plan.solarShadow) expect(plan.overlays).toBeLessThanOrEqual(previous.overlays);
      expect(Number(plan.solarShadow)).toBeLessThanOrEqual(Number(previous.solarShadow));
      // Deterministic: the same demand gives the same plan.
      expect(planTerrainTextures(units, demand)).toEqual(plan);
      previous = plan;
    }
    expect(planTerrainTextures(9, demand)).toMatchObject({ solarShadow: false, overlays: 2, dropped: ['overlays', 'solar-shadow'] });
    // Shadows outrank overlays: the units they free when they no longer fit go to overlays.
    expect(planTerrainTextures(10, demand)).toMatchObject({ solarShadow: true, overlays: 0, dropped: ['overlays'] });
  });

  it('wants nothing it was not asked for', () => {
    expect(planTerrainTextures(16, { base: 5, solarShadow: 0, overlays: 0 }))
      .toEqual({ units: 16, solarShadow: false, overlays: 0, overlayCapacity: 10, used: 5, headroom: 11, dropped: [] });
  });
});

describe('linkedSamplerUnits (#428)', () => {
  const SAMPLER_2D = 0x8b5e, SAMPLER_2D_ARRAY = 0x8dc1, SAMPLER_2D_SHADOW = 0x8b62, FLOAT_VEC3 = 0x8b51;
  const fakeGl = (uniforms: { name: string; size: number; type: number }[], linked = true): SamplerQueryContext => ({
    LINK_STATUS: 0x8b82, ACTIVE_UNIFORMS: 0x8b86,
    getProgramParameter: (_p, pname) => (pname === 0x8b82 ? linked : uniforms.length),
    getActiveUniform: (_p, i) => uniforms[i] ?? null,
  });
  const program = {} as WebGLProgram;

  it('counts every active sampler element, arrays one per element', () => {
    const gl = fakeGl([
      { name: 'map', size: 1, type: SAMPLER_2D },
      { name: 'layerMaps[0]', size: 3, type: SAMPLER_2D },
      { name: 'cubePages', size: 1, type: SAMPLER_2D_ARRAY },
      { name: 'directionalShadowMap[0]', size: 1, type: SAMPLER_2D_SHADOW },
      { name: 'uSsSun', size: 1, type: FLOAT_VEC3 },
    ]);
    expect(linkedSamplerUnits(gl, program)).toEqual({ units: 6, names: ['map', 'layerMaps×3', 'cubePages', 'directionalShadowMap[0]'] });
  });

  it('answers nothing for a program that has not linked', () => {
    expect(linkedSamplerUnits(fakeGl([{ name: 'map', size: 1, type: SAMPLER_2D }], false), program)).toBeNull();
  });
});

describe('materialTextureUnits (#428)', () => {
  it('counts the maps a material sets, not its vertex displacement', async () => {
    const THREE = await import('three');
    const t = () => new THREE.Texture();
    expect(materialTextureUnits(new THREE.MeshStandardMaterial())).toBe(0);
    expect(materialTextureUnits(new THREE.MeshStandardMaterial({ map: t(), normalMap: t(), displacementMap: t() }))).toBe(2);
    expect(materialTextureUnits(new THREE.MeshStandardMaterial({ map: t(), roughnessMap: t(), metalnessMap: t(), emissiveMap: t(), aoMap: t() }))).toBe(5);
  });
});
