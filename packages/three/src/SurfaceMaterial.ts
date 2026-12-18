/** Catalog override for the reflectance of a globe or its streamed terrain. */
export type SurfaceMaterial = 'standard' | 'matte';

export function usesMatteSurface(override: unknown, defaultMatte: boolean): boolean {
  return override === 'matte' || (override !== 'standard' && defaultMatte);
}

export const MATTE_SURFACE_CACHE_KEY = '_surface_matte';

/** Dry planetary surfaces use the existing diffuse response without Three.js's
 * generic dielectric highlight. Other shader stages still operate on the result. */
export function injectMatteSurfaceIntoShader(shader: { fragmentShader: string }): void {
  const specular = 'vec3 totalSpecular = reflectedLight.directSpecular + reflectedLight.indirectSpecular;';
  if (!shader.fragmentShader.includes(specular)) throw new Error('Matte surface: Three.js specular term changed.');
  shader.fragmentShader = '#define SURFACE_MATTE\n'
    + shader.fragmentShader.replace(specular, 'vec3 totalSpecular = vec3(0.0);');
}
