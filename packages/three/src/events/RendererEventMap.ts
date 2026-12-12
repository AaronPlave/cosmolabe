import type { ObservationSelection } from '../plugins/ObservationsVisualizer.js';
import type { UniverseEventMap } from '@cosmolabe/core';
import type { AssetProgress, InitialAssetsSummary } from '../AssetLoadTracker.js';
import type { SurfacePoint } from '../SceneHit.js';
import type { GeographicFeatureRef } from '../geographic/GeographicIndex.js';

/** Renderer events extend core Universe events with 3D-specific events. */
export interface RendererEventMap extends UniverseEventMap {
  'geographic:click': GeographicFeatureRef;
  'geographic:dblclick': GeographicFeatureRef;
  'geographic:hover': GeographicFeatureRef | null;
  /** The selected feature changed: a scene click, a host's `setSelected`, or a hide/filter/unload that removed it. */
  'geographic:select': GeographicFeatureRef | null;
  /**
   * Emitted immediately on a single-click of a body (no debounce — selection
   * shouldn't feel laggy). Note: a double-click will fire `body:click` once or
   * twice followed by `body:dblclick`, since browsers don't suppress the
   * native click events that precede a dblclick. Design selection handlers to
   * be idempotent (re-applying the same selection should be a no-op) so the
   * extra click events don't matter. Only emitted when a body is actually
   * picked — empty-space clicks produce no event.
   */
  'scene:click': Record<string, never>;
  'body:click': { bodyName: string; et: number; screenX: number; screenY: number; observation?: ObservationSelection };
  /** A visible scene event marker was selected with a click or tap. */
  'event:click': { id: string; queryId: string; et: number };
  /**
   * Transient in-scene preview; never changes time or selection. `et` is
   * where an interval's span was hit when the hover began (absent for glyphs).
   */
  'event:hover': { id: string; queryId: string; boundary?: 'start' | 'end'; et?: number } | null;
  /** Emitted on double-click of a body or label. Consumer decides what to do (flyTo, show info, etc.) */
  'body:dblclick': { bodyName: string; et: number; screenX: number; screenY: number; observation?: ObservationSelection };
  /** @deprecated Use 'body:dblclick' instead. Still emitted for backward compat. */
  'body:picked': { bodyName: string; et: number };
  'observations:changed': { removed: readonly string[]; updated: readonly string[] };
  'observation:hover': { observation: ObservationSelection; x: number; y: number } | null;
  /** Effective body hover changed. Programmatic hover takes precedence over pointer hover. */
  'body:hovered': { bodyName: string | null };
  /** Point Probe: the surface point under the pointer while probing, or null off any probeable surface. */
  'probe:hover': SurfacePoint | null;
  /** Point Probe: the pinned point changed (a click or tap pinned one, or it was cleared with null). */
  'probe:pin': SurfacePoint | null;
  /**
   * The active instrument view's sensor changed through `setInstrumentView`, or
   * was cleared with null. Not emitted for the temporary activation the
   * full-canvas Instrument camera mode makes on its own.
   */
  'instrument:sensor': { sensor: string | null };
  'camera:targetChanged': { bodyName: string | null };
  'renderer:resize': { width: number; height: number };
  /** Initial model/texture/trajectory-cache work progressing. `total` grows while
   *  loading — a `.cmod`'s material textures only join the count once its mesh
   *  has parsed. */
  'assets:progress': AssetProgress;
  /** The catalog's initial models, textures and trajectory caches have all
   *  loaded or failed. This, not the constructor returning, is when the scene
   *  looks like itself. Assets that stream in later are not part of it. */
  'assets:ready': InitialAssetsSummary;
}
