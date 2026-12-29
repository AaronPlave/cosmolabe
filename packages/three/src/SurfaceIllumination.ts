import * as THREE from 'three';

/**
 * Physical Sun illumination for streamed planetary surfaces (#204).
 *
 * Three contracts live here, all pure so they can be tested without a GPU:
 *
 * 1. **Imagery illumination provenance.** Whether a surface image is safe to
 *    relight with the simulated Sun.
 * 2. **Lighting modes.** One definition of `natural` / `shadow` / `flood`,
 *    shared by every scene that draws a surface.
 * 3. **Receiver-relative Sun geometry.** The Sun direction *at the surface
 *    being lit*, not at the scene origin, and the Sun's elevation/azimuth
 *    there, for diagnostics and screenshots.
 *
 * Terrain-cast Sun visibility is computed by SolarShadowClipmap (#205),
 * independently of slope shading and layer provenance.
 */

/**
 * What an image's pixel values mean, as far as relighting is concerned.
 *
 * - `reflectance`: approximately photometrically normalized albedo/reflectance.
 *   The simulated Sun may light it: `shade = albedo × sun × cos(incidence)`.
 * - `baked`: illumination (shading, shadows) is already in the pixels. It is
 *   displayed with its original slope shading. Current-Sun visibility can
 *   darken the photograph independently of its acquisition lighting.
 * - `unknown`: no provenance declared. This is the **legacy** path: the image
 *   is relit exactly as it was before the contract existed, and is labeled as
 *   not asserted to be physically relightable.
 * - `night`: light the surface emits, such as city lights. Added to the lit
 *   surface as emitted light, never relit and never alpha-blended over the
 *   layers beneath, and only on the night side, fading in across the terminator.
 *   A black pixel adds nothing, so the surface beneath stays visible. Only for
 *   an overlay: a base layer has nothing beneath it to emit over, and is
 *   refused (`nightImageryBaseError`).
 */
export type ImageryIllumination = 'reflectance' | 'baked' | 'night' | 'unknown';

/** Fallback while a catalog declares nothing. Keeps legacy catalogs stable. */
export const DEFAULT_IMAGERY_ILLUMINATION: ImageryIllumination = 'unknown';

export function isImageryIllumination(value: unknown): value is ImageryIllumination {
  return value === 'reflectance' || value === 'baked' || value === 'night' || value === 'unknown';
}

/**
 * A summary of the provenance of everything a surface draws, for diagnostics
 * and UI: the shared value when every contributing source agrees, `mixed` when
 * they do not. It does **not** pick a lighting path: that is decided per pixel
 * from each layer's own provenance and coverage (`imageryAsIsWeight` and
 * `injectAsIsDisplayIntoShader`), so a reflectance base under a baked overlay
 * is relit outside the overlay's footprint and shown as-is inside it. Callers
 * pass only sources that actually contribute pixels (visible, opacity above
 * zero). Empty is `unknown`. Night layers are left out: they draw nothing the
 * Sun lights, so they change neither how the day side is lit nor any gate.
 */
export type SurfaceIlluminationSummary = ImageryIllumination | 'mixed';

export function combineImageryIllumination(values: Iterable<ImageryIllumination | undefined>): SurfaceIlluminationSummary {
  let seen = 0, baked = 0, reflectance = 0;
  for (const raw of values) {
    const v = isImageryIllumination(raw) ? raw : DEFAULT_IMAGERY_ILLUMINATION;
    if (v === 'night') continue;
    seen++;
    if (v === 'baked') baked++;
    else if (v === 'reflectance') reflectance++;
  }
  if (seen === 0) return 'unknown';
  if (baked === seen) return 'baked';
  if (reflectance === seen) return 'reflectance';
  return baked === 0 && reflectance === 0 ? 'unknown' : 'mixed';
}

/** `imageryAsIsWeight` of a `night` layer: a tag for the compositors, which add it as emitted light. */
export const NIGHT_AS_IS = 2;

/**
 * Why a stack cannot draw: a `night` layer at the bottom of an imagery stack,
 * or a `night` terrain texture, has no surface beneath it to add its light to.
 * Null when the stack is drawable.
 */
export function nightImageryBaseError(
  base: { illumination?: ImageryIllumination; name?: string } | undefined,
  terrainIllumination?: ImageryIllumination,
): string | null {
  if (terrainIllumination === 'night') {
    return 'Terrain "illumination": "night" is not supported: emitted light is drawn over a surface, so declare it on an imagery overlay.';
  }
  if (base?.illumination === 'night') {
    return `The base imagery layer${base.name ? ` "${base.name}"` : ''} is declared "illumination": "night". Emitted light is drawn over the layers beneath it, and a base has none: put a day base map first and the night layer above it as an overlay.`;
  }
  return null;
}

/**
 * The per-layer weight the compositor blends with alpha. In Original,
 * photographs keep their colors. Flood also displays declared reflectance directly.
 * A `night` layer is never relit, in any mode, and returns `NIGHT_AS_IS`: the
 * compositors add it as emitted light instead of blending it.
 */
export function imageryAsIsWeight(
  illumination: ImageryIllumination | undefined,
  mode: LightingMode = 'natural',
  imageryLighting: ImageryLightingMode = 'original',
): 0 | 1 | typeof NIGHT_AS_IS {
  if (illumination === 'night') return NIGHT_AS_IS;
  if (mode === 'flood') return illumination === 'baked' || illumination === 'reflectance' ? 1 : 0;
  return illumination === 'baked' && imageryLighting === 'original' ? 1 : 0;
}

/** True only when the Sun's direct term is a physical claim for this source. */
export function isPhysicallyRelit(illumination: SurfaceIlluminationSummary, mode: LightingMode): boolean {
  return illumination === 'reflectance' && LIGHTING_MODES[mode].physical;
}

export type LightingMode = 'natural' | 'shadow' | 'flood';
export type ImageryLightingMode = 'original' | 'simulated';

export interface AirlessPhotometry {
  /** ROLO opposition amplitude and exponential rate, with phase in degrees. */
  opposition: readonly [number, number];
  phasePolynomial: readonly [number, number, number, number, number];
  maxPhaseDeg: number;
  maxDiskAngleDeg: number;
}

export function validAirlessPhotometry(model: AirlessPhotometry): boolean {
  return Array.isArray(model.opposition) && model.opposition.length === 2
    && Array.isArray(model.phasePolynomial) && model.phasePolynomial.length === 5
    && [...model.opposition, ...model.phasePolynomial, model.maxPhaseDeg, model.maxDiskAngleDeg].every(Number.isFinite)
    && model.opposition[0] >= 0 && model.opposition[1] >= 0
    && model.opposition[0] + model.phasePolynomial[0] > 0
    && model.maxPhaseDeg > 0 && model.maxPhaseDeg <= 180
    && model.maxDiskAngleDeg > 0 && model.maxDiskAngleDeg < 90;
}

/** Use the normalized disk and phase response on direct diffuse light. */
export function injectAirlessPhotometry(shader: { fragmentShader: string; uniforms: Record<string, unknown> },
  model: AirlessPhotometry, active: { value: boolean }): void {
  const [a0, a1, a2, a3, a4] = model.phasePolynomial;
  shader.uniforms.airlessPhotometryActive = active;
  shader.uniforms.airlessPhase = { value: new THREE.Vector4(a1, a2, a3, a4) };
  shader.uniforms.airlessOpposition = { value: new THREE.Vector4(model.opposition[0], model.opposition[1], a0, model.maxPhaseDeg) };
  shader.uniforms.airlessCosLimit = { value: Math.cos(THREE.MathUtils.degToRad(model.maxDiskAngleDeg)) };
  shader.fragmentShader = `
uniform bool airlessPhotometryActive;
uniform vec4 airlessPhase;
uniform vec4 airlessOpposition;
uniform float airlessCosLimit;
` + shader.fragmentShader.replace('#include <lights_fragment_end>', `
#include <lights_fragment_end>
#if NUM_DIR_LIGHTS > 0
if (airlessPhotometryActive) {
  vec3 sun = directionalLights[0].direction;
  float phase = min(airlessOpposition.w, degrees(acos(clamp(dot(sun, geometryViewDir), -1.0, 1.0))));
  float phaseValue = airlessOpposition.x * exp(-airlessOpposition.y * phase) + airlessOpposition.z
    + phase * (airlessPhase.x + phase * (airlessPhase.y + phase * (airlessPhase.z + phase * airlessPhase.w)));
  // Three already applies cos(i). Supply the Lommel–Seeliger denominator.
  // Cap its growth below the angles used to fit the source calibration.
  float disk = 2.0 / max(2.0 * airlessCosLimit, max(0.0, dot(normal, sun)) + max(0.0, dot(normal, geometryViewDir)));
  reflectedLight.directDiffuse *= disk * max(0.0, phaseValue) / (airlessOpposition.x + airlessOpposition.z);
  reflectedLight.directSpecular = vec3(0.0);
}
#endif
`);
}

export interface LightingModeParams {
  /** Ambient colour. */
  ambientHex: number;
  /** Sun DirectionalLight intensity. */
  sunIntensity: number;
  /** Only `natural` is a physical claim. `shadow` and `flood` are visualization aids. */
  physical: boolean;
  /**
   * Brightness (fraction of the image) of an illumination-baked pixel whose
   * local horizon is past the terminator, i.e. the Sun is below it. Matches
   * the mode's ambient, so a night-side baked surface is as dark as a relit one.
   */
  bakedNightFloor: number;
}

export const LIGHTING_MODES: Readonly<Record<LightingMode, Readonly<LightingModeParams>>> = {
  // Airless space: the unlit hemisphere is essentially black (0x080808 ≈ 3%).
  natural: { ambientHex: 0x080808, sunIntensity: 2, physical: true, bakedNightFloor: 0x08 / 0xff },
  // Brighter ambient so dark-side detail is visible; softer Sun. Nonphysical.
  shadow: { ambientHex: 0x555555, sunIntensity: 1.5, physical: false, bakedNightFloor: 0x55 / 0xff },
  // Uniform: full ambient, no directional term. Nonphysical.
  flood: { ambientHex: 0xffffff, sunIntensity: 0, physical: false, bakedNightFloor: 1 },
};

/** Apply a mode to an ambient/Sun light pair. Either may be absent. */
export function applyLightingMode(
  mode: LightingMode,
  ambient: THREE.AmbientLight | null | undefined,
  sun: THREE.DirectionalLight | null | undefined,
): void {
  const p = LIGHTING_MODES[mode];
  if (ambient) {
    ambient.color.setHex(p.ambientHex);
    ambient.intensity = 1;
  }
  if (sun) sun.intensity = p.sunIntensity;
}

const _toSun = new THREE.Vector3();

/**
 * Unit vector from `receiver` toward `sun`, in the scene frame they share.
 * Null when the two coincide or either is not finite: callers must keep the
 * previous direction rather than aim at NaN.
 */
export function sunDirectionAt(
  receiver: THREE.Vector3,
  sun: THREE.Vector3,
  out = new THREE.Vector3(),
): THREE.Vector3 | null {
  _toSun.subVectors(sun, receiver);
  const len = _toSun.length();
  if (!Number.isFinite(len) || len <= 0) return null;
  return out.copy(_toSun).multiplyScalar(1 / len);
}

/**
 * Aim a DirectionalLight so its light travels from the Sun to `receiver`.
 * The shared Sun light used to be aimed at the scene origin, which is the Sun
 * direction at the *camera's origin body*; on any other body that is wrong by
 * the parallax between the two, up to tens of degrees between planets.
 * Returns false (light untouched) when the geometry is degenerate.
 */
export function aimSunLight(
  light: THREE.DirectionalLight,
  sunPos: THREE.Vector3,
  receiverPos: THREE.Vector3,
): boolean {
  if (sunDirectionAt(receiverPos, sunPos) === null) return false;
  light.position.copy(sunPos);
  light.target.position.copy(receiverPos);
  light.target.updateMatrixWorld();
  return true;
}

/**
 * The surface a scene-wide Sun light should be aimed at: the streamed-surface
 * body nearest the camera (by altitude) within `maxAltitudeRadii` body radii,
 * or null to keep the scene origin. Bodies without a streamed surface keep
 * their long-standing origin-aimed light.
 */
export function pickIlluminationReceiver<T extends { position: THREE.Vector3; radius: number }>(
  cameraPos: THREE.Vector3,
  candidates: Iterable<T>,
  maxAltitudeRadii = 20,
): T | null {
  let best: T | null = null, bestAlt = Infinity;
  for (const c of candidates) {
    if (!(c.radius > 0)) continue;
    const altitude = cameraPos.distanceTo(c.position) - c.radius;
    if (!Number.isFinite(altitude) || altitude > maxAltitudeRadii * c.radius) continue;
    if (altitude < bestAlt) { bestAlt = altitude; best = c; }
  }
  return best;
}

/** `cos(incidence)` of sunlight on a surface with unit normal `normal`, clamped at the terminator. */
export function incidenceCosine(normal: THREE.Vector3, sunDir: THREE.Vector3): number {
  return Math.max(0, normal.dot(sunDir));
}

/**
 * The unshadowed direct solar term a Lambertian surface receives, in units of
 * the Sun light's intensity: `intensity × cos(incidence)`, zero past the
 * terminator and in `flood`. This is what #205's visibility factor multiplies;
 * ambient and baked terms are separate and never included.
 */
export function directTerm(mode: LightingMode, normal: THREE.Vector3, sunDir: THREE.Vector3): number {
  return LIGHTING_MODES[mode].sunIntensity * incidenceCosine(normal, sunDir);
}

export interface SolarGeometry {
  /** Degrees above the local horizontal plane; negative below the horizon. */
  elevationDeg: number;
  /** Degrees clockwise from local north (0 = N, 90 = E). */
  azimuthDeg: number;
  /** `cos(incidence)` on a surface whose normal is the local radial. May be negative. */
  cosIncidence: number;
}

const DEG = Math.PI / 180;

/**
 * Sun elevation and azimuth at a body-fixed latitude/longitude, for fixed-pose
 * diagnostics and screenshot captions.
 *
 * `bodyToScene` rotates body-fixed axes (Z north, longitude from +X toward +Y)
 * into the scene frame, i.e. `BodyMesh.mesh.quaternion`; because it is read
 * per call, a rotating body and a moving Sun need no extra handling. The
 * point is on the sphere of `radius`; the local vertical is the radial, which
 * is the geocentric normal. Pass planetocentric latitude.
 */
export function solarGeometryAt(
  bodyPos: THREE.Vector3,
  bodyToScene: THREE.Quaternion,
  sunPos: THREE.Vector3,
  radius: number,
  latitudeDeg: number,
  longitudeDeg: number,
): SolarGeometry | null {
  const lat = latitudeDeg * DEG, lon = longitudeDeg * DEG;
  const cl = Math.cos(lat);
  const up = new THREE.Vector3(cl * Math.cos(lon), cl * Math.sin(lon), Math.sin(lat));
  const east = new THREE.Vector3(-Math.sin(lon), Math.cos(lon), 0);
  const north = new THREE.Vector3().crossVectors(up, east);
  const point = up.clone().multiplyScalar(radius).applyQuaternion(bodyToScene).add(bodyPos);
  const dir = sunDirectionAt(point, sunPos);
  if (!dir) return null;
  // Into body-fixed axes: the inverse rotation.
  const inv = bodyToScene.clone().invert();
  const s = dir.applyQuaternion(inv);
  const e = s.dot(east), n = s.dot(north), u = s.dot(up);
  return {
    elevationDeg: Math.asin(Math.max(-1, Math.min(1, u))) / DEG,
    azimuthDeg: ((Math.atan2(e, n) / DEG) + 360) % 360,
    cosIncidence: u,
  };
}

/**
 * Uniforms of the baked-imagery display hook. `uSurfaceAsIs` is the weight of a
 * pixel no imagery layer covers (1 = shown as-is); every imagery compositor
 * blends its layers' weights over it by alpha into the per-fragment
 * `surfaceAsIs`. `centerView` is the body centre in view space and `nightFloor`
 * the mode's `bakedNightFloor` (1 disables the terminator gate).
 */
export interface SurfaceAsIsUniforms {
  surfaceAsIs: { value: number };
  centerView: { value: THREE.Vector3 };
  nightFloor: { value: number };
  natural: { value: boolean };
}

export function createSurfaceAsIsUniforms(mode: LightingMode = 'natural'): SurfaceAsIsUniforms {
  return {
    surfaceAsIs: { value: 0 }, centerView: { value: new THREE.Vector3() },
    nightFloor: { value: LIGHTING_MODES[mode].bakedNightFloor },
    natural: { value: mode === 'natural' },
  };
}

/** Whether a surface with these uniforms may show an as-is colour where no layer covers it. */
export const surfaceShowsAsIs = (u: SurfaceAsIsUniforms): boolean => u.surfaceAsIs.value > 0;

/** Linear diffuse ambient for matte lunar terrain. The source color is linear at this point. */
export const LUNAR_NATURAL_NIGHT_FLOOR = new THREE.Color(LIGHTING_MODES.natural.ambientHex).r / Math.PI;

/** Half-width of the terminator gate in `sin(elevation)`: the Sun's angular radius. */
const TERMINATOR_HALF_WIDTH = 0.0047;
/** Half-width, in `sin(elevation)`, over which a night layer fades in: about 6°, civil twilight. */
const NIGHT_FADE_HALF_WIDTH = 0.1;

/**
 * Per-fragment compositing state. A stack of layers is an alpha "over" chain, so the final colour is the sum of
 * each layer's weight times its own rendering: a relit layer contributes `albedo × lighting`, a baked layer
 * `colour × gate`. That is linear in the weights, so the compositor tracks them separately:
 * `surfaceBakedRgb` = Σ weight·colour over baked sources (and the uncovered base when it is baked),
 * `surfaceRelitRgb` = the same over relit sources, `surfaceAsIs` = Σ weight over baked sources. Blending
 * colours first and one baked weight afterwards would light the baked share of a mixed colour.
 *
 * Night layers are not part of the chain. Their light is emitted, not reflected, so it is added, in linear
 * colour, as `surfaceEmission` = Σ colour·alpha·opacity·nightFade. It extinguishes nothing beneath it: a
 * black or transparent night pixel adds nothing, and the surface beneath keeps its own lighting. An
 * ordinary layer drawn above a night layer covers its light by its own alpha, as clouds would.
 */
const AS_IS_DECLARATION = `// The as-is share of outgoingLight, kept apart so exposure and the display response leave it alone.
vec3 surfaceShownAsIs;
uniform float uSurfaceAsIs;
uniform vec3 uSurfaceCenterView;
float surfaceAsIs;
vec3 surfaceBakedRgb;
vec3 surfaceRelitRgb;
vec3 surfaceEmission;
float surfaceLayered;
// under: the composited colour beneath this layer; premul: the layer's colour times its alpha.
// asIs: 0 relit, 1 shown as-is. Night layers call surfaceEmissionLayer instead.
void surfaceAsIsLayer(vec3 under, vec3 premul, float asIs, float alpha) {
  if (surfaceLayered < 0.5) {
    surfaceLayered = 1.0;
    surfaceBakedRgb = surfaceAsIs * under;
    surfaceRelitRgb = (1.0 - surfaceAsIs) * under;
  }
  surfaceBakedRgb = surfaceBakedRgb * (1.0 - alpha) + asIs * premul;
  surfaceRelitRgb = surfaceRelitRgb * (1.0 - alpha) + (1.0 - asIs) * premul;
  surfaceAsIs = mix(surfaceAsIs, asIs, alpha);
  surfaceEmission *= 1.0 - alpha;
}
`;

/**
 * Factor on the light of night layers, set before each view is drawn: city
 * lights are a picture, not a measured brightness, so `automatic` exposure takes
 * back here what it adds to the whole view, and they look the same all night.
 */
export const emissionShown = { value: 1 };

/**
 * Emitted light of a night layer: `premul` (colour × alpha × opacity, linear)
 * added where the Sun is down on the reference sphere, fading in over about 6°
 * across the terminator. The terminator is geometric, so it holds in every
 * lighting mode, including Flood, whose Sun has no intensity but keeps its
 * direction. Without a Sun there is no night side, and nothing is added.
 * Placed just before `main`, after the lights are declared.
 */
const NIGHT_EMISSION = `uniform float uEmissionShown;
float surfaceNightShown() {
#if NUM_DIR_LIGHTS > 0
  float sunUp = dot(normalize(-vViewPosition - uSurfaceCenterView), directionalLights[0].direction);
  return 1.0 - smoothstep(-${NIGHT_FADE_HALF_WIDTH.toFixed(4)}, ${NIGHT_FADE_HALF_WIDTH.toFixed(4)}, sunUp);
#else
  return 0.0;
#endif
}
void surfaceEmissionLayer(vec3 premul) { surfaceEmission += premul * surfaceNightShown() * uEmissionShown; }
`;

/**
 * Declare the per-fragment compositing state and start `surfaceAsIs` at the
 * uncovered-pixel weight. Idempotent, so any compositor and the display hook
 * may each call it in either order. For an ordinary layer a compositor calls
 * `surfaceAsIsLayer(diffuseColor.rgb, color * alpha, layerWeight, alpha)`
 * just before its own `diffuseColor` blend. For a night layer
 * (`layerWeight > 1.5`) it calls `surfaceEmissionLayer(color * alpha)` and
 * skips the blend. The emission is added to the material's emissive radiance,
 * so a lit material shows it without the display hook as well.
 */
export function declareSurfaceAsIs(shader: { fragmentShader: string; uniforms?: Record<string, unknown> }): void {
  if (shader.uniforms) shader.uniforms.uEmissionShown = emissionShown;
  if (shader.fragmentShader.includes('float surfaceAsIs;')) return;
  const main = /void main\(\s*\)\s*\{/;
  if (!main.test(shader.fragmentShader)) throw new Error('Baked-imagery display: fragment shader has no main().');
  shader.fragmentShader = AS_IS_DECLARATION + shader.fragmentShader
    .replace(main, NIGHT_EMISSION + 'void main() {\n  surfaceAsIs = uSurfaceAsIs; surfaceLayered = 0.0; surfaceBakedRgb = vec3(0.0); surfaceRelitRgb = vec3(0.0); surfaceEmission = vec3(0.0); surfaceShownAsIs = vec3(0.0);')
    .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += surfaceEmission;');
}

/**
 * Shader hook for `as-is` (illumination-baked) imagery. Run **before** the
 * eclipse and aerial-perspective injections so the Sun, ambient and image
 * based lighting cannot re-light pixels that already carry lighting, while
 * eclipse shadow and atmosphere still compose over the displayed colour. The
 * material's `diffuseColor` includes imagery overlays, so layer composition
 * survives.
 *
 * The decision is per fragment (`surfaceAsIs`, 0..1), so a baked overlay over a
 * relit base is displayed as-is inside its footprint only. The image carries
 * the acquisition Sun, not the simulated one, so slopes are never re-shaded;
 * but the Sun being below the local horizon of the reference sphere is not
 * something the image knows, so baked pixels past the terminator fall to the
 * lighting mode's `bakedNightFloor`. Terrain with a valid shadow sample uses
 * computed Sun visibility instead of the reference-sphere gate.
 *
 * The uniforms are shared objects (1 = as-is, 0 = lit), so a change of
 * provenance is a uniform write, not a recompile, and relit and as-is tiles
 * share one program.
 */
export function injectAsIsDisplayIntoShader(
  shader: { fragmentShader: string; uniforms?: Record<string, unknown> },
  u: SurfaceAsIsUniforms,
  lunarHorizon = false,
): void {
  const hook = '#include <opaque_fragment>';
  if (!shader.fragmentShader.includes(hook)) {
    throw new Error('Baked-imagery display: Three.js opaque_fragment shader hook changed.');
  }
  if (!shader.fragmentShader.includes('vec3 totalDiffuse')) {
    throw new Error('Baked-imagery display: this material has no totalDiffuse term to separate from the baked share.');
  }
  if (shader.uniforms) {
    shader.uniforms.uSurfaceAsIs = u.surfaceAsIs;
    shader.uniforms.uSurfaceCenterView = u.centerView;
    shader.uniforms.uBakedNightFloor = u.nightFloor;
    if (lunarHorizon) shader.uniforms.uSurfaceNatural = u.natural;
  }
  if (lunarHorizon) {
    shader.fragmentShader = '#define SURFACE_LUNAR_HORIZON\nuniform bool uSurfaceNatural;\n' + shader.fragmentShader;
  }
  declareSurfaceAsIs(shader);
  const h = TERMINATOR_HALF_WIDTH.toFixed(4);
  shader.fragmentShader = '#define SURFACE_BAKED_DISPLAY\nuniform float uBakedNightFloor;\n' + shader.fragmentShader.replace(
    hook,
    `float surfaceBakedGate = 1.0;
#if NUM_DIR_LIGHTS > 0
if (uBakedNightFloor < 1.0) {
  float sunUp = dot(normalize(-vViewPosition - uSurfaceCenterView), directionalLights[0].direction);
  float visibility = smoothstep(-${h}, ${h}, sunUp);
#ifdef SURFACE_TERRAIN_SHADOW
  visibility = solarBakedVisibility.x + (1.0 - solarBakedVisibility.y) * visibility;
#endif
  surfaceBakedGate = mix(uBakedNightFloor, 1.0, visibility);
#ifdef SURFACE_LUNAR_HORIZON
  if (uSurfaceNatural) {
    // Shadow sampling supplies visibility where supported and the reference
    // sphere supplies the rest. Apply it once to the directional slope term.
    vec3 blocked = (1.0 - visibility) * reflectedLight.directDiffuse;
    totalDiffuse -= blocked;
    outgoingLight -= blocked;
#ifndef SURFACE_MATTE
    outgoingLight -= (1.0 - visibility) * reflectedLight.directSpecular;
#endif
  }
#endif
}
#endif
// What the layers' own renderings blend to: relit share lit by the Sun (diffuse is linear in albedo), the
// non-albedo terms (specular, the material's own emissive) weighted by the relit coverage, baked share
// shown as-is and gated at night. Night layers' light (in totalEmissiveRadiance) is added whole.
vec3 surfaceAllRgb = max(surfaceBakedRgb + surfaceRelitRgb, vec3(1e-6));
vec3 surfaceBakedShare = surfaceLayered > 0.5 ? surfaceBakedRgb / surfaceAllRgb : vec3(surfaceAsIs);
outgoingLight = totalDiffuse * (1.0 - surfaceBakedShare) + (outgoingLight - totalDiffuse - surfaceEmission) * (1.0 - surfaceAsIs)
  + diffuseColor.rgb * surfaceBakedShare * surfaceBakedGate + surfaceEmission;
surfaceShownAsIs = diffuseColor.rgb * surfaceBakedShare * surfaceBakedGate;
` + hook,
  ).replace('#include <tonemapping_fragment>', `#ifdef TONE_MAPPING
// Exposure and the response apply to scene light only; an as-is photograph keeps its colours.
gl_FragColor.rgb = max(surfaceShownAsIs.r, max(surfaceShownAsIs.g, surfaceShownAsIs.b)) > 0.0
  ? cosmolabeAuthor(surfaceShownAsIs, max((gl_FragColor.rgb - surfaceShownAsIs) * toneMappingExposure, vec3(0.0)))
  : cosmolabeStoreLight(gl_FragColor.rgb * toneMappingExposure);
#endif`);
}

/**
 * Per-layer hook for `ImageOverlayPlugin`'s geographic overlay compositor
 * (3d-tiles-renderer), whose loop blends each layer into `diffuseColor` with no
 * extension point. Adds an `asIs` member to its `LayerInfo` struct (uploaded
 * from the overlay object's own `asIs` property) and passes the weight, with
 * the layer's premultiplied colour, to `surfaceAsIsLayer` before each blend. A
 * night layer goes to `surfaceEmissionLayer` instead and its blend is skipped,
 * so it adds light without covering anything. A no-op on a shader without that compositor;
 * throws when the compositor is present but no longer has the expected shape,
 * so a library upgrade cannot silently double-light baked overlays.
 */
export function injectOverlayAsIsIntoShader(shader: { fragmentShader: string }): void {
  const src = shader.fragmentShader;
  if (!src.includes('struct LayerInfo')) return;
  if (src.includes('layerInfo[ i ].asIs')) return;
  const member = /(struct LayerInfo\s*\{[^}]*?float opacity;)/;
  const blend = 'diffuseColor = tint + diffuseColor * ( 1.0 - tint.a );';
  if (!member.test(src) || !src.includes(blend) || !src.includes('tint.rgba *= layerInfo[ i ].opacity * wOpacity;')) {
    throw new Error('Baked-imagery display: ImageOverlayPlugin overlay shader changed.');
  }
  declareSurfaceAsIs(shader);
  shader.fragmentShader = shader.fragmentShader.replace(member, '$1\nfloat asIs;')
    // The library scales colour by opacity twice (once with alpha, once premultiplying); emitted light scales once.
    .replace(blend, `if ( layerInfo[ i ].asIs > 1.5 ) {
  surfaceEmissionLayer( tint.rgb / max( layerInfo[ i ].opacity * wOpacity, 1e-6 ) );
  tint = vec4( 0.0 );
} else {
  surfaceAsIsLayer( diffuseColor.rgb, tint.rgb, layerInfo[ i ].asIs, tint.a );
}
` + blend);
}
