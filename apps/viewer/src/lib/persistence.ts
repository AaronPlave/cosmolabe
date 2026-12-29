import type { BodyMesh, ImageryInterpolation, SensorFrustumMode } from '@cosmolabe/three';
import { normalizeGridSettings, type GridSettings } from '@cosmolabe/control';
/**
 * Layout & display settings persistence via localStorage.
 */

const STORAGE_KEY = 'cosmolabe-viewer-prefs';

export interface ViewerPrefs {
  showTrajectories: boolean;
  showLabels: boolean;
  showGrid: boolean;
  grid: GridSettings;
  showAxes: boolean;
  showSensors: boolean;
  sensorFrustumMode: SensorFrustumMode | null;
  showSensorLabels: boolean;
  lightingMode: 'natural' | 'shadow' | 'flood';
  /** Terrain-cast solar shadows (#205): the viewer's choice. `null` follows each catalog (off unless it sets `solarShadows`). */
  terrainShadowMode: 'off' | 'low' | 'medium' | 'high' | null;
  surfaceBasemaps: Record<string, string | null>;
  surfaceInterpolation: Record<string, Record<string, ImageryInterpolation>>;
  fov: number;
  /** Tools pinned to the rail, by registry id. `null` follows the defaults. */
  pinnedTools: string[] | null;
  /** The rail lists its tools by name instead of opening flyouts. */
  railExpanded: boolean;
  /** Groups folded in that list, by category id. Null until the user folds or opens one. */
  railFoldedGroups: string[] | null;
}

const DEFAULTS: ViewerPrefs = {
  showTrajectories: true,
  showLabels: true,
  showGrid: false,
  grid: normalizeGridSettings(),
  showAxes: false,
  showSensors: true,
  sensorFrustumMode: null,
  showSensorLabels: true,
  lightingMode: 'natural',
  terrainShadowMode: null,
  surfaceBasemaps: {},
  surfaceInterpolation: {},
  fov: 60,
  pinnedTools: null,
  railExpanded: false,
  railFoldedGroups: null,
};

export function loadPrefs(): ViewerPrefs {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULTS, grid: normalizeGridSettings() };
    const saved = JSON.parse(raw);
    const { dskBasemaps, ...current } = saved;
    return { ...DEFAULTS, ...current, grid: normalizeGridSettings(saved.grid),
      surfaceBasemaps: { ...dskBasemaps, ...current.surfaceBasemaps } };
  } catch {
    return { ...DEFAULTS, grid: normalizeGridSettings() };
  }
}

export function savePrefs(prefs: Partial<ViewerPrefs>): void {
  try {
    const current = loadPrefs();
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...current, ...prefs }));
  } catch {
    // localStorage unavailable — silently ignore
  }
}

export function surfaceBasemapPreferenceKey(mesh: BodyMesh): string {
  return JSON.stringify([mesh.body.naifId ?? mesh.body.name, mesh.bodyFixedFrame]);
}
