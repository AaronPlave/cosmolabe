import { NearestFilter, type Texture } from 'three';
import type { TiledImageOverlay } from '3d-tiles-renderer/three/plugins';

/** Select nearest sampling during both regional composition and globe drawing. */
export function useNearestOverlaySampling(overlay: TiledImageOverlay): void {
  // The tiled overlay's region cache owns both the composer and the textures it returns.
  const { regionImageSource: region } = overlay as unknown as {
    regionImageSource: {
      fetchItem(keys: number[], signal: AbortSignal): Promise<Texture>;
      tileComposer: {
        context: CanvasRenderingContext2D;
        setTarget(texture: Texture, bounds: number[]): void;
      };
    };
  };
  const composer = region.tileComposer;
  const setTarget = composer.setTarget.bind(composer);
  composer.setTarget = (texture, bounds) => {
    setTarget(texture, bounds);
    composer.context.imageSmoothingEnabled = false;
  };
  const fetchItem = region.fetchItem.bind(region);
  region.fetchItem = async (keys, signal) => {
    const texture = await fetchItem(keys, signal);
    texture.magFilter = NearestFilter;
    texture.minFilter = NearestFilter;
    texture.needsUpdate = true;
    return texture;
  };
}
