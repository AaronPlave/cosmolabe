/**
 * Files read on demand of which the page can say whether a picture was made
 * from them (issue #494, `data` in docs/capture.md): once cached they are
 * drawn without being asked for again. Only where that is certain. A scene
 * that read anything else after loading is loaded again for the next picture.
 */
import type { UniverseRenderer } from '@cosmolabe/three';
import { bodyInView, sceneBodies } from './view-readiness';

export interface DrawnSource { address: string; /** `address` is only what the addresses start with. */ below?: boolean; used: boolean }

const absolute = (url: string) => new URL(url, document.baseURI).href;

export function drawnSources(renderer: UniverseRenderer, mode: 'scene' | 'instrument'): DrawnSource[] {
  const { observationProjections } = renderer;
  // A detector camera draws surfaces without the images projected on them.
  const images = observationProjections.statuses().flatMap(({ id, display }): DrawnSource[] => {
    const url = observationProjections.imageUrl(id);
    return url === null ? [] : [{ address: absolute(url), used: mode === 'scene' && display === 'drawn' }];
  });
  // A globe whose streamed surface is one global image: it is all of the surface, or not drawn at all.
  const globes = sceneBodies(renderer).flatMap((bm): DrawnSource[] => {
    const { imagery, terrain, surfaceTiles } = (bm.body.geometryData ?? {}) as Record<string, unknown>;
    const layers = (Array.isArray(imagery) ? imagery : imagery ? [imagery] : []) as { url?: unknown; bounds?: unknown }[];
    const [{ url, bounds } = {}] = layers;
    if (!bm.hasTerrain || terrain || surfaceTiles || layers.length !== 1 || typeof url !== 'string' || bounds || !/^[^{]+\/[^{]*\{/.test(url)) return [];
    return [{ address: absolute(url.slice(0, url.indexOf('{'))), below: true, used: bodyInView(renderer, bm) && bm.surfaceTransitionState === 'streamed' }];
  });
  return [...images, ...globes];
}
