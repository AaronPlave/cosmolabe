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
 * is shown (`SceneBuffer.present`). A colour that must look the same whatever the
 * exposure, a photograph for example, is not light: it goes to the buffer's
 * second target (`cosmolabeAuthor`), and a pixel shows
 * `authored + response(authored + light) - response(authored)`. Annotations drawn
 * after that step need neither.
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

/** Defined ahead of every fragment shader of a context whose buffer stores `display`; see `SceneBuffer`. */
export const STORE_DISPLAY_DEFINE = '#define COSMOLABE_STORE_DISPLAY';

/** Defined, with the output and the variable themselves, by `withAuthoredOutput`. */
const AUTHORED_DEFINE = '#define COSMOLABE_AUTHORED';
/** Name of the second fragment output, for checks. */
export const AUTHORED_OUTPUT = 'cosmolabeAuthoredOut';

/**
 * Give a GLSL ES 3.00 fragment shader the second output: 0 with the first
 * output's alpha unless its code sets `cosmolabeAuthored`, so any blend that
 * covers or dims the light treats the authored colour the same. Applied to
 * every fragment shader of a scene buffer's context, because an output left
 * unwritten would be undefined. Null when the shader has no single colour
 * output to pair it with.
 */
export function withAuthoredOutput(source: string): string | null {
  if (!/^\s*#version 300 es/.test(source) || /\blocation\s*=\s*1\s*\)\s*out\b/.test(source)) return null;
  const outputs = [...source.matchAll(/^[ \t]*(layout\s*\(\s*location\s*=\s*0\s*\)\s*)?out\s+(?:(?:highp|mediump|lowp)\s+)?vec4\s+(\w+)\s*;/gm)];
  const main = /\bvoid\s+main\s*\(/g;
  if (outputs.length !== 1 || !main.test(source)) return null;
  const [declaration, layout, first] = outputs[0];
  return source
    .replace(declaration, layout ? declaration : `layout(location = 0) ${declaration.trim()}`)
    .replace(main, 'void cosmolabeMain(')
    // Extensions must stay ahead of everything else.
    .replace(/^\s*#version[^\n]*\n(?:\s*#extension[^\n]*\n)*/, head => `${head}${AUTHORED_DEFINE}
layout(location = 1) out highp vec4 ${AUTHORED_OUTPUT};
highp vec4 cosmolabeAuthored = vec4(0.0, 0.0, 0.0, -1.0);
`) + `
void main() {
  cosmolabeMain();
  ${AUTHORED_OUTPUT} = cosmolabeAuthored.a < 0.0 ? vec4(cosmolabeAuthored.rgb, ${first}.a) : cosmolabeAuthored;
}
`;
}

/** Built-in function names and reserved words that GLSL ES 3.00 adds. A 1.00 shader may use them for its own functions and variables. */
const ES3_FUNCTIONS = 'texture|textureLod|textureProj|textureGrad|textureSize|texelFetch|round|roundEven|trunc|sinh|cosh|tanh|asinh|acosh|atanh|inverse|transpose|determinant|outerProduct|modf|isnan|isinf|dFdx|dFdy|fwidth';
const ES3_WORDS = 'layout|centroid|flat|smooth|case|switch|default|uint|uvec[234]|sample|patch|filter|common|partition|active|resource|coherent|restrict|readonly|writeonly|subroutine|noperspective';

/**
 * The same shader in GLSL ES 3.00, so that it can have the second output.
 * WebGL 2 gives 1.00 shaders no extensions, so what they can say all has a 3.00
 * spelling. Both shaders of a program must be translated. Names of uniforms and
 * attributes stay, because the page looks them up; the rest is free to change.
 */
export function toGlslEs300(source: string, fragment: boolean): string {
  let code = source.replace(/^\s*#version[^\n]*\n/, '').replace(/\bgl_FragData\s*\[\s*0\s*\]/g, 'gl_FragColor');
  const rename = (words: string) => { code = code.replace(new RegExp(`\\b(${words})\\b`, 'g'), 'cosmolabe_$1'); };
  const own = [...code.matchAll(new RegExp(`\\b(?:void|bool|int|float|[bi]?vec[234]|mat[234])\\s+(${ES3_FUNCTIONS})\\s*\\(`, 'g'))].map(m => m[1]);
  if (own.length) rename([...new Set(own)].join('|'));
  const visible = new Set([...code.matchAll(/\b(?:uniform|attribute)\s+(?:(?:highp|mediump|lowp)\s+)?\w+\s+([^;]+);/g)].flatMap(m => m[1].match(/\w+/g) ?? []));
  const words = [...new Set(code.match(new RegExp(`\\b(?:${ES3_WORDS})\\b`, 'g')) ?? [])].filter(w => !visible.has(w));
  if (words.length) rename(words.join('|'));
  // Functions, not macros for `texture`: a sampler of that name is common, and hides the built-in one.
  const lookups = ([['texture2D', 'sampler2D', 'vec2', 'texture'], ['textureCube', 'samplerCube', 'vec3', 'texture'],
    ['texture2DProj', 'sampler2D', 'vec3', 'textureProj'], ['texture2DProj', 'sampler2D', 'vec4', 'textureProj']] as const)
    .filter(([name]) => new RegExp(`\\b${name}(Lod)?\\b`).test(code))
    .flatMap(([name, sampler, coordinate, now]) => [
      `highp vec4 ${name}(highp ${sampler} s, highp ${coordinate} p) { return ${now}(s, p); }`,
      fragment ? `highp vec4 ${name}(highp ${sampler} s, highp ${coordinate} p, highp float bias) { return ${now}(s, p, bias); }`
        : `highp vec4 ${name}Lod(highp ${sampler} s, highp ${coordinate} p, highp float lod) { return ${now}Lod(s, p, lod); }`]);
  return `#version 300 es
${fragment ? '#define varying in\nout highp vec4 cosmolabeColor;\n#define gl_FragColor cosmolabeColor' : '#define attribute in\n#define varying out'}
${lookups.join('\n')}
#line 1
${code}`;
}

/** CPU twin of `cosmolabeShownOver`. */
export function displayOver(authored: readonly number[], light: readonly number[]): [number, number, number] {
  const both = displayResponse(authored.map((a, i) => Math.max(0, a + light[i]))), alone = displayResponse(authored);
  return [0, 1, 2].map(i => authored[i] + both[i] - alone[i]) as [number, number, number];
}

/**
 * `cosmolabeDisplayResponse(rgb)` and its inverse alone: for glare and bloom,
 * which add light in display space, and for materials that show a given colour.
 */
export const DISPLAY_RESPONSE_GLSL = /* glsl */ `
#ifndef COSMOLABE_DISPLAY_RESPONSE
#define COSMOLABE_DISPLAY_RESPONSE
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
// What a pixel shows: an authored colour untouched, and light added to it through the
// same shoulder, starting from the authored colour's level.
vec3 cosmolabeShownOver(vec3 authored, vec3 light) {
  if (max(authored.r, max(authored.g, authored.b)) <= 0.0) return cosmolabeDisplayResponse(light);
  return authored + cosmolabeDisplayResponse(max(authored + light, vec3(0.0))) - cosmolabeDisplayResponse(authored);
}
// Give this fragment an authored colour (display-linear) with exposed light on it. Returns what gl_FragColor takes.
vec3 cosmolabeAuthor(vec3 authored, vec3 light) {
  #if defined(COSMOLABE_AUTHORED) && !defined(COSMOLABE_STORE_DISPLAY)
  cosmolabeAuthored.rgb = authored;
  return light;
  #else
  return cosmolabeShownOver(authored, light);
  #endif
}
// Paint a displayed colour over the surface this fragment has drawn so far, whose stored light is passed in.
vec3 cosmolabePaint(vec3 stored, vec3 color, float alpha) {
  #if defined(COSMOLABE_AUTHORED) && !defined(COSMOLABE_STORE_DISPLAY)
  if (max(cosmolabeAuthored.r, max(cosmolabeAuthored.g, cosmolabeAuthored.b)) > 0.0)
    return cosmolabeAuthor(mix(cosmolabeShownOver(cosmolabeAuthored.rgb, stored), color, alpha), vec3(0.0));
  #endif
  return cosmolabeDisplayInverse(mix(cosmolabeShown(stored), color, alpha));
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
vec3 cosmolabeEncode(vec3 shown) {
  vec3 code = sRGBTransferOETF(vec4(shown, 1.0)).rgb;
  #ifdef COSMOLABE_STORE_DISPLAY
  return code; // Eight bits already; dither would only add noise.
  #endif
  return code + cosmolabeDitherPattern() * min(vec3(${(2 * DISPLAY_DITHER_LEVELS / 255).toFixed(8)}), 2.0 * min(code, 1.0 - code));
}
vec3 cosmolabeDisplay(vec3 color) { return cosmolabeEncode(cosmolabeShown(color)); }
vec3 cosmolabeDisplay(vec3 authored, vec3 light) { return cosmolabeEncode(clamp(cosmolabeShownOver(authored, light), 0.0, 1.0)); }
`;

/**
 * `cosmolabeBlendOverScene(shown, alpha)`: a translucent layer drawn as its own
 * pass that looks as if it were blended in the sRGB values on screen, as ring and
 * drape opacities were authored, over authored colour and light together. It
 * reads both from the scene buffer (`readBackdrop` sets the uniforms before the
 * pass) and leaves the result as an authored colour, so haze in front still
 * dims it. For (ONE, ONE_MINUS_SRC_ALPHA). Where they cannot be read, it is exact
 * over black and over mid-grey and close between them.
 */
export const DISPLAY_BACKDROP_GLSL = /* glsl */ `
${DISPLAY_RESPONSE_GLSL}
uniform highp sampler2D sceneBackdrop;
uniform highp sampler2D sceneBackdropAuthored;
uniform float sceneBackdropRead; // 1 read; 0.5 a scene buffer without a copy to read; 0 no scene buffer
vec4 cosmolabeBlendOverScene(vec3 shown, float alpha) {
  if (alpha <= 0.0) return vec4(0.0);
  vec3 over = alpha * sRGBTransferOETF(vec4(max(shown, vec3(0.0)), 1.0)).rgb;
  if (sceneBackdropRead < 0.75) {
    vec3 overBlack = sRGBTransferEOTF(vec4(over, 1.0)).rgb;
    vec3 overGrey = sRGBTransferEOTF(vec4(over + (1.0 - alpha) * 0.5, 1.0)).rgb;
    float covered = 1.0 - clamp(dot(overGrey - overBlack, vec3(1.0 / 3.0 / 0.21404114)), 0.0, 1.0);
    return vec4(sceneBackdropRead < 0.25 ? overBlack : cosmolabeAuthor(overBlack, vec3(0.0)), covered);
  }
  vec3 light = texelFetch(sceneBackdrop, ivec2(gl_FragCoord.xy), 0).rgb;
  // Still a blend, so the samples of an edge pixel keep their own background. Very bright light
  // is let through less: the difference of two large values would round visibly.
  vec3 size = abs(light);
  float through = (1.0 - alpha) / max(1.0, max(size.r, max(size.g, size.b)));
  #if defined(COSMOLABE_AUTHORED) && !defined(COSMOLABE_STORE_DISPLAY)
  vec3 authored = texelFetch(sceneBackdropAuthored, ivec2(gl_FragCoord.xy), 0).rgb;
  vec3 code = over + (1.0 - alpha) * sRGBTransferOETF(vec4(clamp(cosmolabeShownOver(authored, light), 0.0, 1.0), 1.0)).rgb;
  vec3 result = sRGBTransferEOTF(vec4(code, 1.0)).rgb;
  // Eight bits hold no negative difference.
  vec3 most = result / max(authored, vec3(1e-4));
  float authoredThrough = min(1.0 - alpha, min(most.r, min(most.g, most.b)));
  cosmolabeAuthored = vec4(result - authoredThrough * authored, 1.0 - authoredThrough);
  return vec4(-through * light, 1.0 - through); // The pixel's light is in \`result\` now.
  #else
  vec3 code = over + (1.0 - alpha) * sRGBTransferOETF(vec4(cosmolabeShown(light), 1.0)).rgb;
  vec3 stored = cosmolabeDisplayInverse(sRGBTransferEOTF(vec4(code, 1.0)).rgb);
  #ifdef COSMOLABE_STORE_DISPLAY
  vec3 most = stored / max(light, vec3(1e-4));
  through = min(through, min(most.r, min(most.g, most.b)));
  #endif
  return vec4(stored - through * light, 1.0 - through);
  #endif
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
  if (chunk.includes('cosmolabeStoreLight(')) return;
  if (!chunk.includes(CUSTOM_HOOK)) {
    throw new Error('Scene exposure: Three.js CustomToneMapping hook changed or is already in use.');
  }
  THREE.ShaderChunk.tonemapping_pars_fragment = chunk.replace(CUSTOM_HOOK,
    `${DISPLAY_RESPONSE_GLSL}\nvec3 CustomToneMapping( vec3 color ) { return cosmolabeStoreLight( color * toneMappingExposure ); }`);
}

/** Make this renderer's materials write light × `multiplier` (1 = normalized) into the scene buffer. */
export function applySceneExposure(renderer: THREE.WebGLRenderer, multiplier = 1): void {
  installSceneExposure();
  renderer.toneMapping = THREE.CustomToneMapping;
  renderer.toneMappingExposure = multiplier;
}

/**
 * Make a material that shows a photograph as-is keep its colours: skip the
 * exposure, and draw into the scene buffer's authored target.
 */
export function showAsIs(material: THREE.Material): void {
  if (material.userData.cosmolabeAsIs) return;
  material.userData.cosmolabeAsIs = true;
  material.toneMapped = false;
  const compile = material.onBeforeCompile.bind(material);
  const key = material.customProgramCacheKey.bind(material);
  const authored = { value: 0 };
  material.onBeforeCompile = (shader, renderer) => {
    compile(shader, renderer);
    if (!shader.fragmentShader.includes('#include <colorspace_fragment>')) throw new Error('As-is display: Three.js colorspace_fragment hook changed.');
    shader.uniforms.cosmolabeToScene = authored;
    shader.fragmentShader = `uniform float cosmolabeToScene;\n${DISPLAY_RESPONSE_GLSL}` + shader.fragmentShader.replace('#include <colorspace_fragment>',
      'if (cosmolabeToScene > 0.5) gl_FragColor.rgb = cosmolabeAuthor(gl_FragColor.rgb, vec3(0.0));\n#include <colorspace_fragment>');
  };
  material.customProgramCacheKey = () => `${key()}:as-is`;
  drawsAuthoredColour(material, () => true, active => { authored.value = active ? 1 : 0; });
}

/** What a scene buffer's target offers the materials drawn into it. */
export interface AuthoredTarget { readonly owner?: { author(): boolean } | undefined }

/**
 * Ask the scene buffer for its authored target before each draw of `material`
 * for which `needed()` holds. A material that calls `cosmolabeAuthor` must do
 * this: without the target, what it authors is lost.
 */
export function drawsAuthoredColour(material: THREE.Material, needed: () => boolean, told?: (active: boolean) => void): void {
  const render = material.onBeforeRender.bind(material);
  material.onBeforeRender = (renderer, scene, camera, geometry, object, group) => {
    render(renderer, scene, camera, geometry, object, group);
    if (!needed()) return;
    const active = (renderer.getRenderTarget() as AuthoredTarget | null)?.owner?.author() ?? false;
    told?.(active);
  };
}
