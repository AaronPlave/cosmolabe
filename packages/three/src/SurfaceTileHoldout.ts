/**
 * Enable this layer on a main-scene object that should stay visible in front of
 * streamed surface tiles. Surface tiles draw in their own pass after Pass 1's
 * depth is cleared, so without it they paint over everything Pass 1 drew. The
 * renderer writes the depth of objects on this layer into the tile pass before
 * the tiles draw. Tiles behind the object then leave its Pass 1 pixels alone, and
 * tiles in front of it still hide it. Only depth is written, so the object is not
 * drawn twice; its own material keeps its colour and blending.
 */
export const SURFACE_TILE_HOLDOUT_LAYER = 5;
