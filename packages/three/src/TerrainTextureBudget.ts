/**
 * Fragment texture units of a terrain tile program (#428).
 *
 * Every sampler a terrain program declares takes one of the device's fragment texture units (16 on many GPUs, and the
 * WebGL 2 minimum): its imagery, three.js's own (dfgLUT, the Sun's shadow map, a normal map), aerial perspective and
 * the ring lookup, #205 terrain shadows, and one per imagery overlay. A program over the limit fails to link and draws
 * nothing. This module plans which optional features fit, in a fixed order, so a configuration over budget always
 * degrades the same way, visibly, instead of failing to link; and counts what a linked program really uses, so the plan
 * follows the materials as they grow instead of a hand-kept tally.
 */

/** Fragment texture units every WebGL 2 device has. */
export const WEBGL2_MIN_TEXTURE_UNITS = 16;
/** ImageOverlayPlugin composites at most this many overlays. */
export const MAX_IMAGERY_OVERLAYS = 10;

export interface TerrainTextureDemand {
  /**
   * Units the program uses with no optional feature: its imagery, three.js's samplers, aerial perspective and the ring
   * lookup. Lighting quality is out of the plan's reach, so these always stay.
   */
  base: number;
  /** Units #205 terrain shadows add (`SOLAR_SHADOW_SAMPLERS`), or 0 when they are not wanted. */
  solarShadow: number;
  /** Imagery overlays wanted, one unit each. */
  overlays: number;
}

export type TerrainTextureFeature = 'solar-shadow' | 'overlays';
/** Why a feature asked for is off: too few units left for it, or a base program alone over the device's units. */
export type TerrainTextureLimit = 'texture-units' | 'base-over-budget' | 'texture-size';

/** Texture properties of three.js's lit materials that each add a fragment sampler when set. */
const MATERIAL_MAPS = [
  'map', 'normalMap', 'bumpMap', 'emissiveMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'lightMap', 'alphaMap',
  'envMap', 'specularMap', 'clearcoatMap', 'clearcoatNormalMap', 'clearcoatRoughnessMap', 'sheenColorMap',
  'sheenRoughnessMap', 'transmissionMap', 'thicknessMap', 'iridescenceMap', 'iridescenceThicknessMap',
  'specularIntensityMap', 'specularColorMap', 'anisotropyMap', 'gradientMap', 'matcap',
] as const;

/** Fragment samplers a material's own texture properties add (its maps; `displacementMap` is sampled per vertex). */
export function materialTextureUnits(material: object): number {
  const m = material as Record<string, unknown>;
  let units = 0;
  for (const key of MATERIAL_MAPS) if ((m[key] as { isTexture?: boolean } | null | undefined)?.isTexture) units++;
  return units;
}

export interface TerrainTexturePlan {
  /** The device's fragment texture units. */
  units: number;
  /** Whether #205 terrain shadows fit (false when not wanted). */
  solarShadow: boolean;
  /** Overlays that fit: the first `overlays` of those wanted. */
  overlays: number;
  /** Overlays the program could take at most with what else fits (ImageOverlayPlugin's own cap included). */
  overlayCapacity: number;
  /** Units the planned program uses, and the units left. */
  used: number;
  headroom: number;
  /** What was wanted and does not fit, in the order it was given up. */
  dropped: TerrainTextureFeature[];
}

/**
 * What fits `units`, in a fixed order: the base program always; then terrain shadows (one feature, all or nothing);
 * then overlays, as many as are left, never more than ImageOverlayPlugin's cap. The same demand always gives the same
 * plan, and a lower limit only ever drops overlays first, then shadows.
 */
export function planTerrainTextures(units: number, demand: TerrainTextureDemand): TerrainTexturePlan {
  const limit = Math.max(0, Math.floor(units));
  const dropped: TerrainTextureFeature[] = [];
  let used = Math.max(0, demand.base);
  const solarShadow = demand.solarShadow > 0 && used + demand.solarShadow <= limit;
  if (solarShadow) used += demand.solarShadow;
  const overlayCapacity = Math.max(0, Math.min(MAX_IMAGERY_OVERLAYS, limit - used));
  const overlays = Math.min(Math.max(0, demand.overlays), overlayCapacity);
  used += overlays;
  if (overlays < demand.overlays) dropped.push('overlays');
  if (demand.solarShadow > 0 && !solarShadow) dropped.push('solar-shadow');
  return { units: limit, solarShadow, overlays, overlayCapacity, used, headroom: limit - used, dropped };
}

/** The parts of a WebGL 2 context `linkedSamplerUnits` reads. */
export interface SamplerQueryContext {
  readonly LINK_STATUS: number;
  readonly ACTIVE_UNIFORMS: number;
  getProgramParameter(program: WebGLProgram, pname: number): unknown;
  getActiveUniform(program: WebGLProgram, index: number): { name: string; size: number; type: number } | null;
}

/** GL enums of every sampler uniform type in WebGL 2 (constant across implementations). */
const SAMPLER_TYPES = new Set([
  0x8b5e, 0x8b60, 0x8b5f, 0x8dc1, 0x8b62, 0x8dc4, 0x8dc5, // SAMPLER_2D, _CUBE, _3D, _2D_ARRAY, _2D_SHADOW, _2D_ARRAY_SHADOW, _CUBE_SHADOW
  0x8dca, 0x8dcb, 0x8dcc, 0x8dcf, // INT_SAMPLER_2D, _3D, _CUBE, _2D_ARRAY
  0x8dd2, 0x8dd3, 0x8dd4, 0x8dd7, // UNSIGNED_INT_SAMPLER_2D, _3D, _CUBE, _2D_ARRAY
]);

/**
 * Texture units a linked program uses: its active sampler uniforms, an array counting one per element. Null when the
 * program is not (yet) linked. Active uniforms do not say which stage samples them; terrain programs sample in the
 * fragment stage, whose limit is the binding one.
 */
export function linkedSamplerUnits(gl: SamplerQueryContext, program: WebGLProgram): { units: number; names: string[] } | null {
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
  const count = Number(gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS)) || 0;
  let units = 0;
  const names: string[] = [];
  for (let i = 0; i < count; i++) {
    const u = gl.getActiveUniform(program, i);
    if (!u || !SAMPLER_TYPES.has(u.type)) continue;
    units += u.size;
    names.push(u.size > 1 ? `${u.name.replace(/\[0\]$/, '')}×${u.size}` : u.name);
  }
  return { units, names };
}
