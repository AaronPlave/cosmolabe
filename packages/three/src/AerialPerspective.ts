import * as THREE from 'three';
import { ECLIPSE_VISIBILITY_GLSL, makeShadowUniforms, type ShadowUniforms } from './EclipseShadow.js';
import { RING_VISIBILITY_GLSL, makeRingShadowUniforms, type RingShadowUniforms } from './RingShadow.js';
import type { AtmosphereModel } from './AtmosphereModel.js';
import { ATMOSPHERE_PROFILES_GLSL, makeAtmosphereProfileUniforms, type AtmosphereProfileUniforms } from './AtmosphereProfiles.js';
import { SKY_IRRADIANCE_EVAL_GLSL } from './SkyIrradianceLUT.js';
import { SCENE_SOLAR_IRRADIANCE } from './SolarRadiometry.js';
import type { AtmosphereLUTAtlasUniforms } from './AtmosphereLUTAtlas.js';
import { aboveSurface, ATMOSPHERE_RAY_GLSL, ATMOSPHERE_VIEW_GLSL, VIEW_STEPS } from './AtmosphereView.js';

// ---- Aerial perspective GLSL injection ----
// Injected into body / terrain material shaders via onBeforeCompile.
// For each fragment, integrates Rayleigh+Mie inscatter + transmittance along
// the camera→fragment ray. Distant terrain on a hazy planet picks up sky color
// and desaturates with distance. The integral is the sky's own (AtmosphereView.ts),
// stopped at the fragment.
//
// Mirrors EclipseShadow.ts: shared uniforms struct, factory, and one-shot
// injection helper. One uniforms instance per atmosphere body, shared across
// the body's placeholder sphere material and all terrain tile materials.

/**
 * Atmospheric light *incident* on real geometry (#161, #209): extinction of the
 * direct Sun and diffuse sky irradiance.
 */
export const ATMOSPHERE_INCIDENT_LIGHT_GLSL = /* glsl */`
varying vec3 vAPWorldPos;            // from the planet's centre, along world axes: absolute positions lose the digits of a far planet
varying vec3 vAPFromEye;             // from the camera, along world axes: near the horizon, half a metre of error at the centre's distance is a visible angle
uniform mat4 uAPWorldToPlanet;
uniform mat4 uAPPlanetToWorld;
uniform float uAPModelUnitScale;
uniform vec3  uAPEye;                // planet frame, computed in double precision
uniform float uAPEyeAbove;           // |eye|^2 - planet radius^2, likewise
uniform vec3  uAPSunWorldPos;
uniform float uAPPlanetRadius;       // scene units
uniform float uAPShellRadius;        // scene units
uniform float uAPStrength;           // 0..1; 0 disables aerial perspective
#ifndef COSMOLABE_ATM_ATLAS
uniform sampler2D uAPSkyIrradianceLUT;
#endif
uniform bool uAPHasSkyIrradiance;
uniform vec2 uAPLightingTerms;       // debug: (direct Sun, sky) incident weights; ambient and view transport stay
${ATMOSPHERE_PROFILES_GLSL}
${SKY_IRRADIANCE_EVAL_GLSL}

${ATMOSPHERE_RAY_GLSL}

vec3 apPlanetPoint(vec3 fromCentre) { return mat3(uAPWorldToPlanet) * fromCentre * uAPModelUnitScale; }

// Globe triangles lie inside the reference ellipsoid. Use the same analytic
// endpoint for incident sunlight and view transport; terrain keeps its relief.
vec3 apSurfacePoint(vec3 fromCentre) {
  vec3 point = apPlanetPoint(fromCentre);
#ifdef AP_PROJECT_GLOBE
  vec3 dir = normalize(mat3(uAPWorldToPlanet) * vAPFromEye);
  vec3 nearest = atmNearest(atmRayAnchor(uAPEye, point, uAPShellRadius), dir);
  float halfChord = atmPlanetHalfChord(nearest, dot(uAPEye, dir), uAPPlanetRadius, uAPEyeAbove, atmEyeIsNear(uAPEye, uAPShellRadius));
  if (halfChord >= 0.0 && dot(uAPEye, dir) < -halfChord) point = nearest - dir * halfChord;
#endif
  // Negative terrain elevations and float roundoff must not start a solar
  // ray inside the solid planet. Preserve the endpoint's radial direction.
  float r = length(point);
  if (r > 1e-6 && r < uAPPlanetRadius) point *= uAPPlanetRadius / r;
  return point;
}

vec3 computeSurfaceSunTransmittance(vec3 fragWorldPos) {
  if (uAPStrength <= 0.0) return vec3(uAPLightingTerms.x);
  vec3 point = apSurfacePoint(fragWorldPos);
  vec3 sun = (uAPWorldToPlanet * vec4(uAPSunWorldPos, 1.0)).xyz * uAPModelUnitScale;
#ifdef AP_MODEL_RECEIVER
  // Models: their eclipse injection owns the planet's (finite-Sun, penumbral)
  // visibility, so only extinction here, including limb paths from outside.
  // Central-ray approximation: extinction follows the ray to the Sun's centre. Below the
  // limb that ray integrates through the solid planet at ground density, so it falls
  // continuously to ~0 (scripts/test-sky-irradiance-webgl.mjs sweeps it); in the penumbra
  // the upper limb's light, which passes higher, is underestimated.
  vec3 transmittance = atmRayTransmittance(point, normalize(sun - point));
#else
#ifdef AP_PROJECT_GLOBE
  // On the reference surface the planet hides the Sun exactly where its elevation is negative. The general
  // test compares squared radii, whose half metre of error is 0.02 degrees of elevation here.
  // The light's own direction is the body's, up to 1e-4 rad from this point's.
  vec3 toSun = normalize(sun - point);
  vec3 up = normalize(point);
  float elevation = dot(up, toSun);
  vec3 transmittance = smoothstep(-1e-4, 0.0, elevation) * atmRayTransmittance(point, normalize(toSun + up * max(0.0, 1e-6 - elevation)));
#else
  vec3 transmittance = atmSunTransmittance(point, normalize(sun - point));
#endif
#endif
  return mix(vec3(1.0), transmittance, uAPStrength) * uAPLightingTerms.x;
}

// Diffuse sky irradiance per unit solar irradiance on a surface with this
// world-space normal, from the directional (order-2 SH) LUT. Nothing above
// the shell, where the upper-hemisphere sky has already faded to zero.
vec3 computeSkyIrradiance(vec3 fragWorldPos, vec3 worldNormal) {
  if (uAPStrength <= 0.0 || !uAPHasSkyIrradiance || uAPLightingTerms.y <= 0.0) return vec3(0.0);
  vec3 point = apSurfacePoint(fragWorldPos);
  float r = length(point);
  if (r >= uAPShellRadius) return vec3(0.0);
  vec3 up = point / r;
  vec3 sun = normalize((uAPWorldToPlanet * vec4(uAPSunWorldPos, 1.0)).xyz * uAPModelUnitScale - point);
  float altitude = clamp((r - uAPPlanetRadius) / max(1e-12, uAPShellRadius - uAPPlanetRadius), 0.0, 1.0);
  // Local frame: y up, x toward the Sun's azimuth. With the Sun at zenith or
  // nadir the azimuthal terms vanish, so any horizontal x will do.
  vec3 sunward = sun - up * dot(up, sun);
  float sunwardLen = length(sunward);
  sunward = sunwardLen > 1e-5 ? sunward / sunwardLen : normalize(cross(up, abs(up.x) < 0.9 ? vec3(1.0, 0.0, 0.0) : vec3(0.0, 0.0, 1.0)));
  // Normals transform by the inverse transpose: (worldToPlanet)^-T = planetToWorld^T.
  vec3 n = normalize(worldNormal * mat3(uAPPlanetToWorld));
  vec3 local = vec3(dot(n, sunward), dot(n, up), 0.0);
  vec2 uv = vec2(dot(up, sun) * 0.5 + 0.5, sqrt(altitude));
#ifdef COSMOLABE_ATM_ATLAS
  return skyIrradianceSH(uAtmAtlas, uv, local) * uAPStrength * uAPLightingTerms.y;
#else
  return skyIrradianceSH(uAPSkyIrradianceLUT, uv, local) * uAPStrength * uAPLightingTerms.y;
#endif
}
`;

/**
 * The air's own eclipses. A model or ring carries the bodies that shadow *it* under the usual names,
 * its planet among them; the air in front of it needs the planet's list.
 */
const AIR_ECLIPSE_GLSL = ECLIPSE_VISIBILITY_GLSL
  .replaceAll('COSMOLABE_ECLIPSE_VISIBILITY', 'COSMOLABE_AIR_ECLIPSE_VISIBILITY')
  .replaceAll('computeEclipseVisibility', 'airEclipseVisibility')
  .replace(/\bu(Sun|Shadow)(?=[A-Z])/g, 'uAir$1');
const AIR_ECLIPSE_UNIFORMS = ['uSunWorldPos', 'uSunRadius', 'uShadowOccluderPos', 'uShadowOccluderRadius', 'uShadowOccluderCount'] as const;

export const AERIAL_PERSPECTIVE_FRAG_PARS = /* glsl */`
${ATMOSPHERE_INCIDENT_LIGHT_GLSL}
uniform vec3  uAPPlanetWorldPos;
uniform float uAPMieK;               // Schlick phase parameter
uniform vec3  uAPLightColor;         // solar irradiance at the body, scene-linear
#ifndef COSMOLABE_ATM_ATLAS
uniform sampler2D uAPMultiScatterLUT; // shared with the parent AtmosphereMesh
#endif
#ifdef AP_OWN_ECLIPSE
${AIR_ECLIPSE_GLSL}
#define AP_ECLIPSE airEclipseVisibility
#define uSunWorldPos uAirSunWorldPos
#define uSunRadius uAirSunRadius
#else
${ECLIPSE_VISIBILITY_GLSL}
#define AP_ECLIPSE computeEclipseVisibility
#endif
${RING_VISIBILITY_GLSL}
#undef uSunWorldPos
#undef uSunRadius

vec3 atmMultiScatter(vec2 uv) {
#ifdef COSMOLABE_ATM_ATLAS
  return texture2D(uAtmAtlas, atmAtlasUv(uAtmAtlasMultiScatter, uv)).rgb;
#else
  return texture2D(uAPMultiScatterLUT, uv).rgb;
#endif
}
float atmSampleVisibility(vec3 point) {
  vec3 world = (uAPPlanetToWorld * vec4(point / uAPModelUnitScale, 1.0)).xyz;
  return AP_ECLIPSE(world) * computeRingVisibilityInAir(world);
}
#define ATM_VIEW_STEPS ${VIEW_STEPS}
${ATMOSPHERE_VIEW_GLSL.replace(ATMOSPHERE_RAY_GLSL, '')}

struct AerialPerspectiveResult { vec3 inscatter; vec3 transmittance; };

AerialPerspectiveResult computeAerialPerspective(vec3 fromCentre) {
  AerialPerspectiveResult clear = AerialPerspectiveResult(vec3(0.0), vec3(1.0));
  if (uAPStrength <= 0.0) return clear;
  vec3 point = apPlanetPoint(fromCentre);
  vec3 dir = mat3(uAPWorldToPlanet) * vAPFromEye * uAPModelUnitScale;
  float distance = length(dir);
  if (distance < 1e-9 * uAPPlanetRadius) return clear;
  dir /= distance;
  vec3 nearest = atmNearest(atmRayAnchor(uAPEye, point, uAPShellRadius), dir);
  float halfShell = atmHalfChord(nearest, uAPShellRadius);
  if (halfShell < 0.0) return clear;
  float eye = dot(uAPEye, dir), end = dot(point, dir);
#ifdef AP_PROJECT_GLOBE
  float halfChord = atmPlanetHalfChord(nearest, dot(uAPEye, dir), uAPPlanetRadius, uAPEyeAbove, atmEyeIsNear(uAPEye, uAPShellRadius));
  if (halfChord >= 0.0 && eye < -halfChord) end = -halfChord;
#endif
  vec3 inscatter, transmittance;
  atmViewIntegral(nearest, dir, max(eye, -halfShell), min(end, halfShell),
    normalize(mat3(uAPWorldToPlanet) * (uAPSunWorldPos - uAPPlanetWorldPos)), uAPMieK, inscatter, transmittance);
  return AerialPerspectiveResult(uAPLightColor * inscatter * uAPStrength, mix(vec3(1.0), transmittance, uAPStrength));
}
`;

export type AerialPerspectiveUniforms = AtmosphereProfileUniforms & ShadowUniforms & RingShadowUniforms & AtmosphereLUTAtlasUniforms & {
  uAPEye:               { value: THREE.Vector3 };
  uAPEyeAbove:          { value: number };
  uAPSunWorldPos:       { value: THREE.Vector3 };
  uAPPlanetWorldPos:    { value: THREE.Vector3 };
  uAPPlanetRadius:      { value: number };
  uAPShellRadius:       { value: number };
  uAPMieK:              { value: number };
  uAPLightColor:        { value: THREE.Vector3 };
  uAPStrength:          { value: number };
  uAPMultiScatterLUT:   { value: THREE.Texture | null };
  uAPWorldToPlanet:      { value: THREE.Matrix4 };
  uAPPlanetToWorld:      { value: THREE.Matrix4 };
  uAPModelUnitScale:    { value: number };
  uAPSkyIrradianceLUT:  { value: THREE.Texture | null };
  uAPHasSkyIrradiance:  { value: boolean };
  uAPLightingTerms:     { value: THREE.Vector2 };
};

/**
 * Debug decomposition of atmosphere-lit geometry (#209): `direct` keeps only
 * the transmitted Sun, `sky` only diffuse sky irradiance, `total` both.
 * Ambient, emissive and local lights are untouched in every mode.
 */
export type AtmosphereLightingTerms = 'total' | 'direct' | 'sky';

export function setAtmosphereLightingTerms(u: Pick<AerialPerspectiveUniforms, 'uAPLightingTerms'>, terms: AtmosphereLightingTerms): void {
  u.uAPLightingTerms.value.set(terms === 'sky' ? 0 : 1, terms === 'direct' ? 0 : 1);
}

/** Set the observer. Call after `uAPWorldToPlanet` and `uAPPlanetRadius`: the eye is worked out here, in double precision. */
export function viewAtmosphereFrom(u: Pick<AerialPerspectiveUniforms, 'uAPEye' | 'uAPEyeAbove' | 'uAPPlanetRadius' | 'uAPWorldToPlanet' | 'uAPModelUnitScale'>, cameraWorld: THREE.Vector3): void {
  u.uAPEye.value.copy(cameraWorld).applyMatrix4(u.uAPWorldToPlanet.value).multiplyScalar(u.uAPModelUnitScale.value);
  u.uAPEyeAbove.value = aboveSurface(u.uAPEye.value, u.uAPPlanetRadius.value);
}

export function makeAerialPerspectiveUniforms(
  model: AtmosphereModel,
  planetRadiusKm: number,
  sceneScale: number,
  transmittanceLUT: THREE.Texture | null,
): AerialPerspectiveUniforms {
  return {
    ...makeShadowUniforms(),
    ...makeRingShadowUniforms(),
    ...makeAtmosphereProfileUniforms(
      model, 1 / sceneScale, planetRadiusKm * sceneScale,
      (planetRadiusKm + model.heightKm) * sceneScale, transmittanceLUT,
    ),
    uAPEye:             { value: new THREE.Vector3() },
    uAPEyeAbove:        { value: 0 },
    uAPSunWorldPos:     { value: new THREE.Vector3() },
    uAPPlanetWorldPos:  { value: new THREE.Vector3() },
    uAPPlanetRadius:    { value: 0 },
    uAPShellRadius:     { value: 0 },
    uAPMieK:            { value: 0 },
    uAPLightColor:      { value: new THREE.Vector3().setScalar(SCENE_SOLAR_IRRADIANCE) },
    uAPStrength:        { value: 0 },
    uAPMultiScatterLUT: { value: null },
    uAPWorldToPlanet:    { value: new THREE.Matrix4() },
    uAPPlanetToWorld:    { value: new THREE.Matrix4() },
    uAPModelUnitScale:  { value: sceneScale },
    uAPSkyIrradianceLUT: { value: null },
    uAPHasSkyIrradiance: { value: false },
    uAPLightingTerms:   { value: new THREE.Vector2(1, 1) },
    // The three tables packed in one texture (#428): set by AtmosphereLUTAtlas.bindUniforms,
    // and while set, injections compile the variant that samples only the atlas.
    uAtmAtlas:              { value: null },
    uAtmAtlasSize:          { value: new THREE.Vector2() },
    uAtmAtlasTransmittance: { value: new THREE.Vector4() },
    uAtmAtlasMultiScatter:  { value: new THREE.Vector4() },
    uAtmAtlasSkyIrradiance: { value: new THREE.Vector4() },
  };
}

/**
 * Inline the lit material's light loop with the atmosphere's incident terms:
 * spectral extinction of the Sun DirectionalLight's radiance before the BRDF
 * (including specular/clearcoat), and diffuse sky irradiance added to the
 * indirect-diffuse irradiance, scaled by that same light so it follows the
 * lighting mode. Both live in the diffuse/specular light terms, so the
 * baked-imagery hook (which shows only the non-lit share as-is) never adds sky
 * light to acquisition-lit pixels. Local point lights, ambient and emissive are
 * untouched. Unlit materials have no light loop and are left alone.
 */
function injectIncidentLight(shader: { fragmentShader: string }, directFactor: string): void {
  const begin = '#include <lights_fragment_begin>';
  if (!shader.fragmentShader.includes(begin)) return;
  const solarHook = 'getDirectionalLightInfo( directionalLight, directLight );';
  const lights = THREE.ShaderChunk.lights_fragment_begin;
  const maps = '#include <lights_fragment_maps>';
  if (!lights.includes(solarHook) || !shader.fragmentShader.includes(maps)) {
    throw new Error('Atmosphere solar extinction: Three.js directional-light shader hook changed.');
  }
  shader.fragmentShader = shader.fragmentShader
    .replace(begin, lights.replace(solarHook, `${solarHook}\ndirectLight.color *= ${directFactor};`))
    .replace(maps, `${maps}
#if defined( RE_IndirectDiffuse ) && NUM_DIR_LIGHTS > 0
{
  vec3 apSkyLight = directionalLights[ 0 ].color;
#ifdef COSMOLABE_SOLAR_ILLUMINANCE
  apSkyLight *= uSolarIlluminance;
#endif
#ifdef SURFACE_BAKED_DISPLAY
  // A fully acquisition-lit fragment shows none of its lit diffuse share.
  if (surfaceLayered > 0.5 ? all(lessThanEqual(surfaceRelitRgb, vec3(0.0))) : surfaceAsIs >= 1.0) apSkyLight = vec3(0.0);
#endif
  // Skip the lookups where nothing would show (Sun light off, as-is imagery).
  if (any(greaterThan(apSkyLight, vec3(0.0)))) irradiance += computeSkyIrradiance(vAPWorldPos, inverseTransformDirection(geometryNormal, viewMatrix)) * apSkyLight;
}
#endif`);
}

function injectWorldPosition(shader: { vertexShader: string }): void {
  shader.vertexShader = 'varying vec3 vAPWorldPos;\nvarying vec3 vAPFromEye;\nuniform vec3 uAPPlanetWorldPos;\n' +
    shader.vertexShader.replace(
      '#include <project_vertex>',
      '#include <project_vertex>\nvAPWorldPos = mat3(modelMatrix) * transformed + (modelMatrix[3].xyz - uAPPlanetWorldPos);\n'
      + 'vAPFromEye = mat3(modelMatrix) * transformed + (modelMatrix[3].xyz - cameraPosition);',
    );
}

/**
 * Patch a shader (via onBeforeCompile) so the body/terrain fragment is composited
 * with aerial-perspective inscatter and transmittance from `uniforms`. Mirrors
 * the eclipse-shadow injection pattern: same uniforms object passed by reference,
 * patched in after the standard light pipeline has produced `outgoingLight`.
 */
export function injectAerialPerspectiveIntoShader(
  shader: { vertexShader: string; fragmentShader: string; uniforms: Record<string, unknown> },
  uniforms: Record<string, { value: unknown }>,
  projectGlobe = false,
): void {
  Object.assign(shader.uniforms, uniforms);
  injectWorldPosition(shader);
  injectIncidentLight(shader, 'computeSurfaceSunTransmittance(vAPWorldPos)');
  // Fragment: prepend AP function, composite outgoingLight before opaque output.
  // Same `<opaque_fragment>` hook as EclipseShadow — when both are injected,
  // EclipseShadow first scales outgoingLight by shadow factor; AP then folds in
  // inscatter and view-transmittance. Order is determined by which onBeforeCompile
  // runs second (composed via the prevOBC pattern).
  // Every texture unit counts here: terrain with imagery and #205 shadows sits at the 16-unit limit.
  shader.fragmentShader = (uniforms.uRingMap?.value ? '' : '#define COSMOLABE_NO_RING_MAP\n')
    + atmosphereLUTAtlasDefine(uniforms)
    + (projectGlobe ? '#define AP_PROJECT_GLOBE\n' : '') + AERIAL_PERSPECTIVE_FRAG_PARS +
    (projectGlobe ? shader.fragmentShader.replace('#include <normal_fragment_begin>', EXACT_GLOBE_NORMAL) : shader.fragmentShader).replace(
      '#include <opaque_fragment>',
      'AerialPerspectiveResult _ap = computeAerialPerspective(vAPWorldPos);\n' +
      'outgoingLight = outgoingLight * _ap.transmittance + _ap.inscatter;\n' +
      '#ifdef SURFACE_BAKED_DISPLAY\nsurfaceShownAsIs *= _ap.transmittance;\n#endif\n' +
      '#include <opaque_fragment>',
    );
}

/**
 * Program-cache suffix for an aerial-perspective injection: Three keys programs by
 * this, not by the injected source. A ringless body compiles out the ring lookup,
 * and uniforms with the atmosphere atlas compile the one-sampler table lookups.
 */
export function aerialPerspectiveCacheKey(uniforms: Record<string, { value: unknown }>): string {
  return (uniforms.uRingMap?.value ? '_ring' : '') + atmosphereLUTAtlasCacheKey(uniforms);
}

/**
 * Program-cache suffix for the atmosphere tables alone: '_atlas' when the uniforms
 * carry the atlas (#428). Materials given `injectAtmosphericLightingIntoShader`
 * should include it in their cache key too.
 */
export function atmosphereLUTAtlasCacheKey(uniforms: Record<string, { value: unknown }>): string {
  return uniforms.uAtmAtlas?.value ? '_atlas' : '';
}

function atmosphereLUTAtlasDefine(uniforms: Record<string, { value: unknown }>): string {
  return uniforms.uAtmAtlas?.value ? '#define COSMOLABE_ATM_ATLAS\n' : '';
}

/**
 * Fragment texture units an aerial-perspective injection samples: the atmosphere
 * atlas or its three separate tables, and the ring map when the body has one.
 */
export function aerialPerspectiveTextureUnits(uniforms: Record<string, { value: unknown }>): number {
  return (uniforms.uAtmAtlas?.value ? 1 : 3) + (uniforms.uRingMap?.value ? 1 : 0);
}

/**
 * Light the ground a sight line really meets. From low over a globe without terrain, its flat triangles
 * lie kilometres deeper, and the line reaches them far beyond that point, under a different Sun.
 */
const EXACT_GLOBE_NORMAL = `#include <normal_fragment_begin>
normal = normalize(mat3(viewMatrix) * (apSurfacePoint(vAPWorldPos) * mat3(uAPWorldToPlanet)));
nonPerturbedNormal = normal;`;

/** Haze and dim whatever the material shows, after its light and eclipses. */
const VIEW_TRANSPORT = `AerialPerspectiveResult _ap = computeAerialPerspective(vAPWorldPos);
outgoingLight = outgoingLight * _ap.transmittance + _ap.inscatter;
#include <opaque_fragment>`;

/** The body's own `uAP*` / `uAtm*` uniforms and ring; its eclipse list under the names the air uses. */
function bindAirUniforms(shader: { uniforms: Record<string, unknown> }, uniforms: Record<string, { value: unknown }>): void {
  for (const [key, value] of Object.entries(uniforms)) {
    if (key.startsWith('uAP') || key.startsWith('uAtm') || key.startsWith('uRing')) shader.uniforms[key] = value;
  }
  for (const key of AIR_ECLIPSE_UNIFORMS) shader.uniforms['uAir' + key.slice(1)] = uniforms[key];
}

/**
 * Atmosphere for vehicles and models in, near or behind a body's air (#209, #210): the same Sun
 * extinction, sky irradiance and haze as that body's terrain at that point. Planet visibility stays
 * with the model's eclipse injection, so the direct Sun gets extinction only. The body's eclipse
 * uniforms must not overwrite the model's own, so the air's are bound under other names.
 *
 * With `terrainVisibility`, the model's terrain-cast Sun fraction (#205,
 * `uTerrainSunVisibility`, from an eclipse-shadow injection) dims only the
 * direct Sun, so a vehicle in a cliff's shadow keeps its sky fill; the eclipse
 * injection then leaves it out of the whole-fragment factor.
 */
export function injectAtmosphericLightingIntoShader(
  shader: { vertexShader: string; fragmentShader: string; uniforms: Record<string, unknown> },
  uniforms: Record<string, { value: unknown }>,
  terrainVisibility = false,
): void {
  bindAirUniforms(shader, uniforms);
  injectWorldPosition(shader);
  injectIncidentLight(shader, 'computeSurfaceSunTransmittance(vAPWorldPos)' + (terrainVisibility ? ' * uTerrainSunVisibility' : ''));
  shader.fragmentShader = '#define AP_MODEL_RECEIVER\n' + (terrainVisibility ? '#define COSMOLABE_TERRAIN_VISIBILITY_DIRECT\n' : '')
    + airPars(uniforms) + shader.fragmentShader.replace('#include <opaque_fragment>', VIEW_TRANSPORT);
}

/** Haze in front of an unlit surface outside the air, such as a ring behind the limb. */
export function injectViewTransportIntoShader(
  shader: { vertexShader: string; fragmentShader: string; uniforms: Record<string, unknown> },
  uniforms: Record<string, { value: unknown }>,
): void {
  bindAirUniforms(shader, uniforms);
  injectWorldPosition(shader);
  shader.fragmentShader = airPars(uniforms) + shader.fragmentShader.replace('#include <opaque_fragment>', VIEW_TRANSPORT);
}

function airPars(uniforms: Record<string, { value: unknown }>): string {
  return (uniforms.uRingMap?.value ? '' : '#define COSMOLABE_NO_RING_MAP\n') + atmosphereLUTAtlasDefine(uniforms)
    + '#define AP_OWN_ECLIPSE\n' + AERIAL_PERSPECTIVE_FRAG_PARS;
}
