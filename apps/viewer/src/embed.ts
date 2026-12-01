/**
 * The Cosmolabe workspace as a library: the standalone viewer's own shell —
 * renderer, tool rail, timeline, panels, event finder, measurements — mounted
 * into any element of any page. The host needs no Svelte and no access to the
 * viewer's stores; it holds a `ViewerControl`, a mission-state manager and an
 * activity owner, all of which outlive catalog loads.
 *
 * One workspace per page: the viewer's stores are module singletons, so a
 * second concurrent mount is refused. `dispose()` releases everything — the
 * renderer and its WebGL context, workers, SPICE, subscriptions, panels,
 * selection, activities — and a later mount starts clean.
 *
 * Isolation: the workspace renders into a shadow root, so its reset and
 * component styles never reach the host page and the host's never reach it.
 * Only `@font-face` and `@property` rules go to the document (`embed-css.ts`).
 */
import { builtInAgentMetadata } from './lib/ask/public-metadata';
import { mount, unmount } from 'svelte';
import App from './App.svelte';
import css from './app.css?inline';
import cspiceWasmUrl from 'cspice-wasm/wasm/cspice.wasm?url';
import starsUrl from '../public/stars.bin?url';
import {
  MissionStateManager, etFromCalendarString, observationFromCosmographia, parseMissionActivities,
  type CatalogJson, type MissionActivity, type Observation,
} from '@cosmolabe/core';
import { createAgentTools, createCapabilityTools, type ViewerControl } from '@cosmolabe/control';
import type { ActivityConflict, CosmolabeViewer, HostObservationPick, HostSensorStateSpec, MountOptions, WorkspaceUi } from './embed-api';
import type { SensorActivityInterval } from '@cosmolabe/three';

const SENSOR_STATES = ['off', 'standby', 'acquiring'] as const;
import type * as Declared from './embed-types';
import { workspace, ALL_UI } from './lib/workspace.svelte';
import { setSceneHooks, disposeSession, getSpice } from './lib/loader';
import { createViewerControl } from './lib/viewer-control';
import { emit, etToUtcString, extendTimelineBase, getRenderer, getSceneUniverse, onViewerEvent, setScrubberWindow, vs } from './lib/viewer-state.svelte';
import { etToDate } from '@cosmolabe/core';

const etToIsoZ = (et: number) => etToDate(et).toISOString();
import { disposeAsk, setHostAskTransport } from './lib/ask/ask.svelte';
import { createHttpTransport } from './lib/ask/http-transport';
import { resetStores } from './lib/session.svelte';
import { splitShadowCss } from './lib/embed-css';
import { clearHostListeners, hostExt, onHostAction } from './lib/host-extension.svelte';
import { applyHostLayers, clearHostLayers, removeHostLayers, replaceHostLayers, watchTimeWindow } from './lib/host-layers.svelte';
import { closeTool, isToolOpen, openTool } from './lib/shell.svelte';
import type { HostContextAction, HostToolSpec } from './embed-api';

/** How often profiles resample while a host's mission state is changing. */
const MISSION_STATE_RESAMPLE_MS = 1000;

interface AppExports {
  loadForHost(entryUrl: string, name: string, fetcher?: (url: string) => Promise<CatalogJson>): Promise<void>;
}

/** `loadCatalog` loaded the scene, but some host owners' activities clash with its records and are not shown in it. */
class ActivityConflictError extends Error {
  override readonly name = 'ActivityConflictError';
  constructor(readonly conflicts: readonly ActivityConflict[]) {
    super(`Host activities not shown in this scene: ${conflicts.map((c) => `${c.owner} (${c.message})`).join('; ')}`);
  }
}
ActivityConflictError satisfies typeof Declared.ActivityConflictError;

const EMBED_DEFAULT_UI: WorkspaceUi = { ...ALL_UI, catalogBrowser: false, homeScreen: false, autoInspect: false };
const HOST_OWNER = (owner: string) => `host:${owner}`;

let active: CosmolabeViewer | null = null;

/**
 * Mount the complete workspace into `container`, which it fills. The
 * container should have a size; the workspace follows it as it resizes.
 */
export async function mountCosmolabe(container: HTMLElement, options: MountOptions = {}): Promise<CosmolabeViewer> {
  if (active) throw new Error('A Cosmolabe workspace is already mounted on this page; dispose it before mounting another.');
  if (!(container instanceof HTMLElement)) throw new TypeError('mountCosmolabe needs a container element');
  let viewer!: CosmolabeViewer;
  active = { dispose: async () => {} } as CosmolabeViewer; // claimed while mounting
  // What a mount that fails part-way must release, newest first.
  const undo: (() => unknown)[] = [];

  try {
    // Sources first: an invalid one fails the mount before the page is touched
    // (an earlier valid source's subscription is released by `undo`).
    const manager = new MissionStateManager();
    undo.push(() => manager.dispose());
    for (const source of options.missionState ?? []) manager.addSource(source);
    const shadow = container.shadowRoot ?? container.attachShadow({ mode: 'open' });
    shadow.replaceChildren();
    const styles = splitShadowCss(css);
    const sheet = document.createElement('style');
    sheet.textContent = styles.shadow;
    const fill = document.createElement('style');
    fill.textContent = ':host { display: block; position: relative; overflow: hidden; } .cosmolabe-mount { position: absolute; inset: 0; }';
    shadow.append(fill, sheet);
    const globals = document.createElement('style');
    globals.dataset.cosmolabe = '';
    globals.textContent = styles.document;
    document.head.append(globals);
    const target = document.createElement('div');
    target.className = 'cosmolabe-mount';
    shadow.append(target);

    const assetBase = options.assetBaseUrl ? new URL(options.assetBaseUrl, document.baseURI) : null;
    const hostActivities = new Map<string, readonly MissionActivity[]>();

    // Owners whose records clash with the scene just bound: each owner is all
    // in or all out (the store's atomic replace), and `loadCatalog` rejects
    // naming them rather than resolving with records silently missing.
    let conflicts: ActivityConflict[] = [];
    const applyHostActivities = (u: NonNullable<ReturnType<typeof getSceneUniverse>>) => {
      conflicts = [];
      for (const [owner, records] of hostActivities) {
        try {
          u.activities.replace(HOST_OWNER(owner), records);
        } catch (err) {
          conflicts.push({ owner, message: err instanceof Error ? err.message : String(err) });
          console.warn(`[Cosmolabe] host activities "${owner}" could not be shown in this scene:`, err);
        }
      }
    };

    setSceneHooks({
      cspiceWasmUrl: assetBase ? new URL('cspice.wasm', assetBase).href : new URL(cspiceWasmUrl, import.meta.url).href,
      starsUrl: assetBase ? new URL('stars.bin', assetBase).href : new URL(starsUrl, import.meta.url).href,
      universeOptions: { trajectoryFactories: manager.trajectoryFactories, rotationFactories: manager.rotationFactories },
      bindUniverse: (u) => {
        manager.bind(u);
        if (!u) return;
        applyHostActivities(u);
        manager.focus(u.time);
      },
    });

    // Data is fetched around the playhead, wherever the clock goes.
    const offFocus = onViewerEvent('time', (et) => manager.focus(et));
    undo.push(offFocus);

    // Host observations (read-only imaging results): kept per owner across
    // scene loads, drawn by each scene's renderer, clicks reported back.
    const hostObservations = new Map<string, readonly Observation[]>();
    const observationListeners = new Set<(pick: HostObservationPick) => void>();
    let observationSelection: Parameters<CosmolabeViewer['observations']['select']>[0] = null;
    const sceneName = (owner: string, name: string) => `${owner}\u0000${name}`;
    const applyHostObservations = () => {
      const r = getRenderer();
      if (!r) return;
      r.setHostObservations([...hostObservations.values()].flat());
      const s = observationSelection;
      r.selectHostObservation(s ? { name: sceneName(s.owner, s.name), footprint: s.footprint ?? null, region: s.region } : null);
    };
    let offObservationClick: (() => void) | null = null;
    const offObservationLoad = onViewerEvent('load', () => {
      offObservationClick?.();
      offObservationClick = getRenderer()?.events.on('observation:click', (hit) => {
        const sep = hit.name.indexOf('\u0000');
        if (sep < 0) return;
        const pick: HostObservationPick = { owner: hit.name.slice(0, sep), name: hit.name.slice(sep + 1), footprint: hit.footprint, region: hit.region, et: hit.et };
        observationSelection = { owner: pick.owner, name: pick.name, footprint: pick.footprint, region: pick.region };
        for (const listener of [...observationListeners]) listener(pick);
      }) ?? null;
      applyHostObservations();
    });
    undo.push(offObservationLoad, () => offObservationClick?.());

    // Host sensor activity (what a simulation says each instrument is doing):
    // per owner, merged per sensor, re-applied to every scene's renderer.
    const hostSensorStates = new Map<string, Map<string, SensorActivityInterval[]>>();
    let idleSensorsShown = false;
    const appliedSensors = new Set<string>();
    const applySensorStates = () => {
      const r = getRenderer();
      if (!r) return;
      const merged = new Map<string, SensorActivityInterval[]>();
      for (const bySensor of hostSensorStates.values()) {
        for (const [sensor, list] of bySensor) merged.set(sensor, [...(merged.get(sensor) ?? []), ...list]);
      }
      for (const sensor of appliedSensors) if (!merged.has(sensor)) r.setSensorActivity(sensor, null);
      appliedSensors.clear();
      for (const [sensor, list] of merged) { r.setSensorActivity(sensor, list); appliedSensors.add(sensor); }
      r.setIdleSensorsVisible(idleSensorsShown);
    };
    undo.push(onViewerEvent('load', () => { appliedSensors.clear(); applySensorStates(); }));
    // Host planning layers are re-shown in every scene.
    undo.push(onViewerEvent('load', () => applyHostLayers()), clearHostLayers, clearHostListeners);

    // The native timeline's window, reported to the host when the operator
    // changes it. A window the host set is not echoed back.
    const windowListeners = new Set<(w: { start: string; end: string }) => void>();
    let hostWindow: [number, number] | null = null;
    let windowFrame = 0;
    const stopWindowWatch = watchTimeWindow((min, max) => {
      if (!windowListeners.size || !(max > min)) return;
      if (hostWindow && Math.abs(hostWindow[0] - min) < 1e-3 && Math.abs(hostWindow[1] - max) < 1e-3) return;
      hostWindow = null;
      cancelAnimationFrame(windowFrame);
      // One report per frame: a drag or a follow changes it continuously.
      windowFrame = requestAnimationFrame(() => {
        const w = { start: etToIsoZ(vs.scrubMin), end: etToIsoZ(vs.scrubMax) };
        for (const listener of [...windowListeners]) listener(w);
      });
    });
    undo.push(stopWindowWatch, () => cancelAnimationFrame(windowFrame));
    // Sources whose coverage grows (a live feed) grow the navigable timeline.
    // Views sampled from the state (profiles) resample at most once per interval:
    // a live feed changes it several times a second.
    let revisionTimer: ReturnType<typeof setTimeout> | undefined;
    const offCoverage = manager.onChange(({ sourceId }) => {
      if (!getRenderer()) return;
      for (const channel of ['position', 'attitude'] as const) {
        const extent = manager.extent(sourceId, channel);
        if (extent) extendTimelineBase(extent.start, extent.end);
      }
      revisionTimer ??= setTimeout(() => { revisionTimer = undefined; vs.missionStateRevision++; }, MISSION_STATE_RESAMPLE_MS);
    });
    undo.push(offCoverage, () => clearTimeout(revisionTimer));

    workspace.embedded = true;
    workspace.ui = { ...EMBED_DEFAULT_UI, ...options.ui };
    setHostAskTransport(options.ask?.transport ?? null, options.capabilities, options.ask?.toolMode);
    undo.push(() => disposeAsk());
    const app = mount(App, { target }) as unknown as AppExports;
    undo.push(() => unmount(app as unknown as Record<string, never>));

    let disposed = false;
    const live = () => {
      if (disposed) throw new Error('This Cosmolabe workspace has been disposed');
    };
    // Every handle this mount gives out dies with it: the viewer's state is
    // module-wide, so an old handle left alive would drive the next mount.
    const guarded = <T extends object>(api: T): T =>
      Object.fromEntries(Object.entries(api).map(([k, v]) => [k, typeof v === 'function'
        ? (...args: unknown[]) => { live(); return (v as (...a: unknown[]) => unknown)(...args); }
        : v])) as T;

    const baseControl = createViewerControl({ getSpice, host: true });
    const subscriptions = new Set<() => void>();
    const control: Required<ViewerControl> = guarded({
      ...baseControl,
      on: (event, cb) => {
        const off = baseControl.on(event, cb);
        const dispose = () => {
          off();
          subscriptions.delete(dispose);
        };
        subscriptions.add(dispose);
        return dispose;
      },
    });

    const agentTools = createAgentTools(control, { formatTime: etToUtcString, metadata: builtInAgentMetadata });
    const capabilities = createCapabilityTools(control, { ...options.capabilities, formatTime: etToUtcString, metadata: builtInAgentMetadata });

    viewer = {
      control,
      agentTools: guarded(agentTools),
      capabilities: guarded(capabilities),
      missionState: guarded({
        addSource: (s) => manager.addSource(s),
        replaceSource: (s) => manager.replaceSource(s),
        removeSource: (id) => manager.removeSource(id),
        sourceIds: () => manager.sourceIds(),
        status: (id) => manager.status(id),
        onChange: (listener) => manager.onChange(listener),
      }),
      activities: guarded({
        replace: (owner, specs) => {
          if (typeof owner !== 'string' || !owner.trim()) throw new Error('activity owner is required');
          const records = parseMissionActivities(specs);
          // Into the scene first: a clash with another owner's ID throws
          // there, before this owner's previous records are forgotten.
          getSceneUniverse()?.activities.replace(HOST_OWNER(owner), records);
          hostActivities.set(owner, records);
          return records;
        },
        remove: (owner) => {
          if (!hostActivities.delete(owner)) return false;
          getSceneUniverse()?.activities.replace(HOST_OWNER(owner), [], false);
          return true;
        },
        owners: () => [...hostActivities.keys()],
      }),
      sensors: guarded({
        replace: (owner, specs) => {
          if (typeof owner !== 'string' || !owner.trim()) throw new Error('sensor state owner is required');
          if (!Array.isArray(specs)) throw new TypeError('sensors.replace takes a list of sensor states');
          const parseTime = (v: string | number, where: string) => {
            const et = typeof v === 'number' ? v : etFromCalendarString(v);
            if (!Number.isFinite(et)) throw new Error(`${where}: ${JSON.stringify(v)} is not a readable time`);
            return et;
          };
          const bySensor = new Map<string, SensorActivityInterval[]>();
          for (const spec of specs) {
            if (typeof spec?.sensor !== 'string' || !spec.sensor) throw new Error('each sensor state needs a sensor name');
            if (!Array.isArray(spec.intervals)) throw new Error(`sensor "${spec.sensor}": intervals must be a list`);
            const list = spec.intervals.map((i: HostSensorStateSpec['intervals'][number], k: number) => {
              const where = `sensor "${spec.sensor}" interval ${k}`;
              if (!SENSOR_STATES.includes(i?.state)) throw new Error(`${where}: state must be one of ${SENSOR_STATES.join(', ')}`);
              const startEt = parseTime(i.start, where), endEt = parseTime(i.end, where);
              if (endEt < startEt) throw new Error(`${where} ends before it starts`);
              return { startEt, endEt, state: i.state };
            });
            bySensor.set(spec.sensor, [...(bySensor.get(spec.sensor) ?? []), ...list]);
          }
          hostSensorStates.set(owner, bySensor);
          applySensorStates();
        },
        remove: (owner) => {
          if (!hostSensorStates.delete(owner)) return false;
          applySensorStates();
          return true;
        },
        showIdle: (shown) => {
          idleSensorsShown = !!shown;
          applySensorStates();
        },
        stateAt: (sensor) => getRenderer()?.sensorActivityAt(sensor) ?? null,
      }),
      observations: guarded({
        replace: (owner, specs) => {
          if (typeof owner !== 'string' || !owner.trim()) throw new Error('observation owner is required');
          if (!Array.isArray(specs)) throw new TypeError('observations.replace takes a list of observations');
          const parseTime = (v: string | number) => (typeof v === 'number' ? v : etFromCalendarString(v));
          // Validated as a whole before anything changes: one bad record shows none of them.
          const records = specs.map((spec) => {
            const { name, target, ...geometry } = spec as unknown as Record<string, unknown> & { name: string; target: string };
            const obs = observationFromCosmographia(String(name), String(target ?? ''), geometry, parseTime);
            return { ...obs, name: sceneName(owner, obs.name) };
          });
          const names = new Set(records.map((r) => r.name));
          if (names.size !== records.length) throw new Error(`observation names must be unique within owner "${owner}"`);
          hostObservations.set(owner, records);
          if (observationSelection?.owner === owner && !names.has(sceneName(owner, observationSelection.name))) observationSelection = null;
          applyHostObservations();
        },
        remove: (owner) => {
          if (!hostObservations.delete(owner)) return false;
          if (observationSelection?.owner === owner) observationSelection = null;
          applyHostObservations();
          return true;
        },
        select: (selection) => {
          observationSelection = selection;
          applyHostObservations();
        },
        onSelect: (listener) => {
          observationListeners.add(listener);
          return () => { observationListeners.delete(listener); };
        },
      }),
      setUi: (partial) => {
        live();
        for (const [k, v] of Object.entries(partial ?? {})) {
          if (!(k in workspace.ui) || typeof v !== 'boolean') throw new Error(`setUi: unknown option or non-boolean value "${k}"`);
        }
        Object.assign(workspace.ui, partial);
      },
      setTimeWindow: ({ start, end }) => {
        live();
        const read = (v: string | number) => (typeof v === 'number' ? v : etFromCalendarString(v));
        const s0 = read(start), e0 = read(end);
        if (!Number.isFinite(s0) || !Number.isFinite(e0) || !(e0 > s0)) throw new Error('setTimeWindow needs start < end');
        // The host's window is shown as given: the navigable range grows to include it, never shrinks.
        extendTimelineBase(s0, e0);
        setScrubberWindow(s0, e0);
        hostWindow = [vs.scrubMin, vs.scrubMax];
      },
      onTimeWindow: (listener) => {
        live();
        windowListeners.add(listener);
        return () => { windowListeners.delete(listener); };
      },
      extensions: guarded({
        setTool: (spec: HostToolSpec | null) => {
          if (spec !== null && (typeof spec?.label !== 'string' || !Array.isArray(spec.sections))) throw new TypeError('setTool takes { label, sections } or null');
          hostExt.tool = spec ? structuredClone(spec) : null;
          if (!spec && isToolOpen('host')) closeTool('host');
        },
        openTool: () => openTool('host'),
        closeTool: () => closeTool('host'),
        isToolOpen: () => isToolOpen('host'),
        setContextActions: (actions: readonly HostContextAction[]) => {
          if (!Array.isArray(actions)) throw new TypeError('setContextActions takes a list');
          for (const a of actions) {
            if (typeof a?.id !== 'string' || typeof a.label !== 'string' || (a.on !== 'surface-point' && a.on !== 'feature')) {
              throw new Error('each context action needs id, label and on: "surface-point" | "feature"');
            }
          }
          hostExt.contextActions = structuredClone([...actions]);
        },
        setNotice: (notice) => { hostExt.notice = notice ? { tone: notice.tone, text: String(notice.text) } : null; },
        onAction: (listener) => onHostAction(listener),
      }),
      layers: guarded({
        replace: (owner, specs) => replaceHostLayers(owner, specs),
        remove: (owner) => removeHostLayers(owner),
      }),
      loadCatalog: async (catalog) => {
        live();
        const load = async (entry: string, name: string, fetcher?: (url: string) => Promise<CatalogJson>) => {
          conflicts = [];
          await app.loadForHost(entry, name, fetcher);
          live();
          if (conflicts.length) throw new ActivityConflictError(conflicts);
        };
        if (typeof catalog === 'string' || catalog instanceof URL) {
          const url = new URL(catalog, document.baseURI).href;
          return load(url, decodeURIComponent(url.split('/').pop() ?? url).replace(/\.json$/i, ''));
        }
        if (!catalog || typeof catalog.json !== 'object') throw new TypeError('loadCatalog takes a URL or { json, baseUrl? }');
        // A catalog given as data still resolves its `require`s and relative
        // assets: it is served to the ordinary resolver under a URL of its own.
        const entry = new URL(`cosmolabe-host-catalog-${Date.now()}.json`, new URL(catalog.baseUrl ?? document.baseURI, document.baseURI)).href;
        const json = structuredClone(catalog.json);
        const fetcher = async (url: string): Promise<CatalogJson> => {
          if (url === entry) return json;
          const res = await fetch(url);
          if (!res.ok) throw new Error(`Failed to fetch catalog: ${url} (${res.status})`);
          return res.json() as Promise<CatalogJson>;
        };
        return load(entry, catalog.name ?? json.name ?? 'Catalog', fetcher);
      },
      dispose: async () => {
        if (disposed) return;
        disposed = true;
        agentTools.dispose();
        capabilities.dispose();
        disposeAsk();
        for (const off of [...subscriptions]) off();
        offFocus();
        offCoverage();
        offObservationLoad();
        offObservationClick?.();
        observationListeners.clear();
        windowListeners.clear();
        stopWindowWatch();
        clearHostListeners();
        clearHostLayers();
        manager.dispose();
        // The scene first — renderer, WebGL context, workers, SPICE — then the
        // component tree, then every store back to its initial state, and the
        // scene-scoped modules told the scene is now empty.
        disposeSession();
        await unmount(app as unknown as Record<string, never>);
        resetStores();
        emit('load', []);
        setSceneHooks({});
        workspace.embedded = false;
        workspace.ui = { ...ALL_UI };
        workspace.width = 0;
        workspace.height = 0;
        shadow.replaceChildren();
        globals.remove();
        if (active === viewer) active = null;
      },
    };
    active = viewer;
    return viewer;
  } catch (err) {
    // A mount that failed part-way leaves nothing behind.
    for (const release of undo.reverse()) {
      try { void release(); } catch (cleanupErr) { console.warn('[Cosmolabe] cleanup after a failed mount:', cleanupErr); }
    }
    setSceneHooks({});
    workspace.embedded = false;
    workspace.ui = { ...ALL_UI };
    container.shadowRoot?.replaceChildren();
    document.head.querySelector('style[data-cosmolabe]')?.remove();
    active = null;
    throw err;
  }
}

export { ActivityConflictError };
export { createHttpTransport };
export { AgentTransportError } from '@cosmolabe/control';
export {
  HostDataAdapter, exploratoryData, parseMissionActivities, etFromCalendarString, etToDate, StateUnavailableError,
} from '@cosmolabe/core';
export type * from './embed-types';

// The published declarations (`embed-types.ts`) must describe this function.
mountCosmolabe satisfies typeof Declared.mountCosmolabe;
createHttpTransport satisfies typeof Declared.createHttpTransport;
