import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { Body, FixedPointTrajectory, Universe, catalogTimeParser, type Observation } from '@cosmolabe/core';
import type { ArchiveObservation } from '@cosmolabe/interop';
import { ObservationProjectionLayer, ObservationsVisualizer, TimeController, UniverseRenderer } from '@cosmolabe/three';
import type { ObservationArchiveProvider } from '../../embed-api';
import { archiveObservationSource, archiveSceneRow, automaticObservationSource, isAutomaticSource, materializeArchiveObservation } from '../observation-archives';
import {
  autoDiscovery, autoDiscoveryHost, autoDiscoverySnapshot, autoDiscoverySource, autoObservationFocus, dismissAutoObservation, jumpToAutoObservation, keepAutoObservation, removeArchiveObservation, restoreAutoObservations, setAutoDiscovery, updateAutoDiscovery,
} from '../observation-auto.svelte';
import { automaticTrack, unsearched, withoutAutomaticRecords } from '../observation-auto-track';
import { observationProjectionControl } from '../observation-projection-control';
import { emit, vs } from '../viewer-state.svelte';

const state = vi.hoisted(() => ({ renderer: null as unknown, scene: 1 }));
vi.mock('../viewer-state.svelte', () => {
  const listeners = new Map<string, () => void>();
  return {
    getRenderer: () => state.renderer, sceneId: () => state.scene,
    setTime: (et: number) => (state.renderer as UniverseRenderer).timeController.setTime(et),
    vs: { sceneLoaded: true, observationImageMode: 'auto', showObservations: true, trackedBodyName: null, selectedObservation: null },
    onViewerEvent: (name: string, handler: () => void) => { listeners.set(name, handler); return () => {}; },
    emit: (name: string) => listeners.get(name)?.(),
  };
});
vi.mock('../observation-control.svelte', () => ({
  observationUtc: (et: number) => new Date(et * 1000 + Date.UTC(2000, 0, 1, 12)).toISOString().replace('T', ' ').replace('Z', ' UTC'),
  loadedObservations: () => {
    const renderer = state.renderer as UniverseRenderer & { records: Map<string, THREE.Object3D> };
    return [...renderer.records.keys()].map(name => ({ record: {
      productId: renderer.getObservation(name)!.groups[0]!.recordId, runtimeSource: renderer.runtimeObservationSource(name),
      ref: { observation: name } } }));
  },
}));

/** The renderer's own record, source and projection code over a scene with no WebGL context. */
function scene() {
  const universe = new Universe();
  universe.addBody(new Body({ name: 'Rhea', radii: [764, 764, 764], trajectory: new FixedPointTrajectory([0, 0, 0]),
    rotation: { sourceFrame: 'ECLIPJ2000', rotationAt: () => [1, 0, 0, 0] } }));
  const records = new Map<string, THREE.Object3D>();
  const meshes = new Map([['Rhea', { bodyFixedFrame: 'IAU_RHEA', body: universe.getBody('Rhea'), position: new THREE.Vector3(), quaternion: new THREE.Quaternion() }]]);
  const context = { universe, scaleFactor: 1e-6, getBodyMesh: (name: string) => meshes.get(name) };
  const renderer = Object.assign(Object.create(UniverseRenderer.prototype) as object, {
    universe, scene: new THREE.Scene(), _ctx: context, records, _standaloneObservations: records, _customVisuals: new Map(),
    _observations: new ObservationsVisualizer(), _observationSources: new Map(), _observationOwners: new Map(), _observationImageLoaders: new Map(),
    observationSourceRevision: 0, events: { emit: vi.fn() }, timeController: new TimeController(0),
    observationProjections: new ObservationProjectionLayer(1),
    bodyMeshes: meshes,
  }) as unknown as UniverseRenderer;
  return renderer;
}

const at = (iso: string) => catalogTimeParser()(iso);
const T0 = at('2010-03-02T17:00:00');
const record = (id: string, startTime: string, stopTime: string): ArchiveObservation =>
  ({ id, archive: 'Fixture', target: 'Rhea', startTime, stopTime, timeSystem: 'UTC' });
const records = [record('shot-1', '2010-03-02T17:00:20', '2010-03-02T17:00:21'), record('shot-2', '2010-03-02T17:01:00', '2010-03-02T17:01:01'),
  record('outline', '2010-03-02T17:00:20', '2010-03-02T17:00:30')];

function fixture() {
  const pixels = vi.fn(async () => ({ width: 8, height: 8, source: new Uint8Array(8 * 8 * 4) }));
  const provider: ObservationArchiveProvider = {
    id: 'fixture', name: 'Fixture', targets: ['Rhea'], defaults: { target: 'Rhea' }, supportsAllTargets: true,
    search: vi.fn(async q => {
      const inside = records.filter(r => r.startTime >= q.start!.slice(0, 19) && r.startTime < q.end!.slice(0, 19));
      return { records: inside, total: inside.length, more: false };
    }),
    inspect: async r => ({ availability: { surface: r.id === 'outline' ? 'footprint' : 'image', replay: 'none' } }),
    async load(r) {
      const group = { startEt: at(r.startTime), endEt: at(r.stopTime!), obsRate: 0, recordId: r.id };
      if (r.id === 'outline') {
        return { observation: { name: r.id, target: 'Rhea', groups: [group], coverage: { kind: 'footprint', polygonLonLat: [[[0, 0], [4, 0], [4, 4], [0, 0]]] } } as Observation };
      }
      const observation: Observation = { name: r.id, target: 'Rhea', coverage: { kind: 'unavailable' }, groups: [{ ...group, exposureEt: group.startEt,
        image: { url: 'https://example.com/a.img', provenance: 'observed',
          camera: { widthPx: 8, heightPx: 8, focalLengthPx: [8, 8], principalPointPx: [4, 4], calibrationSource: 'Fixture' },
          acquisition: { source: 'explicit', positionKm: [0, 0, 5000], cameraToTarget: [0, 1, 0, 0], frame: 'IAU_RHEA' } } }] };
      return { observation, image: { kind: 'loader', load: pixels } };
    },
  };
  return { provider, pixels };
}

vi.mock('../observation-archives/builtins', () => ({ defaultObservationProviders: () => state.renderer ? [active.provider, ...extra] : [] }));
let active: ReturnType<typeof fixture>;
let extra: ObservationArchiveProvider[] = [];

describe('automatic discovery in a scene', () => {
  let renderer: UniverseRenderer;
  beforeEach(() => {
    vi.useFakeTimers();
    active = fixture();
    state.renderer = renderer = scene();
    renderer.timeController.setRate(1);
    renderer.timeController.setTime(T0);
    renderer.observationProjections.setTime(T0);
  });
  afterEach(() => { emit('unload', {}); setAutoDiscovery(false); autoDiscovery.provider = ''; extra = []; vs.selectedObservation = null; vi.useRealTimers(); });

  /** The clock's part of a rendered frame. */
  const frame = () => {
    const { et } = renderer.timeController;
    renderer.observationProjections.setTime(et);
    for (const object of (renderer as unknown as { records: Map<string, THREE.Object3D> }).records.values()) {
      renderer.getObservationsVisualizer().updateObservation(object, et, renderer.getContext());
    }
  };
  const seek = async (seconds: number, wait = 4000) => {
    renderer.timeController.setTime(T0 + seconds);
    for (let t = 0; t < wait; t += 250) { frame(); await vi.advanceTimersByTimeAsync(250); }
  };
  const row = (id: string) => autoDiscoverySnapshot()!.rows.find(r => r.id === id)!;
  const name = (id: string) => [...(renderer as unknown as { records: Map<string, unknown> }).records.keys()]
    .find(key => renderer.getObservation(key)!.groups[0]!.recordId === id);
  const image = (id: string) => renderer.observationProjections.statuses().find(s => s.id.includes(id));

  it('is off by default and asks the archive for nothing', async () => {
    await vi.advanceTimersByTimeAsync(5000);
    updateAutoDiscovery();
    expect(autoDiscovery.enabled).toBe(false);
    expect(active.provider.search).not.toHaveBeenCalled();
    expect(autoDiscoverySnapshot()).toBeNull();
  });

  it('loads pixels before the shutter, draws at the shutter, and never moves the clock', async () => {
    setAutoDiscovery(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(isAutomaticSource(renderer.runtimeObservationSource(name('shot-1')!))).toBe(true);
    expect(image('shot-1')).toMatchObject({ state: 'ready', display: 'outside-display-window' });
    expect(active.pixels).toHaveBeenCalledTimes(2);
    expect(renderer.timeController.et).toBe(T0);
    await seek(20.5);
    expect(row('shot-1')).toMatchObject({ phase: 'open', result: 'image', image: 'resident' });
    // Wanted on screen. With no WebGL here it is not drawn, and is not said to be.
    expect(image('shot-1')!.display).toBe('not-ready');
    expect(row('shot-1')).toMatchObject({ shown: false, label: 'Preparing surface image' });
    expect(row('outline')).toMatchObject({ result: 'footprint', shown: true });
    expect(autoDiscoverySnapshot()!.metrics).toMatchObject({ placed: 3, resident: 2 });
    // Pins stay the user's.
    expect(renderer.getObservationsVisualizer().isPinned(name('outline')!, 0)).toBe(false);
    // The recorded shutter is untouched by the hold.
    expect(renderer.getObservation(name('shot-1')!)!.groups[0]).toMatchObject({ startEt: T0 + 20, endEt: T0 + 21 });
    await seek(40);
    expect(row('shot-1')).toMatchObject({ phase: 'past', label: 'Image ready' });
    expect(image('shot-1')!.display).toBe('outside-display-window');
    expect(row('outline').shown).toBe(false);
  });

  it('releases what it placed when turned off, and leaves the user’s records and pins', async () => {
    const mine = renderer.replaceObservationSource('archive:mine', [{ name: 'mine', target: 'Rhea', coverage: { kind: 'footprint', polygonLonLat: [[[0, 0], [1, 0], [1, 1], [0, 0]]] },
      groups: [{ startEt: T0, endEt: T0 + 1, obsRate: 0, recordId: 'mine' }] }])[0]!;
    renderer.getObservationsVisualizer().setPinned(mine, 0, true);
    setAutoDiscovery(true);
    await seek(20.5, 6000);
    expect(renderer.observationProjections.metrics.projections).toBe(2);
    setAutoDiscovery(false);
    expect(renderer.observationProjections.metrics).toMatchObject({ projections: 0, residentImageBytes: 0 });
    expect([...(renderer as unknown as { records: Map<string, unknown> }).records.keys()]).toEqual([mine]);
    expect(renderer.getObservationsVisualizer().isPinned(mine, 0)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps a record in place, with its pixels, when the user keeps it', async () => {
    setAutoDiscovery(true);
    await seek(20.5, 6000);
    const kept = keepAutoObservation('shot-1')!;
    expect(renderer.runtimeObservationSource(kept)).toBe(archiveObservationSource(active.provider, records[0]!));
    await seek(40);
    setAutoDiscovery(false);
    expect(image('shot-1')).toMatchObject({ visible: true, state: 'ready', displayWindow: {} });
    expect(active.pixels).toHaveBeenCalledTimes(2); // not fetched again
  });

  it('treats the scene’s own show, hide and remove controls as the user’s choice', async () => {
    setAutoDiscovery(true);
    await seek(10, 6000);
    // Show on surface (persistent) keeps it; Hide image puts it away for good.
    observationProjectionControl.setObservationProjection(image('shot-1')!.id, { timeDisplay: 'always' });
    observationProjectionControl.setObservationProjection(image('shot-2')!.id, { visible: false });
    renderer.replaceObservationSource(automaticObservationSource(active.provider, records[2]!), []);
    await seek(20.5, 6000);
    expect(isAutomaticSource(renderer.runtimeObservationSource(name('shot-1')!))).toBe(false);
    expect([name('shot-2'), name('outline')]).toEqual([undefined, undefined]);
    expect(autoDiscoverySnapshot()).toMatchObject({ dismissed: 2, rows: [] });
  });

  it('frees pixels while images are off, and does not take an image the user shows for its own', async () => {
    setAutoDiscovery(true);
    await seek(10, 6000);
    vs.observationImageMode = 'off';
    try {
      await vi.advanceTimersByTimeAsync(500);
      expect(renderer.observationProjections.metrics.projections).toBe(0);
      renderer.projectObservationImage({ observation: name('shot-1')!, recordId: 'shot-1', display: null });
      await vi.advanceTimersByTimeAsync(500);
      expect(isAutomaticSource(renderer.runtimeObservationSource(name('shot-1')!))).toBe(false);
    } finally { vs.observationImageMode = 'auto'; }
  });

  it('keeps to the shutter when every image is shown at all times', async () => {
    setAutoDiscovery(true);
    renderer.observationProjections.setDisplayMode('all');
    renderer.getObservationsVisualizer().setShowAll(true);
    renderer.getObservationsVisualizer().setShowAllTimes(true);
    await seek(10, 6000);
    expect(image('shot-1')).toMatchObject({ transient: true, state: 'ready', display: 'outside-display-window' });
    expect(renderer.observationCoverageVisible(name('outline')!)).toBe(false);
    // Kept, it is the user's, and follows the setting.
    keepAutoObservation('shot-1');
    expect(image('shot-1')).toMatchObject({ transient: false, display: 'not-ready' });
  });

  it('remembers what was hidden when turned off and on, and with another archive in between', async () => {
    const other = { ...active.provider, id: 'other', search: vi.fn(async () => ({ records: [], total: 0, more: false })) };
    extra = [other];
    setAutoDiscovery(true);
    await seek(10, 6000);
    dismissAutoObservation('shot-1');
    setAutoDiscovery(false);
    setAutoDiscovery(true);
    await seek(20.5, 6000);
    expect(autoDiscoverySnapshot()).toMatchObject({ dismissed: 1 });
    expect(name('shot-1')).toBeUndefined();
    autoDiscovery.provider = 'other';
    await seek(20.5);
    expect(other.search).toHaveBeenCalled();
    expect(autoDiscoverySnapshot()).toMatchObject({ dismissed: 0, rows: [] });
    autoDiscovery.provider = '';
    await seek(20.5, 6000);
    expect(name('shot-1')).toBeUndefined();
    expect(name('shot-2')).toBeDefined();
    restoreAutoObservations();
    await seek(20.5, 6000);
    expect(name('shot-1')).toBeDefined();
  });

  it('does not bring back a record the user removed while it was off, until the next scene', async () => {
    setAutoDiscovery(true);
    await seek(10, 6000);
    const kept = keepAutoObservation('shot-1')!;
    setAutoDiscovery(false);
    removeArchiveObservation(renderer, renderer.runtimeObservationSource(kept)!);
    expect(renderer.getObservation(kept)).toBeNull();
    setAutoDiscovery(true);
    await seek(20.5, 6000);
    expect(name('shot-1')).toBeUndefined();
    emit('unload', {});
    state.renderer = renderer = scene();
    await seek(10, 6000);
    expect(name('shot-1')).toBeDefined();
  });

  it('drops its work with the scene and starts afresh in the next one', async () => {
    let signal: AbortSignal | undefined;
    active.provider.search = vi.fn((_, s) => { signal = s; return new Promise<never>(() => {}); });
    setAutoDiscovery(true);
    await vi.advanceTimersByTimeAsync(500);
    state.renderer = null;
    emit('unload', {});
    expect(signal!.aborted).toBe(true);
    expect(autoDiscoverySnapshot()).toBeNull();
    active = fixture();
    state.renderer = renderer = scene();
    await seek(10, 6000);
    expect(autoDiscovery.enabled).toBe(true);
    expect(name('shot-1')).toBeDefined();
  });

  it('jumps to any exposure it knows of: by the shutter start until it is checked, then by its verified epoch', async () => {
    active.provider.inspect = () => new Promise(() => {});
    setAutoDiscovery(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(row('shot-2')).toMatchObject({ result: 'pending', epochEt: T0 + 60 });
    const selected = vs.selectedObservation;
    expect(jumpToAutoObservation('shot-2')).toBe(true);
    expect(renderer.timeController.et).toBe(T0 + 60);
    expect(autoObservationFocus()).toBe('shot-2');
    expect(vs.selectedObservation).toBe(selected);
    expect(jumpToAutoObservation('no such product')).toBe(false);
    // The fixture's epoch is given 0.4 s into the exposure.
    setAutoDiscovery(false);
    const { load } = active.provider;
    active.provider.inspect = async () => ({ availability: { surface: 'image', replay: 'none' } });
    active.provider.load = async (...args) => {
      const loaded = await load!(...args);
      return { ...loaded, observation: { ...loaded.observation, groups: loaded.observation.groups.map(g => ({ ...g, exposureEt: g.startEt + 0.4 })) } };
    };
    setAutoDiscovery(true);
    await seek(50, 6000);
    expect(row('shot-2').result).toBe('image');
    jumpToAutoObservation('shot-2');
    expect(renderer.timeController.et).toBeCloseTo(T0 + 60.4, 6);
  });

  it('gives the timeline every exposure from the first search, on one track that its records never touch', async () => {
    active.provider.inspect = () => new Promise(() => {});
    setAutoDiscovery(true);
    await vi.advanceTimersByTimeAsync(500);
    const lane = () => automaticTrack(autoDiscoverySource()!, autoDiscoverySnapshot()!.track, T0 - 100, T0 + 100);
    expect(lane().intervals.map(i => [i.recordId, i.startEt - T0, i.endEt - T0, i.detail])).toEqual([
      ['outline', 20, 30, 'Not checked'], ['shot-1', 20, 21, 'Not checked'], ['shot-2', 60, 61, 'Not checked']]);
    expect(lane().intervals.every(i => !i.observation)).toBe(true);
    setAutoDiscovery(false);
    expect([autoDiscoverySource(), autoDiscoverySnapshot()]).toEqual([null, null]);
    active.provider.inspect = async r => ({ availability: { surface: r.id === 'outline' ? 'footprint' : 'image', replay: 'none' } });
    setAutoDiscovery(true);
    await seek(20.5, 6000);
    const before = lane().intervals.map(i => i.label);
    const mark = (n: string) => ({ startEt: T0, endEt: T0 + 1, observation: { name: n } }) as never;
    const scene = [{ track: { id: 'observation-windows', label: 'Observations', color: '#fff', getIntervals: () => [] }, intervals: [mark(name('shot-1')!)] }];
    expect(withoutAutomaticRecords(scene, n => renderer.runtimeObservationSource(n))).toEqual([]);
    // Kept, it is on the scene's own track and no longer on this one.
    const kept = keepAutoObservation('shot-1')!;
    expect(withoutAutomaticRecords([{ ...scene[0]!, intervals: [mark(kept)] }], n => renderer.runtimeObservationSource(n))).toHaveLength(1);
    expect(before).toContain('shot-1 · Rhea');
    expect(lane().intervals.map(i => i.recordId)).toEqual(['outline', 'shot-2']);
  });

  it('asks nothing of the image layer, and publishes the same snapshot, while a paused scene stays as it is', async () => {
    setAutoDiscovery(true);
    await seek(20.5, 8000);
    const snapshot = autoDiscoverySnapshot();
    const set = vi.spyOn(renderer.observationProjections, 'setDisplayWindow');
    await vi.advanceTimersByTimeAsync(12_000);
    expect(autoDiscoverySnapshot()).toBe(snapshot);
    expect(set).not.toHaveBeenCalled();
  });

  it('goes by the bodies the archive finds in view, not by what an exposure was aimed at', () => {
    const { unplaceable } = autoDiscoveryHost(renderer, active.provider);
    const aimed = (target: string, surfaceTargets?: string[]) => unplaceable({ ...records[0]!, target, surfaceTargets });
    expect([aimed('Rhea'), aimed('Sky', ['Rhea', 'Saturn']), aimed('RHEA', [])]).toEqual([undefined, undefined, undefined]);
    expect(aimed('Sky', [])).toBe('Fixture lists no body’s surface in view.');
    expect(aimed('Sky', ['Titan', 'Saturn'])).toBe('Titan, Saturn are not in this scene.');
    expect(aimed('Titan')).toBe('Titan is not in this scene.');
  });

  it('shows an exposure aimed at the sky on the body it holds, keeps both names, and is the same record from either search', async () => {
    const [sky] = records;
    records[0] = { ...sky!, target: 'Sky', surfaceTargets: ['Rhea'] };
    active.provider.inspect = async () => ({ availability: { surface: 'image', replay: 'none' }, surfaceTarget: 'Rhea' });
    try {
      setAutoDiscovery(true);
      await seek(20.5, 6000);
      expect(row('shot-1')).toMatchObject({ result: 'image', image: 'resident', surfaceTarget: 'Rhea', record: { target: 'Sky' } });
      const kept = keepAutoObservation('shot-1')!;
      const mine = { target: renderer.getObservation(kept)!.target };
      const rows = new Map([[renderer.runtimeObservationSource(kept), mine]]);
      // The same record from an all-target search once checked, and from a search of its body.
      expect(archiveSceneRow(rows, active.provider, records[0]!, { surfaceTarget: 'Rhea' })).toBe(mine);
      expect(archiveSceneRow(rows, active.provider, { ...sky!, target: 'Rhea', archiveTarget: 'Sky' })).toBe(mine);
    } finally { records[0] = sky!; }
  });

  it('keeps a product the user has on one body apart from the body an all-target check finds', async () => {
    const both = { ...records[0]!, target: 'Sky', surfaceTargets: ['Dione', 'Rhea'] };
    renderer.getContext().universe.addBody(new Body({ name: 'Dione', radii: [561, 561, 561], trajectory: new FixedPointTrajectory([0, 0, 0]) }));
    const provider: ObservationArchiveProvider = { ...active.provider, load: undefined };
    const signal = new AbortController().signal;
    const add = (r: ArchiveObservation, surfaceTarget?: string, existing?: string) => materializeArchiveObservation(renderer, provider, r, { surfaceTarget }, signal, existing);
    const rows = () => new Map([...(renderer as unknown as { records: Map<string, unknown> }).records.keys()]
      .map(key => [renderer.runtimeObservationSource(key), { name: key, target: renderer.getObservation(key)!.target }]));
    const manual = await add({ ...both, target: 'Dione', archiveTarget: 'Sky', surfaceTargets: undefined });
    // Unchecked, it could be on either body, so no row is claimed. Checked on Rhea, Dione's is not its row.
    expect(archiveSceneRow(rows(), provider, both)).toBeUndefined();
    expect(archiveSceneRow(rows(), provider, both, { surfaceTarget: 'Rhea' })).toBeUndefined();
    expect(archiveSceneRow(rows(), provider, both, { surfaceTarget: 'Dione' })).toMatchObject({ name: manual, target: 'Dione' });
    // Adding it leaves the user's as it was. Checked on Dione, the same record is upgraded in place.
    const added = await add(both, 'Rhea');
    expect([...rows().values()].map(r => r.target).sort()).toEqual(['Dione', 'Rhea']);
    expect(await add(both, 'Dione', manual)).toBe(manual);
    expect(archiveSceneRow(rows(), provider, both, { surfaceTarget: 'Rhea' })).toMatchObject({ name: added });
    // A record aimed at a moon and found on another is not the one the user has on the first.
    const aimed = { ...both, id: 'aimed', target: 'Dione' };
    await add(aimed);
    expect(archiveSceneRow(rows(), provider, aimed, { surfaceTarget: 'Rhea' })).toBeUndefined();
  });

  it('gives up a source only to one that has no records yet', () => {
    const observation: Observation = { name: 'a', target: 'Rhea', coverage: { kind: 'unavailable' }, groups: [{ startEt: 0, endEt: 1, obsRate: 0, recordId: 'a' }] };
    const [first] = renderer.replaceObservationSource('one', [observation]);
    renderer.replaceObservationSource('two', [observation]);
    expect(renderer.adoptObservationSource('one', 'two')).toBe(false);
    expect(renderer.adoptObservationSource('none', 'three')).toBe(false);
    expect(renderer.adoptObservationSource('one', 'three')).toBe(true);
    expect([renderer.runtimeObservationSource(first!), renderer.runtimeObservationLabel(first!)]).toEqual(['three', 'a']);
  });

  it('finds the parts of a range that no search has covered', () => {
    const part = (startEt: number, endEt: number) => ({ startEt, endEt });
    expect(unsearched([], 0, 10)).toEqual([part(0, 10)]);
    expect(unsearched([part(-5, 2), part(4, 6)], 0, 10)).toEqual([part(2, 4), part(6, 10)]);
    expect(unsearched([part(-5, 20)], 0, 10)).toEqual([]);
    expect(unsearched([part(20, 30)], 0, 10)).toEqual([part(0, 10)]);
  });
});
