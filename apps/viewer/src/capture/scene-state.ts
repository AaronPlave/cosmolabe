/**
 * What a capture request can change in a loaded scene, read just after loading
 * and put back before the scene is used again (issue #494, docs/capture.md).
 * The two readings are compared, so that something put back wrongly costs a
 * reload and never a wrong picture.
 */
import * as THREE from 'three';
import { CameraModeName, type SolarExposureMetadata, type SolarExposurePolicy } from '@cosmolabe/three';
import { createViewerControl } from '../lib/viewer-control';
import { getRenderer, selectBody, setCameraMode, setDisplayOption, setFov, setTimeRate, vs, DISPLAY_OPTIONS, type DisplayOption } from '../lib/viewer-state.svelte';

const TIMELINE = ['scrubMin', 'scrubMax', 'scrubBaseMin', 'scrubBaseMax', 'scrubBaseIsMission'] as const;
const LAYER_STATE = {
  trajectories: 'showTrajectories', labels: 'showLabels', grid: 'showGrid', axes: 'showAxes', sensors: 'showSensors', sensorLabels: 'showSensorLabels',
} as const satisfies Record<DisplayOption, keyof typeof vs>;

export interface SceneState {
  et: number;
  rate: number;
  playing: boolean;
  camera: { position: number[]; target: number[]; up: number[]; fov: number };
  origin: string | null;
  /** What the panels call tracked: the viewer keeps it beside the camera's own. */
  trackedName: typeof vs.trackedBodyName;
  tracked: string | null;
  lookAt: string | null;
  mode: CameraModeName;
  selected: string | null;
  bodyInfoOpen: boolean;
  layers: Record<DisplayOption, boolean>;
  sensorFrustumMode: typeof vs.sensorFrustumMode;
  timeline: Pick<typeof vs, typeof TIMELINE[number]>;
  /** A view request may set it. */
  exposure: SolarExposurePolicy;
  enhancedStars: boolean;
  /** Null unless something is drawing a detector's view. */
  instrument: string | null;
  /** The viewer's own snapshot script: imagery, basemaps, grids, places, measurements, searches and the like. */
  everythingElse: string;
}

const exposurePolicy = ({ mode, multiplier, compensation }: SolarExposureMetadata): SolarExposurePolicy =>
  (mode === 'fixed-reference' ? { mode, multiplier } : mode === 'automatic' ? { mode, compensation } : { mode });

export function sceneState(): SceneState {
  const r = getRenderer()!;
  const { cameraController: cc, camera, timeController: tc } = r;
  return {
    et: tc.et, rate: tc.rate, playing: tc.playing,
    camera: { position: camera.position.toArray(), target: cc.controls.target.toArray(), up: camera.up.toArray(), fov: camera.fov },
    origin: cc.originBody?.body.name ?? null, trackedName: vs.trackedBodyName, tracked: cc.trackedBody?.body.name ?? null, lookAt: cc.lookAtBody?.body.name ?? null, mode: cc.mode,
    selected: vs.selectedBodyName, bodyInfoOpen: vs.bodyInfoOpen,
    layers: Object.fromEntries(DISPLAY_OPTIONS.map(id => [id, vs[LAYER_STATE[id]]])) as Record<DisplayOption, boolean>,
    sensorFrustumMode: vs.sensorFrustumMode,
    timeline: Object.fromEntries(TIMELINE.map(k => [k, vs[k]])) as SceneState['timeline'],
    exposure: exposurePolicy(r.getSolarExposureMetadata()),
    enhancedStars: r.enhancedStars,
    instrument: r.getInstrumentViewInfo()?.sensor ?? null,
    everythingElse: createViewerControl().snapshot().split('\n').filter(line => !/^(setTime|setCamera|setFov) /.test(line)).join('\n'),
  };
}

/** Everything but the clock's epoch, which a streamed scene has to wait for. */
export function restoreScene(state: SceneState): void {
  const r = getRenderer()!;
  const { cameraController: cc } = r;
  const mesh = (name: string | null) => (name === null ? null : r.getBodyMesh(name) ?? null);
  setTimeRate(state.rate);
  selectBody(state.selected);
  vs.bodyInfoOpen = state.bodyInfoOpen;
  r.setSolarExposurePolicy(state.exposure);
  r.enhancedStars = state.enhancedStars;
  for (const id of DISPLAY_OPTIONS) if (vs[LAYER_STATE[id]] !== state.layers[id]) setDisplayOption(id, state.layers[id], { persist: false });
  if (vs.sensorFrustumMode !== state.sensorFrustumMode) {
    r.setSensorFrustumMode(state.sensorFrustumMode);
    vs.sensorFrustumMode = state.sensorFrustumMode;
  }
  const { position, target, up, fov } = state.camera;
  const vector = (v: number[]) => new THREE.Vector3().fromArray(v);
  cc.establishView({ position: vector(position), target: vector(target), up: vector(up) }, { origin: mesh(state.origin), track: mesh(state.tracked), lookAt: mesh(state.lookAt) });
  vs.trackedBodyName = state.trackedName;
  if (state.mode !== CameraModeName.FREE_ORBIT) setCameraMode(state.mode);
  setFov(fov, { persist: false });
  Object.assign(vs, state.timeline);
}

/** The names of what is not the same. Positions may differ by rounding: a part in 10⁹ of the camera's distance. */
export function differences(before: SceneState, after: SceneState): string[] {
  const reach = Math.hypot(...before.camera.position.map((v, i) => v - before.camera.target[i]));
  const near = (a: number[], b: number[], tolerance: number) => a.every((v, i) => Math.abs(v - b[i]) <= tolerance);
  const out: string[] = (Object.keys(before) as (keyof SceneState)[])
    .filter(k => k !== 'camera' && k !== 'everythingElse' && JSON.stringify(before[k]) !== JSON.stringify(after[k]));
  const lines = [before, after].map(s => s.everythingElse.split('\n'));
  // Relief settings first exist once a body's terrain has described itself, which may be after loading. No request sets them.
  const described = (line: string) => {
    const body = /^setSurfaceAppearance (?:"(?:[^"\\]|\\.)*"|\S+) /.exec(line)?.[0];
    return !!body && !lines[0].some(l => l.startsWith(body));
  };
  out.push(...lines[0].filter(l => !lines[1].includes(l)), ...lines[1].filter(l => !lines[0].includes(l) && !described(l)));
  const { camera: a } = before, { camera: b } = after;
  if (!near(a.position, b.position, 1e-9 * reach) || !near(a.target, b.target, 1e-9 * reach) || !near(a.up, b.up, 1e-9) || a.fov !== b.fov) out.push('camera');
  return out;
}
