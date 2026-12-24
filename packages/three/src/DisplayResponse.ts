import * as THREE from 'three';

/**
 * The one scene-linear → display-linear response (#212).
 *
 * Scene-linear unit: today's material unit. A white Lambertian surface at normal
 * incidence, lit by the Sun DirectionalLight of intensity 2, reads 2/π. Solar,
 * sky and star radiances are converted into that unit before they get here.
 *
 * It is installed as Three's `CustomToneMapping`, so it runs once per fragment,
 * after a material has summed all its light, and only when drawing to the canvas:
 * bloom sources, LUTs and other render targets stay linear. Materials that are
 * annotations or photographs set `toneMapped: false` and skip it.
 */
export const DISPLAY_RESPONSE_NAME = 'peak-shoulder-0.8';
/** Peak channel up to which the response is the identity. */
export const DISPLAY_KNEE = 0.8;
/** How fast light above the knee eases toward white, per unit of compressed peak. */
export const DISPLAY_DESATURATION = 0.15;
/** Dither amplitude in 8-bit sRGB levels: below half a level, so a constant colour spans at most two levels. */
export const DISPLAY_DITHER_LEVELS = 0.49;

/** CPU twin of `cosmolabeDisplayResponse`. Input is exposed scene-linear RGB. */
export function displayResponse(rgb: readonly number[]): [number, number, number] {
  const c = [0, 1, 2].map(i => Math.max(0, rgb[i])) as [number, number, number];
  const peak = Math.max(...c);
  if (peak <= DISPLAY_KNEE) return c;
  const shoulder = 1 - DISPLAY_KNEE;
  const shown = 1 - shoulder * shoulder / (peak + 1 - 2 * DISPLAY_KNEE);
  const white = 1 - 1 / (DISPLAY_DESATURATION * (peak - shown) + 1);
  return c.map(v => { const s = v * shown / peak; return s + (shown - s) * white; }) as [number, number, number];
}

/** CPU twin of `cosmolabeDitherPattern`: static, in [-0.5, 0.5), for the pixel with these integer coordinates. */
export function displayDitherPattern(x: number, y: number): number {
  const fract = (v: number) => v - Math.floor(v);
  return fract(52.9829189 * fract((x + 0.5) * 0.06711056 + (y + 0.5) * 0.00583715)) - 0.5;
}

/**
 * `cosmolabeDisplayResponse(rgb)` alone, for passes that blend additively in
 * display space (glare, bloom, stars) and therefore do not dither.
 */
export const DISPLAY_RESPONSE_GLSL = /* glsl */ `
#ifndef COSMOLABE_DISPLAY_RESPONSE
#define COSMOLABE_DISPLAY_RESPONSE
vec3 cosmolabeDisplayResponse(vec3 color) {
  color = max(color, vec3(0.0));
  float peak = max(color.r, max(color.g, color.b));
  if (peak <= ${DISPLAY_KNEE}) return color;
  float shown = 1.0 - ${(1 - DISPLAY_KNEE).toFixed(1)} * ${(1 - DISPLAY_KNEE).toFixed(1)} / (peak + 1.0 - 2.0 * ${DISPLAY_KNEE});
  float white = 1.0 - 1.0 / (${DISPLAY_DESATURATION} * (peak - shown) + 1.0);
  return mix(color * (shown / peak), vec3(shown), white);
}
#endif
`;

/** Scene-linear light at which the Sun disk reaches half of its peak. */
export const SOLAR_DISK_HALF_LIGHT = 2;
/** Peak display value of the disk: headroom for the glare and additive trails drawn over it. */
export const SOLAR_DISK_PEAK = 0.94;

/**
 * CPU twin of `cosmolabeSolarDiskResponse`: the Sun's photosphere only (resolved
 * disk and unresolved core). It is always far above display white, so the shared
 * response would ease a low, reddened Sun to white. This softer curve works on
 * each channel separately and keeps the reddening visible. It is the curve the
 * Sun and sky both had before #212, in today's unit. A display choice:
 * separate channels shift hue, so the shown colour is not a measurement.
 */
export function solarDiskResponse(rgb: readonly number[]): [number, number, number] {
  return [0, 1, 2].map(i => { const c = Math.max(0, rgb[i]); return SOLAR_DISK_PEAK * c / (c + SOLAR_DISK_HALF_LIGHT); }) as [number, number, number];
}

export const SOLAR_DISK_RESPONSE_GLSL = /* glsl */ `
vec3 cosmolabeSolarDiskResponse(vec3 color) {
  color = max(color, vec3(0.0));
  return ${SOLAR_DISK_PEAK} * color / (color + ${SOLAR_DISK_HALF_LIGHT.toFixed(1)});
}
`;

/**
 * The full material output: response, then dither. The dither is specified in
 * sRGB levels and applied here through the slope of the sRGB encoding, because
 * Three owns the encoding step that follows. Its amplitude never exceeds the
 * light it is applied to, so black stays black and nothing goes negative.
 *
 * `COSMOLABE_DITHER_SIGN` is -1 in the atmosphere shell, whose blend is
 * `src + dst * T`. Over a dithered background the total is d·T - d, so it
 * never exceeds one pass's amplitude; over undithered black it is one pass's.
 */
const DISPLAY_OUTPUT_GLSL = /* glsl */ `
${DISPLAY_RESPONSE_GLSL}
#ifndef COSMOLABE_DITHER_SIGN
#define COSMOLABE_DITHER_SIGN 1.0
#endif
float cosmolabeDitherPattern() {
  return fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) - 0.5;
}
// Add at most half an sRGB level to \`shown\`, limited by \`light\`, the part of it that may be dithered.
vec3 cosmolabeDither(vec3 shown, vec3 light) {
  vec3 slope = mix(2.2749 * pow(max(shown, vec3(1e-6)), vec3(0.583333)), vec3(0.0773994), vec3(lessThanEqual(shown, vec3(0.0031308))));
  vec3 amplitude = min(slope * ${(2 * DISPLAY_DITHER_LEVELS / 255).toFixed(8)}, 2.0 * max(light, vec3(0.0)));
  return shown + COSMOLABE_DITHER_SIGN * cosmolabeDitherPattern() * amplitude;
}
vec3 cosmolabeDisplay(vec3 color) {
  vec3 shown = cosmolabeDisplayResponse(color);
  return cosmolabeDither(shown, shown);
}
// Photographs shown as-is (display-linear, no exposure) with scene light on top. The photograph alone is
// returned untouched; light added to it goes through the same shoulder, starting from the photograph's level.
vec3 cosmolabeDisplayOver(vec3 asIs, vec3 light) {
  if (max(asIs.r, max(asIs.g, asIs.b)) <= 0.0) return cosmolabeDisplay(light);
  if (max(light.r, max(light.g, light.b)) <= 0.0) return asIs;
  vec3 added = cosmolabeDisplayResponse(asIs + max(light, vec3(0.0))) - cosmolabeDisplayResponse(asIs);
  return cosmolabeDither(asIs + added, added);
}
`;

const CUSTOM_HOOK = 'vec3 CustomToneMapping( vec3 color ) { return color; }';

/**
 * Put the shared response behind `THREE.CustomToneMapping` for this Three.js
 * module. Idempotent; `UniverseRenderer` calls it before anything compiles.
 * The chunk is module-global, so a host that shares this Three.js copy and uses
 * `CustomToneMapping` itself gets this response too.
 */
export function installDisplayResponse(): void {
  const chunk = THREE.ShaderChunk.tonemapping_pars_fragment;
  if (chunk.includes('cosmolabeDisplay(')) return;
  if (!chunk.includes(CUSTOM_HOOK)) {
    throw new Error('Display response: Three.js CustomToneMapping hook changed or is already in use.');
  }
  THREE.ShaderChunk.tonemapping_pars_fragment = chunk.replace(CUSTOM_HOOK,
    `${DISPLAY_OUTPUT_GLSL}\nvec3 CustomToneMapping( vec3 color ) { return cosmolabeDisplay( color * toneMappingExposure ); }`);
}

/** Make this renderer draw to the canvas through the shared response at `multiplier` (1 = normalized). */
export function applyDisplayResponse(renderer: THREE.WebGLRenderer, multiplier = 1): void {
  installDisplayResponse();
  renderer.toneMapping = THREE.CustomToneMapping;
  renderer.toneMappingExposure = multiplier;
}
