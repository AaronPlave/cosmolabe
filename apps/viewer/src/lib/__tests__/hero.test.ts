import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InterpolatedStatesTrajectory, Universe, builtinCatalogs } from '@cosmolabe/core';
import type { Encounter } from '../hero';
const canonicalSaturn = builtinCatalogs.saturn;

const encounter: Encounter & Record<string, any> = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../../public/hero/encounter.json', import.meta.url)), 'utf8'),
);

const instances = vi.hoisted(() => [] as any[]);
vi.mock('@cosmolabe/three', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cosmolabe/three')>();
  const THREE = await import('three');
  class Renderer {
    camera = new THREE.PerspectiveCamera();
    cameraController = {
      controls: { enabled: true, target: new THREE.Vector3() },
      keyboard: { enabled: true }, track: vi.fn(),
    };
    start = vi.fn(); stop = vi.fn(); dispose = vi.fn(); resize = vi.fn(); renderFrame = vi.fn();
    plugins: any[] = [];
    use = vi.fn((plugin: any) => this.plugins.push(plugin));
    getBodyMesh = vi.fn(() => ({}));
    assets!: (summary?: unknown) => void;
    waitForInitialAssets = vi.fn(() => new Promise<unknown>((resolve) => (this.assets = resolve)));
    listeners: ((et: number) => void)[] = [];
    timeController = {
      et: 0, rate: 0,
      setTime: (et: number) => {
        this.timeController.et = et;
        this.universe.setTime(et);
        for (const listener of this.listeners) listener(et);
      },
      setRate: (rate: number) => { this.timeController.rate = rate; },
      onTimeChange: (listener: (et: number) => void) => {
        this.listeners.push(listener);
        return () => { this.listeners = this.listeners.filter((l) => l !== listener); };
      },
    };
    constructor(public canvas: HTMLCanvasElement, public universe: Universe) { instances.push(this); }
  }
  return { ...actual, UniverseRenderer: Renderer };
});
import { resizeHero, setHeroPaused, startHero, stopHero } from '../hero';

let doc: EventTarget & { hidden: boolean };
let reduce = false;
const fetchMock = vi.fn();
beforeEach(() => {
  instances.length = 0;
  reduce = false;
  doc = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', { innerWidth: 1440, innerHeight: 900 });
  vi.stubGlobal('location', { href: 'https://viewer.example/' });
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => { cb(); return 1; });
  vi.stubGlobal('matchMedia', () => ({ matches: reduce, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => ({ ok: true, json: async () => structuredClone(encounter) }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { stopHero(); setHeroPaused(false); vi.useRealTimers(); vi.unstubAllGlobals(); });
const canvas = () => ({ style: {} }) as unknown as HTMLCanvasElement;
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Start the hero and wait for its renderer (not its assets). */
async function started(ready = vi.fn()) {
  startHero(canvas(), ready);
  await flush();
  return instances[instances.length - 1];
}

const trajectory = (name: string) => new InterpolatedStatesTrajectory(
  encounter.bodies[name].samples.map(([et, x, y, z, vx, vy, vz]) => ({ et, position: [x, y, z], velocity: [vx, vy, vz] })),
);

describe('Home flyby asset', () => {
  it('covers the played window for every body, with the poster frame inside it', () => {
    const { start, end } = encounter.window;
    expect(end - start).toBeGreaterThan(40 * 60);
    expect(encounter.shot.posterEt).toBeGreaterThan(start);
    expect(encounter.shot.posterEt).toBeLessThan(end);
    for (const body of Object.values(encounter.bodies)) {
      expect(body.samples[0][0]).toBeLessThanOrEqual(start);
      expect(body.samples[body.samples.length - 1][0]).toBeGreaterThanOrEqual(end);
    }
    expect(encounter.source.kind).toBe('reconstructed');
    expect(encounter.interpolation.maxErrorStoredKm).toBeLessThan(0.01);
  });

  it('reproduces the SPICE ranges and apparent sizes it records, through the viewer interpolator', () => {
    const cassini = trajectory('Cassini');
    const dione = trajectory('Dione');
    for (const at of ['start', 'end'] as const) {
      const et = encounter.window[at];
      const c = cassini.stateAt(et).position;
      const d = dione.stateAt(et).position;
      const toDione = Math.hypot(d[0] - c[0], d[1] - c[1], d[2] - c[2]);
      const toSaturn = Math.hypot(...c);
      const recorded = encounter.geometry[at];
      expect(toDione).toBeCloseTo(recorded.Dione.rangeKm, 0);
      expect(toSaturn).toBeCloseTo(recorded.Saturn.rangeKm, 0);
      // Dione's true size (the library's 562 km) as seen from Cassini.
      expect(Math.asin(562 / toDione) * 180 / Math.PI).toBeCloseTo(recorded.Dione.radiusDeg, 1);
    }
  });
});

describe('Home hero', () => {
  it('loads its ephemeris and textures from base-aware viewer-owned asset URLs', async () => {
    const hero = await started();
    const asset = (name: string) => new URL(`${import.meta.env.BASE_URL}hero/${name}`, location.href).href;
    expect(fetchMock).toHaveBeenCalledWith(asset('encounter.json'));
    const universe = hero.universe as Universe;
    expect(universe.getBody('Saturn')?.geometryData?.baseMap).toBe(asset('saturn.jpg'));
    expect(universe.getBody('Saturn Rings')?.geometryData?.texture).toBe(asset('saturn-rings.png'));
    expect(universe.getBody('Dione')?.geometryData?.baseMap).toBe(asset('dione-2048.jpg'));
    expect(universe.getBody('Tethys')?.geometryData?.baseMap).toBe(asset('tethys-512.jpg'));
    // Omitted moons are not invented.
    for (const name of Object.keys(encounter.omitted)) expect(universe.getBody(name)).toBeUndefined();
  });

  it('places bodies where the asset puts them and shares canonical Saturn orientation', async () => {
    const hero = await started();
    const et = encounter.window.start + 600;
    const dione = hero.universe.getBody('Dione').stateAt(et).position;
    expect(dione).toEqual(trajectory('Dione').stateAt(et).position);
    const ordinary = new Universe();
    ordinary.loadCatalog(canonicalSaturn as never);
    expect(hero.universe.bodyToWorldQuat('Saturn', et)).toEqual(ordinary.bodyToWorldQuat('Saturn', et));
    expect(hero.cameraController.controls.enabled).toBe(false);
    expect(hero.cameraController.keyboard.enabled).toBe(false);
    ordinary.dispose();
  });

  it('puts the camera at Cassini, looking one fixed inertial way, every frame', async () => {
    const hero = await started();
    const plugin = hero.plugins.find((p: any) => p.name === 'home-shot-camera');
    const look = (et: number) => {
      plugin.onBeforeRender(et);
      const dir = hero.cameraController.controls.target.clone().sub(hero.camera.position).normalize();
      return { pos: hero.camera.position.clone(), dir };
    };
    const { start, end } = encounter.window;
    for (const et of [start, (start + end) / 2, end]) {
      const c = trajectory('Cassini').stateAt(et).position;
      const d = trajectory('Dione').stateAt(et).position;
      const { pos } = look(et);
      // Scene origin is Dione: the camera is Cassini relative to it, at 1e-6 scale.
      expect(pos.x).toBeCloseTo((c[0] - d[0]) * 1e-6, 9);
      expect(pos.y).toBeCloseTo((c[1] - d[1]) * 1e-6, 9);
      expect(pos.z).toBeCloseTo((c[2] - d[2]) * 1e-6, 9);
    }
    expect(look(start).dir.angleTo(look(end).dir)).toBeLessThan(1e-9);
  });

  it('holds the clock until the assets are in, then runs the pass at the shot rate', async () => {
    const ready = vi.fn();
    const hero = await started(ready);
    expect(hero.timeController.et).toBe(encounter.window.start);
    expect(hero.timeController.rate).toBe(0);
    hero.assets();
    await flush();
    expect(hero.timeController.rate).toBe(encounter.shot.rate);
    expect(ready).toHaveBeenCalledWith({ title: encounter.title });
  });

  it('fades out at the end of the pass and restarts it, without a new renderer', async () => {
    const hero = await started();
    hero.assets();
    await flush();
    vi.useFakeTimers();
    hero.timeController.setTime(encounter.window.end - 1);
    expect(hero.canvas.style.opacity).toBeUndefined();
    hero.timeController.setTime(encounter.window.end);
    expect(hero.canvas.style.opacity).toBe('0');
    expect(hero.timeController.rate).toBe(0);
    vi.advanceTimersByTime(1200);
    expect(hero.timeController.et).toBe(encounter.window.start);
    expect(hero.timeController.rate).toBe(encounter.shot.rate);
    expect(hero.canvas.style.opacity).toBe('');
    expect(instances).toHaveLength(1);
    stopHero();
    expect(hero.canvas.style.transition).toBe('');
  });

  it('shows the poster frame, still, when motion is reduced', async () => {
    reduce = true;
    const hero = await started();
    expect(hero.timeController.et).toBe(encounter.shot.posterEt);
    hero.assets();
    await flush();
    expect(hero.timeController.rate).toBe(0);
    expect(hero.stop).toHaveBeenCalled();
    expect(hero.renderFrame).toHaveBeenCalled();
  });

  it('pauses and resumes on request', async () => {
    const hero = await started();
    hero.assets();
    await flush();
    setHeroPaused(true);
    expect(hero.timeController.rate).toBe(0);
    expect(hero.stop).toHaveBeenCalled();
    setHeroPaused(false);
    expect(hero.timeController.rate).toBe(encounter.shot.rate);
    expect(hero.start).toHaveBeenCalled();
  });

  it('pauses and resumes on visibility, removes the listener on disposal, and resizes its canvas owner', async () => {
    doc.hidden = true;
    const hero = await started();
    hero.start.mockClear();
    hero.stop.mockClear();
    doc.hidden = false;
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(hero.start).toHaveBeenCalledOnce();
    resizeHero(390, 844);
    expect(hero.resize).toHaveBeenLastCalledWith(390, 844);
    doc.hidden = true;
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(hero.stop).toHaveBeenCalledOnce();
    stopHero();
    doc.hidden = false;
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(hero.start).toHaveBeenCalledOnce();
    expect(hero.dispose).toHaveBeenCalledOnce();
  });

  it('starts once, and never builds or reports ready after it releases the canvas', async () => {
    const ready = vi.fn();
    startHero(canvas(), ready);
    startHero(canvas(), ready);
    expect(fetchMock).toHaveBeenCalledOnce();
    stopHero();
    await flush();
    expect(instances).toHaveLength(0);
    const hero = await started(ready);
    stopHero();
    hero.assets();
    await flush();
    expect(ready).not.toHaveBeenCalled();
    const again = await started(ready);
    again.assets();
    await flush();
    expect(ready).toHaveBeenCalledOnce();
  });

  // These two leave the backdrop marked unavailable for the session, so each
  // takes a fresh copy of the module.
  it('leaves the plain home screen, and does not retry, when the ephemeris cannot be loaded', async () => {
    vi.resetModules();
    const fresh = await import('../hero');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchMock.mockImplementation(async () => ({ ok: false, status: 404, statusText: 'Not Found' }));
    const ready = vi.fn();
    fresh.startHero(canvas(), ready);
    await flush();
    expect(instances).toHaveLength(0);
    expect(ready).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
    fresh.startHero(canvas(), ready);
    expect(fetchMock).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it('gives the canvas back, unshown, when a texture fails', async () => {
    vi.resetModules();
    const fresh = await import('../hero');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ready = vi.fn();
    fresh.startHero(canvas(), ready);
    await flush();
    const hero = instances[0];
    hero.assets({ failures: [{ url: 'dione-2048.jpg' }], timedOut: false });
    await flush();
    expect(ready).not.toHaveBeenCalled();
    expect(hero.dispose).toHaveBeenCalledOnce();
    fresh.startHero(canvas(), ready);
    await flush();
    expect(instances).toHaveLength(1);
    warn.mockRestore();
  });
});
