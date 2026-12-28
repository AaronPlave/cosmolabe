import * as THREE from 'three';

/**
 * The three static atmosphere tables packed into one texture (#428), for the
 * shaders aerial perspective is injected into (terrain, body and model
 * materials), where every sampler counts against the 16 fragment texture units
 * of WebGL 2. Those programs sample the transmittance, multiple-scattering and
 * sky-irradiance tables through one `uAtmAtlas` sampler instead of three.
 *
 * Layout, in texels, from each source's own size (bottom-left origin, as GL
 * and three's UVs have it):
 *
 *   row 0  transmittance (256×64) | multiple scattering (32×32)
 *   row 1  sky irradiance (6 tiles of 64×16 = 384×16)
 *
 * so 384×80 for the production tables. Every table keeps its own resolution
 * and sits on whole texels, and each is copied texel for texel (texelFetch into
 * a viewport the table's size), so the atlas holds the same half floats. Reads
 * clamp half a texel inside their table (`atmAtlasUv` in ATMOSPHERE_PROFILES_GLSL),
 * which is what clamp-to-edge does at a table's own border and keeps bilinear
 * filtering from reaching a neighbouring table: a tap reads what it read from
 * the table's own texture.
 *
 * The tables are built once, in the AtmosphereMesh constructor, and never
 * rebuilt, so the atlas is too. The sky shell, the LUT builders, the sky-view
 * LUT and the Sun keep sampling the separate tables.
 */

/** A table's place in the atlas, in texels. */
export interface AtlasRect { x: number; y: number; width: number; height: number }

export interface AtmosphereLUTAtlasLayout {
  width: number;
  height: number;
  transmittance: AtlasRect;
  multiScatter: AtlasRect;
  skyIrradiance: AtlasRect;
}

export type AtlasTable = 'transmittance' | 'multiScatter' | 'skyIrradiance';
export const ATLAS_TABLES: readonly AtlasTable[] = ['transmittance', 'multiScatter', 'skyIrradiance'];

type Size = { width: number; height: number };

/** Where each table goes: transmittance and multiple scattering side by side, sky irradiance above them. */
export function atmosphereLUTAtlasLayout(sizes: Record<AtlasTable, Size>): AtmosphereLUTAtlasLayout {
  for (const table of ATLAS_TABLES) {
    const { width, height } = sizes[table];
    if (!(Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0)) {
      throw new Error(`Atmosphere LUT atlas: ${table} table has no size (${width}×${height}).`);
    }
  }
  const t = sizes.transmittance, m = sizes.multiScatter, s = sizes.skyIrradiance;
  const row0 = Math.max(t.height, m.height);
  return {
    width: Math.max(t.width + m.width, s.width),
    height: row0 + s.height,
    transmittance: { x: 0, y: 0, width: t.width, height: t.height },
    multiScatter: { x: t.width, y: 0, width: m.width, height: m.height },
    skyIrradiance: { x: 0, y: row0, width: s.width, height: s.height },
  };
}

/** A rect in atlas UV: (x, y, width, height), as the shader's `vec4` takes it. */
export function atlasUvRect(rect: AtlasRect, layout: Pick<AtmosphereLUTAtlasLayout, 'width' | 'height'>): THREE.Vector4 {
  return new THREE.Vector4(rect.x / layout.width, rect.y / layout.height, rect.width / layout.width, rect.height / layout.height);
}

/** The atlas uniforms of `makeAerialPerspectiveUniforms`; setting `uAtmAtlas` selects the atlas variant. */
export interface AtmosphereLUTAtlasUniforms {
  uAtmAtlas: { value: THREE.Texture | null };
  uAtmAtlasSize: { value: THREE.Vector2 };
  uAtmAtlasTransmittance: { value: THREE.Vector4 };
  uAtmAtlasMultiScatter: { value: THREE.Vector4 };
  uAtmAtlasSkyIrradiance: { value: THREE.Vector4 };
}

const BLIT_VERTEX = /* glsl */ `
void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }
`;
// Texel for texel: the viewport is the table's rect, so the fragment's offset in it is the source texel.
const BLIT_FRAGMENT = /* glsl */ `
precision highp float;
precision highp sampler2D;
uniform sampler2D uSource;
uniform vec2 uOrigin;
void main() { gl_FragColor = texelFetch(uSource, ivec2(gl_FragCoord.xy - uOrigin), 0); }
`;

export class AtmosphereLUTAtlas {
  readonly target: THREE.WebGLRenderTarget;
  readonly layout: AtmosphereLUTAtlasLayout;
  /** Atlas size in texels. */
  readonly size: THREE.Vector2;
  /** Each table's rect in atlas UV (x, y, width, height). */
  readonly transmittance: THREE.Vector4;
  readonly multiScatter: THREE.Vector4;
  readonly skyIrradiance: THREE.Vector4;

  constructor(renderer: THREE.WebGLRenderer, sources: Record<AtlasTable, THREE.Texture>) {
    const size = (table: AtlasTable): Size => {
      const image = sources[table].image as Size | null | undefined;
      return { width: image?.width ?? 0, height: image?.height ?? 0 };
    };
    this.layout = atmosphereLUTAtlasLayout({
      transmittance: size('transmittance'), multiScatter: size('multiScatter'), skyIrradiance: size('skyIrradiance'),
    });
    const { width, height } = this.layout;
    this.size = new THREE.Vector2(width, height);
    this.transmittance = atlasUvRect(this.layout.transmittance, this.layout);
    this.multiScatter = atlasUvRect(this.layout.multiScatter, this.layout);
    this.skyIrradiance = atlasUvRect(this.layout.skyIrradiance, this.layout);
    this.target = new THREE.WebGLRenderTarget(width, height, {
      format: THREE.RGBAFormat,
      type: THREE.HalfFloatType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
      generateMipmaps: false,
      depthBuffer: false,
      stencilBuffer: false,
    });
    this.blit(renderer, sources);
  }

  get texture(): THREE.Texture { return this.target.texture; }

  /** One draw per table, each confined to its rect by viewport and scissor. */
  private blit(renderer: THREE.WebGLRenderer, sources: Record<AtlasTable, THREE.Texture>): void {
    const material = new THREE.ShaderMaterial({
      uniforms: { uSource: { value: null as THREE.Texture | null }, uOrigin: { value: new THREE.Vector2() } },
      vertexShader: BLIT_VERTEX,
      fragmentShader: BLIT_FRAGMENT,
      blending: THREE.NoBlending,
      depthTest: false,
      depthWrite: false,
    });
    const quad = new THREE.PlaneGeometry(2, 2);
    const mesh = new THREE.Mesh(quad, material);
    mesh.frustumCulled = false;
    const scene = new THREE.Scene();
    scene.add(mesh);
    const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, -1, 1);
    const previousTarget = renderer.getRenderTarget();
    const previousFace = renderer.getActiveCubeFace();
    const previousMip = renderer.getActiveMipmapLevel();
    const previousAutoClear = renderer.autoClear;
    const target = this.target;
    // Scissored too: a clear (autoClear, or anyone's) must not reach the tables already copied.
    renderer.autoClear = false;
    target.scissorTest = true;
    try {
      for (const table of ATLAS_TABLES) {
        const { x, y, width, height } = this.layout[table];
        target.viewport.set(x, y, width, height);
        target.scissor.set(x, y, width, height);
        material.uniforms.uSource.value = sources[table];
        material.uniforms.uOrigin.value.set(x, y);
        renderer.setRenderTarget(target); // applies this target's viewport and scissor
        renderer.render(scene, camera);
      }
    } finally {
      target.viewport.set(0, 0, target.width, target.height);
      target.scissor.set(0, 0, target.width, target.height);
      target.scissorTest = false;
      renderer.setRenderTarget(previousTarget, previousFace, previousMip);
      renderer.autoClear = previousAutoClear;
      quad.dispose();
      material.dispose();
    }
  }

  /** Point aerial-perspective uniforms at the atlas: their injections then compile the one-sampler variant. */
  bindUniforms(uniforms: AtmosphereLUTAtlasUniforms): void {
    uniforms.uAtmAtlas.value = this.target.texture;
    uniforms.uAtmAtlasSize.value.copy(this.size);
    uniforms.uAtmAtlasTransmittance.value.copy(this.transmittance);
    uniforms.uAtmAtlasMultiScatter.value.copy(this.multiScatter);
    uniforms.uAtmAtlasSkyIrradiance.value.copy(this.skyIrradiance);
  }

  dispose(): void {
    this.target.dispose();
  }
}
