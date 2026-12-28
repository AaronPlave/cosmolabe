import * as THREE from 'three';
import { ECLIPSE_VISIBILITY_GLSL, makeShadowUniforms, type ShadowUniforms } from './EclipseShadow.js';
import { RING_VISIBILITY_GLSL, makeRingShadowUniforms, type RingShadowUniforms } from './RingShadow.js';
import type { AtmosphereModel } from './AtmosphereModel.js';
import { ATMOSPHERE_PROFILES_GLSL, makeAtmosphereProfileUniforms, type AtmosphereProfileUniforms } from './AtmosphereProfiles.js';
import { SKY_IRRADIANCE_EVAL_GLSL } from './SkyIrradianceLUT.js';
import { SCENE_SOLAR_IRRADIANCE } from './SolarRadiometry.js';
import type { AtmosphereLUTAtlasUniforms } from './AtmosphereLUTAtlas.js';

// ---- Aerial perspective GLSL injection ----
// Injected into body / terrain material shaders via onBeforeCompile.
// For each fragment, integrates Rayleigh+Mie inscatter + transmittance along
// the camera→fragment ray. Distant terrain on a hazy planet picks up sky color
// and desaturates with distance — same single-scatter math as AtmosphereMesh,
// but stops at the fragment instead of marching the full atmosphere shell.
//
// Mirrors EclipseShadow.ts: shared uniforms struct, factory, and one-shot
// injection helper. One uniforms instance per atmosphere body, shared across
// the body's placeholder sphere material and all terrain tile materials.

/**
 * Atmospheric light *incident* on real geometry (#161, #209): extinction of the
 * direct Sun and diffuse sky irradiance. Shared by surfaces, which also get
 * view transport below, and by models, which get only this.
 */
export const ATMOSPHERE_INCIDENT_LIGHT_GLSL = /* glsl */`
varying vec3 vAPWorldPos;
uniform mat4 uAPWorldToPlanet;
uniform mat4 uAPPlanetToWorld;
uniform float uAPModelUnitScale;
uniform vec3  uAPCameraWorldPos;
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

// Globe triangles lie inside the reference ellipsoid. Use the same analytic
// endpoint for incident sunlight and view transport; terrain keeps its relief.
vec3 apSurfacePoint(vec3 fragWorldPos) {
  vec3 point = (uAPWorldToPlanet * vec4(fragWorldPos, 1.0)).xyz * uAPModelUnitScale;
#ifdef AP_PROJECT_GLOBE
  vec3 eye = (uAPWorldToPlanet * vec4(uAPCameraWorldPos, 1.0)).xyz * uAPModelUnitScale;
  vec3 ray = point - eye;
  if (length(ray) > 1e-6) {
    vec3 dir = normalize(ray);
    float b = dot(eye, dir);
    float c = dot(eye, eye) - uAPPlanetRadius * uAPPlanetRadius;
    float disc = b * b - c;
    if (disc >= 0.0) {
      float t = -b - sqrt(disc);
      if (t > 0.0) point = eye + dir * t;
    }
  }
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
  vec3 transmittance = atmSunTransmittance(point, normalize(sun - point));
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

export const AERIAL_PERSPECTIVE_FRAG_PARS = /* glsl */`
${ATMOSPHERE_INCIDENT_LIGHT_GLSL}
uniform vec3  uAPPlanetWorldPos;
uniform float uAPMieK;               // Schlick phase parameter
uniform vec3  uAPLightColor;         // solar irradiance at the body, scene-linear
#ifndef COSMOLABE_ATM_ATLAS
uniform sampler2D uAPMultiScatterLUT; // shared with the parent AtmosphereMesh
#endif
${ECLIPSE_VISIBILITY_GLSL}
${RING_VISIBILITY_GLSL}

// View-ray samples for the camera→fragment integral. Lower than typical
// because the LUT covers the all-bounce ambient and the path is generally
// short (camera-to-terrain), and AP runs on every body+terrain fragment.
#define AP_SAMPLES 8

struct AerialPerspectiveResult { vec3 inscatter; vec3 transmittance; };

AerialPerspectiveResult computeAerialPerspective(vec3 fragWorldPos) {
  if (uAPStrength <= 0.0) return AerialPerspectiveResult(vec3(0.0), vec3(1.0));

  // Move into a frame centered on the planet for radial altitude math.
  // Match the atmosphere shell frame, including the body’s oblateness.
  vec3 camP = (uAPWorldToPlanet * vec4(uAPCameraWorldPos, 1.0)).xyz * uAPModelUnitScale;
  vec3 fragP = apSurfacePoint(fragWorldPos);
  vec3 ray   = fragP - camP;
  float pathLen = length(ray);
  if (pathLen < 1e-6) return AerialPerspectiveResult(vec3(0.0), vec3(1.0));
  vec3 dir = ray / pathLen;


  float b = dot(camP, dir);
  float c = dot(camP, camP) - uAPShellRadius * uAPShellRadius;
  float disc = b * b - c;
  if (disc <= 0.0) return AerialPerspectiveResult(vec3(0.0), vec3(1.0));
  float tStart = max(0.0, -b - sqrt(disc));
  float tEnd = min(pathLen, -b + sqrt(disc));
  if (tEnd <= tStart) return AerialPerspectiveResult(vec3(0.0), vec3(1.0));
  float atmPathLen = tEnd - tStart;

  // Sun direction in the same planet-centered frame.
  vec3 sunDir = normalize((uAPWorldToPlanet * vec4(uAPSunWorldPos, 1.0)).xyz);


  vec3 inscatter = vec3(0.0);
  vec3 opticalDepth = vec3(0.0);

  // Phase functions (same as AtmosphereMesh; sun direction is constant along
  // the view ray so they're computed once outside the loop).
  float cosTheta   = dot(-dir, sunDir);
  float k = uAPMieK;
  float phMie      = (1.0 - k * k) / ((1.0 - k * cosTheta) * (1.0 - k * cosTheta));
  float phRayleigh = 0.75 * (1.0 + cosTheta * cosTheta);


  for (int i = 0; i < AP_SAMPLES; i++) {
    // Cluster samples at both endpoints to resolve dense near-surface layers.
    float a = 0.5 - 0.5 * cos(3.14159265358979 * float(i) / float(AP_SAMPLES));
    float b = 0.5 - 0.5 * cos(3.14159265358979 * float(i + 1) / float(AP_SAMPLES));
    float stepLen = atmPathLen * (b - a);
    vec3 sP = camP + dir * (tStart + atmPathLen * (a + b) * 0.5);
    float r = length(sP);
    float altitude = max(0.0, r - uAPPlanetRadius);
    vec3 density = atmDensities(altitude);

    // Skip samples outside the atmosphere shell — they contribute nothing.
    if (r > uAPShellRadius) continue;

    vec3 extinction = atmExtinction(density);
    vec3 weight = atmSegmentWeight(extinction, stepLen);

    // Local sun zenith at this sample (drives both terminator fade + LUT lookup).
    float cosLit = (r > 1e-6) ? dot(sP / r, sunDir) : 1.0;
    vec3 T_view = exp(-opticalDepth);
    vec3 T_sun = atmSunTransmittance(sP, sunDir);

    // Single-scatter contribution from sun.
    vec3 ssContrib = T_view * T_sun * weight * atmScattering(density, phRayleigh, phMie);
    // Multi-scatter contribution from the LUT — phase already baked into ψ.
    float altNormForLUT = altitude / max(1e-6, uAPShellRadius - uAPPlanetRadius);
    vec2 lutUV = vec2(cosLit * 0.5 + 0.5, altNormForLUT);
#ifdef COSMOLABE_ATM_ATLAS
    vec3 psi = texture2D(uAtmAtlas, atmAtlasUv(uAtmAtlasMultiScatter, lutUV)).rgb;
#else
    vec3 psi = texture2D(uAPMultiScatterLUT, lutUV).rgb;
#endif
    vec3 msContrib = T_view * psi * atmScatteringSum(density) * weight;

    // Visibility belongs to each atmospheric sample, not the surface fragment.
    // Keep extinction in the umbra; the ambient LUT uses local visibility as
    // an approximation until spatial multiple scattering is available.
    vec3 sampleWorld = (uAPPlanetToWorld * vec4(sP / uAPModelUnitScale, 1.0)).xyz;
    float visibility = computeEclipseVisibility(sampleWorld) * computeRingVisibility(sampleWorld);
    inscatter += (ssContrib + msContrib) * visibility;
    opticalDepth += extinction * stepLen;
  }

  vec3 color = uAPLightColor * inscatter;

  // Physically correct view transmittance — no floor.
  vec3 viewT = exp(-opticalDepth);


  // Suppress negligible foreground haze while retaining orbital paths.
  float distGate = smoothstep(0.0, 0.5 / uAtmMieInvH, atmPathLen);
  float effStrength = uAPStrength * distGate;

  // Keep short foreground paths clear while retaining orbital paths through the atmosphere.
  color *= effStrength;
  return AerialPerspectiveResult(color, mix(vec3(1.0), viewT, effStrength));
}
`;

export type AerialPerspectiveUniforms = AtmosphereProfileUniforms & ShadowUniforms & RingShadowUniforms & AtmosphereLUTAtlasUniforms & {
  uAPCameraWorldPos:    { value: THREE.Vector3 };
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
    uAPCameraWorldPos:  { value: new THREE.Vector3() },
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
  shader.vertexShader = 'varying vec3 vAPWorldPos;\n' +
    shader.vertexShader.replace(
      '#include <project_vertex>',
      '#include <project_vertex>\nvAPWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;',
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
    shader.fragmentShader.replace(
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
 * Incident atmospheric light only, for vehicles and models in or near a body's
 * atmosphere (#209): the same Sun extinction and sky irradiance as that body's
 * terrain, without view transport. Planet visibility stays with the model's
 * eclipse injection, so the direct Sun gets extinction only. Only the `uAP*` / `uAtm*` uniforms are
 * taken: the body's eclipse uniforms must not overwrite the model's own.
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
  if (!shader.fragmentShader.includes('#include <lights_fragment_begin>')) return;
  for (const [key, value] of Object.entries(uniforms)) {
    if (key.startsWith('uAP') || key.startsWith('uAtm')) shader.uniforms[key] = value;
  }
  injectWorldPosition(shader);
  injectIncidentLight(shader, 'computeSurfaceSunTransmittance(vAPWorldPos)' + (terrainVisibility ? ' * uTerrainSunVisibility' : ''));
  shader.fragmentShader = '#define AP_MODEL_RECEIVER\n' + atmosphereLUTAtlasDefine(uniforms) + (terrainVisibility ? '#define COSMOLABE_TERRAIN_VISIBILITY_DIRECT\n' : '')
    + ATMOSPHERE_INCIDENT_LIGHT_GLSL + shader.fragmentShader;
}
