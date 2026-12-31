import { ECLIPSE_VISIBILITY_GLSL } from './EclipseShadow.js';
import { RING_VISIBILITY_GLSL } from './RingShadow.js';

/** What the view integral needs from the shell's uniforms, for the shell and for its sky table. */
export const SHELL_AIR_GLSL = /* glsl */ `
uniform mat4 uAtmModelToWorld;
uniform sampler2D uMultiScatterLUT;
${ECLIPSE_VISIBILITY_GLSL}
${RING_VISIBILITY_GLSL}
vec3 atmMultiScatter(vec2 uv) { return texture2D(uMultiScatterLUT, uv).rgb; }
float atmSampleVisibility(vec3 point) {
  vec3 world = (uAtmModelToWorld * vec4(point, 1.0)).xyz;
  return computeEclipseVisibility(world) * computeRingVisibilityInAir(world);
}
`;
