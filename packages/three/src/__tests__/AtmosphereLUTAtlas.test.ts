import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  AERIAL_PERSPECTIVE_FRAG_PARS, ATMOSPHERE_INCIDENT_LIGHT_GLSL, aerialPerspectiveCacheKey, aerialPerspectiveTextureUnits,
  atmosphereLUTAtlasCacheKey, injectAerialPerspectiveIntoShader, injectAtmosphericLightingIntoShader, makeAerialPerspectiveUniforms,
} from '../AerialPerspective.js';
import { ATLAS_TABLES, atlasUvRect, atmosphereLUTAtlasLayout } from '../AtmosphereLUTAtlas.js';
import { getAtmospherePreset } from '../AtmosphereMesh.js';
import { normalizeAtmosphere } from '../AtmosphereModel.js';
import { SKY_IRRADIANCE_LUT_HEIGHT, SKY_IRRADIANCE_LUT_TILES, SKY_IRRADIANCE_LUT_WIDTH } from '../SkyIrradianceLUT.js';

/** The production tables: transmittance 256×64, multiple scattering 32×32, sky irradiance 6 tiles of 64×16. */
const SIZES = {
  transmittance: { width: 256, height: 64 },
  multiScatter: { width: 32, height: 32 },
  skyIrradiance: { width: SKY_IRRADIANCE_LUT_WIDTH * SKY_IRRADIANCE_LUT_TILES, height: SKY_IRRADIANCE_LUT_HEIGHT },
};

/**
 * Active lines of GLSL with a given set of defines: enough of the preprocessor for the injected
 * atmosphere chunks (#ifdef, #ifndef, #else, #endif, #define). Anything else conditional throws.
 */
function preprocess(source: string, defines: string[] = []): string {
  const defined = new Set(defines), stack: { active: boolean; taken: boolean }[] = [], out: string[] = [];
  const active = () => stack.every(s => s.active);
  for (const line of source.split('\n')) {
    const d = line.trim().match(/^#\s*(\w+)\s*(\w+)?/);
    if (!d) { if (active()) out.push(line); continue; }
    const [, directive, name] = d;
    if (directive === 'ifdef' || directive === 'ifndef') {
      const on = defined.has(name!) === (directive === 'ifdef');
      stack.push({ active: on, taken: on });
    } else if (directive === 'else') {
      const top = stack.at(-1)!;
      top.active = !top.taken;
    } else if (directive === 'endif') {
      stack.pop();
    } else if (directive === 'define') {
      if (active()) defined.add(name!);
    } else if (directive === 'if' || directive === 'elif') {
      throw new Error(`unsupported directive: ${line}`);
    } else if (active()) {
      out.push(line);
    }
  }
  expect(stack).toHaveLength(0);
  return out.join('\n');
}

const samplers = (glsl: string) => [...glsl.matchAll(/uniform\s+sampler2D\s+(\w+)/g)].map(m => m[1]).sort();
const TABLES = ['uAPMultiScatterLUT', 'uAPSkyIrradianceLUT', 'uAtmTransmittanceLUT'];

function stockShader() {
  return {
    vertexShader: THREE.ShaderLib.standard.vertexShader,
    fragmentShader: THREE.ShaderLib.standard.fragmentShader,
    uniforms: {} as Record<string, unknown>,
  };
}

function apUniforms(withAtlas: boolean) {
  const u = makeAerialPerspectiveUniforms(normalizeAtmosphere(getAtmospherePreset('Mars')!), 3389.5, 1, new THREE.Texture());
  u.uAPMultiScatterLUT.value = new THREE.Texture();
  u.uAPSkyIrradianceLUT.value = new THREE.Texture();
  if (withAtlas) u.uAtmAtlas.value = new THREE.Texture();
  return u as unknown as Record<string, { value: unknown }>;
}

describe('atmosphere LUT atlas layout (#428)', () => {
  const layout = atmosphereLUTAtlasLayout(SIZES);

  it('packs the production tables into 384×80 at their own resolutions', () => {
    expect([layout.width, layout.height]).toEqual([384, 80]);
    expect(layout.transmittance).toEqual({ x: 0, y: 0, width: 256, height: 64 });
    expect(layout.multiScatter).toEqual({ x: 256, y: 0, width: 32, height: 32 });
    expect(layout.skyIrradiance).toEqual({ x: 0, y: 64, width: 384, height: 16 });
  });

  it('keeps every table inside the atlas, on whole texels, without overlap', () => {
    const rects = ATLAS_TABLES.map(t => layout[t]);
    for (const r of rects) {
      expect(r.x >= 0 && r.y >= 0 && r.x + r.width <= layout.width && r.y + r.height <= layout.height).toBe(true);
      for (const v of [r.x, r.y, r.width, r.height]) expect(Number.isInteger(v)).toBe(true);
    }
    for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i], b = rects[j];
      const apart = a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
      expect(apart).toBe(true);
    }
  });

  it('follows the source sizes, not constants', () => {
    const other = atmosphereLUTAtlasLayout({ transmittance: { width: 64, height: 16 }, multiScatter: { width: 8, height: 40 },
      skyIrradiance: { width: 30, height: 5 } });
    expect([other.width, other.height]).toEqual([72, 45]);
    expect(other.multiScatter).toEqual({ x: 64, y: 0, width: 8, height: 40 });
    expect(other.skyIrradiance).toEqual({ x: 0, y: 40, width: 30, height: 5 });
    expect(() => atmosphereLUTAtlasLayout({ ...SIZES, multiScatter: { width: 0, height: 32 } })).toThrow('multiScatter');
  });

  it('gives each rect in atlas UV; a source texel centre lands on the matching atlas texel centre', () => {
    const uv = atlasUvRect(layout.skyIrradiance, layout);
    expect(uv.toArray()).toEqual([0, 64 / 80, 1, 16 / 80]);
    const t = atlasUvRect(layout.multiScatter, layout);
    expect(t.toArray()).toEqual([256 / 384, 0, 32 / 384, 32 / 80]);
    // Source texel (5, 7) of the multiple-scattering table → atlas texel (261, 7).
    const u = t.x + (5.5 / 32) * t.z, v = t.y + (7.5 / 32) * t.w;
    expect(u * 384).toBeCloseTo(261.5, 10);
    expect(v * 80).toBeCloseTo(7.5, 10);
  });
});

describe('aerial perspective samples the atmosphere atlas (#428)', () => {
  it('declares one table sampler under the atlas define and the three tables without it', () => {
    expect(samplers(preprocess(AERIAL_PERSPECTIVE_FRAG_PARS, ['COSMOLABE_NO_RING_MAP']))).toEqual(TABLES);
    expect(samplers(preprocess(AERIAL_PERSPECTIVE_FRAG_PARS, ['COSMOLABE_NO_RING_MAP', 'COSMOLABE_ATM_ATLAS']))).toEqual(['uAtmAtlas']);
    expect(samplers(preprocess(AERIAL_PERSPECTIVE_FRAG_PARS, ['COSMOLABE_ATM_ATLAS']))).toEqual(['uAtmAtlas', 'uRingMap']);
    // Models: incident light only, no multiple-scattering table either way.
    expect(samplers(preprocess(ATMOSPHERE_INCIDENT_LIGHT_GLSL))).toEqual(['uAPSkyIrradianceLUT', 'uAtmTransmittanceLUT']);
    expect(samplers(preprocess(ATMOSPHERE_INCIDENT_LIGHT_GLSL, ['COSMOLABE_ATM_ATLAS']))).toEqual(['uAtmAtlas']);
  });

  it('routes every table lookup through the atlas rect, and nothing references a separate table', () => {
    const atlas = preprocess(AERIAL_PERSPECTIVE_FRAG_PARS, ['COSMOLABE_NO_RING_MAP', 'COSMOLABE_ATM_ATLAS']);
    for (const name of TABLES) expect(atlas).not.toContain(name);
    expect(atlas).toContain('texture2D(uAtmAtlas, atmAtlasUv(uAtmAtlasTransmittance, vec2(');
    expect(atlas).toContain('texture2D(uAtmAtlas, atmAtlasUv(uAtmAtlasMultiScatter, uv))');
    expect(atlas).toContain('skyIrradianceSH(uAtmAtlas, uv, local)');
    expect(atlas.match(/texture2D\(lut, atmAtlasUv\(rect, t[^)]*\)\)/g)).toHaveLength(SKY_IRRADIANCE_LUT_TILES);
    expect(atlas).toMatch(/clamp\(uv, 0\.5 \/ n, 1\.0 - 0\.5 \/ n\)/);
    // Every texture2D's sampler is the atlas (or skyIrradianceSH's parameter, given the atlas).
    const used = new Set([...atlas.matchAll(/texture2D\(\s*(\w+)/g)].map(m => m[1]));
    expect([...used].sort()).toEqual(['lut', 'uAtmAtlas']);
  });

  it('leaves the legacy lookups exactly as they were', () => {
    const legacy = preprocess(AERIAL_PERSPECTIVE_FRAG_PARS, ['COSMOLABE_NO_RING_MAP']);
    expect(legacy).not.toContain('uAtmAtlas');
    expect(legacy).not.toContain('atmAtlasUv');
    expect(legacy).toContain('texture2D(uAtmTransmittanceLUT, vec2(\n    atmSunUFromMu(mu, radius), sqrt(altitude))).rgb;');
    expect(legacy).toContain('return texture2D(uAPMultiScatterLUT, uv).rgb;');
    expect(legacy).toContain('return skyIrradianceSH(uAPSkyIrradianceLUT, uv, local)');
    expect(legacy).toContain('vec3 k0 = texture2D(lut, t).rgb, ky = texture2D(lut, t + tileStep).rgb');
  });

  it('chooses the variant per injection from the uniforms, and keys the program by it', () => {
    const legacy = stockShader(), atlas = stockShader();
    const lu = apUniforms(false), au = apUniforms(true);
    injectAerialPerspectiveIntoShader(legacy, lu);
    injectAerialPerspectiveIntoShader(atlas, au);
    expect(legacy.fragmentShader).not.toContain('#define COSMOLABE_ATM_ATLAS');
    expect(atlas.fragmentShader.startsWith('#define COSMOLABE_NO_RING_MAP\n#define COSMOLABE_ATM_ATLAS\n')).toBe(true);
    const prefix = (s: string) => s.slice(0, s.indexOf('#define STANDARD'));
    expect(samplers(preprocess(prefix(legacy.fragmentShader)))).toEqual(TABLES);
    expect(samplers(preprocess(prefix(atlas.fragmentShader)))).toEqual(['uAtmAtlas']);
    for (const name of ['uAtmAtlas', 'uAtmAtlasSize', 'uAtmAtlasTransmittance', 'uAtmAtlasMultiScatter', 'uAtmAtlasSkyIrradiance']) {
      expect(atlas.uniforms[name]).toBe(au[name]);
    }
    expect(aerialPerspectiveCacheKey(lu)).toBe('');
    expect(aerialPerspectiveCacheKey(au)).toBe('_atlas');
    const ring = { uRingMap: { value: new THREE.Texture() } };
    expect(aerialPerspectiveCacheKey({ ...au, ...ring })).toBe('_ring_atlas');
    expect(new Set([{}, ring, au, { ...au, ...ring }].map(aerialPerspectiveCacheKey)).size).toBe(4);
    expect(atmosphereLUTAtlasCacheKey(au)).toBe('_atlas');
    expect(atmosphereLUTAtlasCacheKey(lu)).toBe('');
    expect(aerialPerspectiveTextureUnits(lu)).toBe(3);
    expect(aerialPerspectiveTextureUnits(au)).toBe(1);
    expect(aerialPerspectiveTextureUnits({ ...au, ...ring })).toBe(2);
  });

  it('gives models the atlas variant too, with the atlas uniforms', () => {
    const legacy = stockShader(), atlas = stockShader();
    const au = apUniforms(true);
    injectAtmosphericLightingIntoShader(legacy, apUniforms(false), true);
    injectAtmosphericLightingIntoShader(atlas, au, true);
    expect(legacy.fragmentShader.startsWith('#define AP_MODEL_RECEIVER\n#define COSMOLABE_TERRAIN_VISIBILITY_DIRECT\n')).toBe(true);
    expect(atlas.fragmentShader.startsWith('#define AP_MODEL_RECEIVER\n#define COSMOLABE_TERRAIN_VISIBILITY_DIRECT\n#define COSMOLABE_NO_RING_MAP\n#define COSMOLABE_ATM_ATLAS\n')).toBe(true);
    expect(atlas.uniforms.uAtmAtlas).toBe(au.uAtmAtlas);
    expect(atlas.uniforms.uAtmAtlasSkyIrradiance).toBe(au.uAtmAtlasSkyIrradiance);
    const prefix = (s: string) => s.slice(0, s.indexOf('#define STANDARD'));
    expect(samplers(preprocess(prefix(atlas.fragmentShader)))).toEqual(['uAtmAtlas']);
    expect(samplers(preprocess(prefix(legacy.fragmentShader)))).toEqual(TABLES);
  });

  it('defaults to the legacy tables until an atlas is bound', () => {
    const u = makeAerialPerspectiveUniforms(normalizeAtmosphere(getAtmospherePreset('Earth')!), 6378.1, 1, null);
    expect(u.uAtmAtlas.value).toBeNull();
    expect(u.uAtmAtlasSize.value.toArray()).toEqual([0, 0]);
    expect(aerialPerspectiveCacheKey(u as unknown as Record<string, { value: unknown }>)).toBe('');
  });
});
