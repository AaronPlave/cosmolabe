/**
 * The spatial filter of an archive observation search, shown on its target
 * while Discover is open: the region that will be (or was) searched, the
 * picked points, and while the second corner is being chosen, the rectangle
 * to the pointer. Discover owns the state; ObservationRegionOverlay draws it.
 */
import type { SearchRegion, SurfaceLonLat } from './observation-search-region';

export interface RegionOverlay {
  body: string;
  region: SearchRegion | null;
  /** Picked corners or point, body-fixed, so camera movement keeps them in place. */
  points: SurfaceLonLat[];
  /** The rectangle to the pointer while a second corner is pending. */
  preview: SearchRegion | null;
  hover: SurfaceLonLat | null;
}

export const observationRegion = $state<{ overlay: RegionOverlay | null }>({ overlay: null });
