/** Sample an east-positive, planetocentric map on the existing DSK triangles. */
export function injectDskBaseMap(
  shader: { vertexShader: string; fragmentShader: string; uniforms: Record<string, unknown> },
  enabled: { value: number },
): void {
  shader.uniforms.dskBaseMapEnabled = enabled;
  const varying = 'varying vec3 vDskBodyPosition;\n';
  shader.vertexShader = varying + shader.vertexShader.replace('#include <begin_vertex>',
    '#include <begin_vertex>\nvDskBodyPosition = position;');
  shader.fragmentShader = varying + 'uniform float dskBaseMapEnabled;\n' + shader.fragmentShader.replace('#include <map_fragment>', `
    vec3 dskP = vDskBodyPosition;
    // GLSL's two-argument atan has undefined results for x = 0 on some GPUs.
    float dskX = abs(dskP.x) < 1e-12 ? 1e-12 : dskP.x;
    vec2 dskUv = vec2(atan(dskP.y, dskX) / (2.0 * PI),
      0.5 - atan(dskP.z, max(length(dskP.xy), 1e-12)) / PI);
    // Remove the one-turn discontinuity from mip gradients at the antimeridian.
    vec2 dskDx = dFdx(dskUv);
    vec2 dskDy = dFdy(dskUv);
    dskDx.x -= round(dskDx.x);
    dskDy.x -= round(dskDy.x);
    vec4 dskSample = textureGrad(map, dskUv, dskDx, dskDy);
    diffuseColor.rgb = mix(diffuseColor.rgb, dskSample.rgb, dskSample.a * dskBaseMapEnabled);
  `);
}
