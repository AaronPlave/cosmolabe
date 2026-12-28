import * as THREE from 'three';

/**
 * The one scene-linear → display-linear response (#212).
 *
 * Scene-linear unit: today's material unit. A white Lambertian surface at normal
 * incidence, lit by the Sun DirectionalLight of intensity 2, reads 2/π. Solar,
 * sky and star radiances are converted into that unit before they get here.
 *
 * Every lit pass draws `light × exposure` into the scene buffer, linear. The
 * response, the sRGB encoding and the dither run once per pixel when the buffer
 * is shown (`SceneBuffer.present`). A material that must show a given colour
 * whatever the exposure, a photograph for example, writes the inverse of the
 * response instead. Annotations drawn after that step need neither.
 */
export const DISPLAY_RESPONSE_NAME = 'peak-shoulder-0.8';
/** Peak channel up to which the response is the identity. */
export const DISPLAY_KNEE = 0.8;
/** How fast light above the knee eases toward white, per unit of compressed peak. */
export const DISPLAY_DESATURATION = 0.15;
/** Dither amplitude in 8-bit sRGB levels: below half a level, so a constant colour spans at most two levels. */
export const DISPLAY_DITHER_LEVELS = 0.49;

/** Brightest light the inverse asks for: enough for white, small enough not to flood a blended or antialiased edge. */
export const DISPLAY_INVERSE_PEAK = 24;
const INVERSE_TOP = 1 - (1 - DISPLAY_KNEE) ** 2 / (DISPLAY_INVERSE_PEAK + 1 - 2 * DISPLAY_KNEE);

/** CPU twin of `cosmolabeDisplayResponse`. Input is exposed scene-linear RGB. */
export function displayResponse(rgb: readonly number[]): [number, number, number] {
  const peak = Math.max(rgb[0], rgb[1], rgb[2]);
  if (peak <= DISPLAY_KNEE) return [0, 1, 2].map(i => Math.max(0, rgb[i])) as [number, number, number];
  const shoulder = 1 - DISPLAY_KNEE;
  const shown = 1 - shoulder * shoulder / (peak + 1 - 2 * DISPLAY_KNEE);
  const white = 1 - 1 / (DISPLAY_DESATURATION * (peak - shown) + 1);
  return [0, 1, 2].map(i => { const s = rgb[i] * shown / peak; return Math.max(0, s + (shown - s) * white); }) as [number, number, number];
}

/** CPU twin of `cosmolabeDisplayInverse`. */
export function displayInverse(shown: readonly number[]): [number, number, number] {
  const level = Math.max(shown[0], shown[1], shown[2]);
  if (level <= DISPLAY_KNEE) return [shown[0], shown[1], shown[2]];
  const top = Math.min(level, INVERSE_TOP);
  const peak = 2 * DISPLAY_KNEE - 1 + (1 - DISPLAY_KNEE) ** 2 / (1 - top);
  const white = 1 - 1 / (DISPLAY_DESATURATION * (peak - top) + 1);
  return [0, 1, 2].map(i => (shown[i] * top / level - top * white) * peak / (top * (1 - white)) - (shown[i] <= 1e-5 ? 0.02 * peak : 0)) as [number, number, number];
}

/** CPU twin of `cosmolabeDitherPattern`: static, in [-0.5, 0.5), for the pixel with these integer coordinates. */
export function displayDitherPattern(x: number, y: number): number {
  const fract = (v: number) => v - Math.floor(v);
  return fract(52.9829189 * fract((x + 0.5) * 0.06711056 + (y + 0.5) * 0.00583715)) - 0.5;
}

/**
 * What the scene buffer's pixels hold (see `SceneBufferInfo.storage`). `light`
 * is the normal case. `display` is for devices that cannot draw to a half-float
 * target: eight bits have no room for light above 1, nor for the negative
 * channels the inverse needs, so a pass stores what will be shown.
 */
export type DisplayStorage = 'light' | 'display';

const STORAGE_CHUNK = 'cosmolabe_display_storage', STORE_DISPLAY = '#define COSMOLABE_STORE_DISPLAY\n';
const chunks = THREE.ShaderChunk as unknown as Record<string, string>;
chunks[STORAGE_CHUNK] ??= '';

/** Set what programs compiled from now on store. Constant for the life of a renderer that has drawn. */
export function setDisplayStorage(storage: DisplayStorage): void {
  const define = storage === 'display' ? STORE_DISPLAY : '';
  if (chunks[STORAGE_CHUNK] === define) return;
  chunks[STORAGE_CHUNK] = define;
  // Three puts this chunk before the shader without resolving includes in it.
  chunks.tonemapping_pars_fragment = define + chunks.tonemapping_pars_fragment.replace(STORE_DISPLAY, '');
}

/**
 * `cosmolabeDisplayResponse(rgb)` and its inverse alone: for glare and bloom,
 * which add light in display space, and for materials that show a given colour.
 */
export const DISPLAY_RESPONSE_GLSL = /* glsl */ `
#ifndef COSMOLABE_DISPLAY_RESPONSE
#define COSMOLABE_DISPLAY_RESPONSE
#include <${STORAGE_CHUNK}>
vec3 cosmolabeDisplayResponse(vec3 color) {
  float peak = max(color.r, max(color.g, color.b));
  if (peak <= ${DISPLAY_KNEE}) return max(color, vec3(0.0));
  float shown = 1.0 - ${(1 - DISPLAY_KNEE).toFixed(1)} * ${(1 - DISPLAY_KNEE).toFixed(1)} / (peak + 1.0 - 2.0 * ${DISPLAY_KNEE});
  float white = 1.0 - 1.0 / (${DISPLAY_DESATURATION} * (peak - shown) + 1.0);
  return max(mix(color * (shown / peak), vec3(shown), white), vec3(0.0));
}
// The light that is shown as \`shown\`. Channels far below a bright peak come out negative; the
// response takes them back. The peak stops at ${DISPLAY_INVERSE_PEAK}, which is shown a fifth of a level below white.
vec3 cosmolabeDisplayInverse(vec3 shown) {
  #ifdef COSMOLABE_STORE_DISPLAY
  return shown;
  #else
  float level = max(shown.r, max(shown.g, shown.b));
  if (level <= ${DISPLAY_KNEE}) return shown;
  float top = min(level, ${INVERSE_TOP.toFixed(8)});
  float peak = 2.0 * ${DISPLAY_KNEE} - 1.0 + ${((1 - DISPLAY_KNEE) ** 2).toFixed(4)} / (1.0 - top);
  float white = 1.0 - 1.0 / (${DISPLAY_DESATURATION} * (peak - top) + 1.0);
  vec3 light = (shown * (top / level) - top * white) * (peak / (top * (1.0 - white)));
  // A half float holds the large negative value of a black channel too coarsely to return exactly to 0; go below it.
  return light - 0.02 * peak * vec3(lessThanEqual(shown, vec3(1e-5)));
  #endif
}
// Exposed light as the scene buffer stores it, and a stored value as it is shown.
vec3 cosmolabeStoreLight(vec3 light) {
  #ifdef COSMOLABE_STORE_DISPLAY
  return cosmolabeDisplayResponse(light);
  #else
  return light;
  #endif
}
vec3 cosmolabeShown(vec3 stored) {
  #ifdef COSMOLABE_STORE_DISPLAY
  return clamp(stored, 0.0, 1.0);
  #else
  return cosmolabeDisplayResponse(stored);
  #endif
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
 * `cosmolabeDisplay(rgb)`: response, sRGB encoding, dither: what the canvas
 * stores. The dither never reaches past black or white, so both stay as they
 * are and nothing goes negative.
 */
export const DISPLAY_FINAL_GLSL = /* glsl */ `
${DISPLAY_RESPONSE_GLSL}
float cosmolabeDitherPattern() {
  return fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) - 0.5;
}
vec3 cosmolabeDisplay(vec3 color) {
  vec3 code = sRGBTransferOETF(vec4(cosmolabeShown(color), 1.0)).rgb;
  #ifdef COSMOLABE_STORE_DISPLAY
  return code; // Eight bits already; dither would only add noise.
  #endif
  return code + cosmolabeDitherPattern() * min(vec3(${(2 * DISPLAY_DITHER_LEVELS / 255).toFixed(8)}), 2.0 * min(code, 1.0 - code));
}
`;

/**
 * `cosmolabeBlendAsShown(shown, alpha)`: a translucent layer that looks as if it
 * were blended in the sRGB values on screen, as ring opacities and drape
 * opacities were authored, although the scene buffer blends light. Returns light
 * premultiplied for (ONE, ONE_MINUS_SRC_ALPHA). Exact over black and over
 * mid-grey, close between them.
 */
export const DISPLAY_BLEND_GLSL = /* glsl */ `
${DISPLAY_RESPONSE_GLSL}
vec4 cosmolabeBlendAsShown(vec3 shown, float alpha) {
  vec3 code = sRGBTransferOETF(vec4(max(shown, vec3(0.0)), 1.0)).rgb * alpha;
  vec3 overBlack = sRGBTransferEOTF(vec4(code, 1.0)).rgb;
  vec3 overGrey = sRGBTransferEOTF(vec4(code + (1.0 - alpha) * 0.5, 1.0)).rgb;
  float through = dot(overGrey - overBlack, vec3(1.0 / 3.0 / 0.21404114));
  return vec4(cosmolabeDisplayInverse(overBlack), 1.0 - clamp(through, 0.0, 1.0));
}
`;

/**
 * `cosmolabeBlendOverScene(shown, alpha)`: the same for a drape drawn as its own
 * pass, exact over any background, because it reads the light already in the
 * scene buffer (`readBackdrop` sets the uniforms before the pass). Outside a
 * scene buffer it falls back to `cosmolabeBlendAsShown`.
 */
export const DISPLAY_BACKDROP_GLSL = /* glsl */ `
${DISPLAY_BLEND_GLSL}
uniform highp sampler2D sceneBackdrop;
uniform float sceneBackdropRead;
vec4 cosmolabeBlendOverScene(vec3 shown, float alpha) {
  if (sceneBackdropRead < 0.5) return cosmolabeBlendAsShown(shown, alpha);
  vec3 under = texelFetch(sceneBackdrop, ivec2(gl_FragCoord.xy), 0).rgb;
  vec3 code = alpha * sRGBTransferOETF(vec4(max(shown, vec3(0.0)), 1.0)).rgb
    + (1.0 - alpha) * sRGBTransferOETF(vec4(cosmolabeShown(under), 1.0)).rgb;
  // Still a blend, so the samples of an edge pixel keep their own background. Very bright light
  // is let through less: the difference of two large values would round visibly.
  vec3 size = abs(under);
  float through = (1.0 - alpha) / max(1.0, max(size.r, max(size.g, size.b)));
  vec3 stored = cosmolabeDisplayInverse(sRGBTransferEOTF(vec4(code, 1.0)).rgb);
  #ifdef COSMOLABE_STORE_DISPLAY
  // Eight bits hold no negative difference.
  vec3 most = stored / max(under, vec3(1e-4));
  through = min(through, min(most.r, min(most.g, most.b)));
  #endif
  return vec4(stored - through * under, 1.0 - through);
}
`;

/**
 * Photographs shown as-is (display-linear, no exposure) with scene light on top.
 * The photograph alone is shown untouched; light added to it goes through the
 * same shoulder, starting from the photograph's level.
 */
const DISPLAY_OVER_GLSL = /* glsl */ `
${DISPLAY_RESPONSE_GLSL}
vec3 cosmolabeSceneOver(vec3 asIs, vec3 light) {
  if (max(asIs.r, max(asIs.g, asIs.b)) <= 0.0) return cosmolabeStoreLight(light);
  light = max(light, vec3(0.0));
  return cosmolabeDisplayInverse(asIs + cosmolabeDisplayResponse(asIs + light) - cosmolabeDisplayResponse(asIs));
}
`;

const CUSTOM_HOOK = 'vec3 CustomToneMapping( vec3 color ) { return color; }';

/**
 * Put the scene exposure behind `THREE.CustomToneMapping` for this Three.js
 * module: a factor on a material's summed light, and no curve. Three applies it
 * when drawing to the scene buffer or the canvas, never to other targets, and
 * skips materials with `toneMapped: false`. Idempotent. The chunk is
 * module-global, so a host that shares this Three.js copy and uses
 * `CustomToneMapping` itself gets the factor too.
 */
export function installSceneExposure(): void {
  const chunk = THREE.ShaderChunk.tonemapping_pars_fragment;
  if (chunk.includes('cosmolabeSceneOver(')) return;
  if (!chunk.includes(CUSTOM_HOOK)) {
    throw new Error('Scene exposure: Three.js CustomToneMapping hook changed or is already in use.');
  }
  THREE.ShaderChunk.tonemapping_pars_fragment = chunk.replace(CUSTOM_HOOK,
    `${DISPLAY_OVER_GLSL.replace(`#include <${STORAGE_CHUNK}>`, '')}\nvec3 CustomToneMapping( vec3 color ) { return cosmolabeStoreLight( color * toneMappingExposure ); }`);
}

/** Make this renderer's materials write light × `multiplier` (1 = normalized) into the scene buffer. */
export function applySceneExposure(renderer: THREE.WebGLRenderer, multiplier = 1): void {
  installSceneExposure();
  renderer.toneMapping = THREE.CustomToneMapping;
  renderer.toneMappingExposure = multiplier;
}

/**
 * Make a material that shows a photograph as-is keep its colours: skip the
 * exposure, and write the inverse of the response into the scene buffer.
 */
export function showAsIs(material: THREE.Material): void {
  if (material.userData.cosmolabeAsIs) return;
  material.userData.cosmolabeAsIs = true;
  material.toneMapped = false;
  const compile = material.onBeforeCompile.bind(material);
  const key = material.customProgramCacheKey.bind(material);
  material.onBeforeCompile = (shader, renderer) => {
    compile(shader, renderer);
    if (!shader.fragmentShader.includes('#include <colorspace_fragment>')) throw new Error('As-is display: Three.js colorspace_fragment hook changed.');
    shader.fragmentShader = DISPLAY_RESPONSE_GLSL + shader.fragmentShader.replace('#include <colorspace_fragment>',
      'gl_FragColor.rgb = cosmolabeDisplayInverse(gl_FragColor.rgb);\n#include <colorspace_fragment>');
  };
  material.customProgramCacheKey = () => `${key()}:as-is`;
}
