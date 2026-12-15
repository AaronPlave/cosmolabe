/**
 * The home screen's presentation-only backdrop (#94, #421) uses the shared
 * canvas and ordinary renderer. It never loads a viewer catalog or changes
 * viewer state. The loader takes the canvas as soon as a real scene loads.
 *
 * The observer follows Europa Clipper's predicted trajectory through the
 * December 2031 Europa flyby. The asset contains offline-sampled SPICE states
 * and a fixed, authored pointing. See docs/home-encounter.md for provenance.
 */
import * as THREE from 'three';
import { InterpolatedStatesTrajectory, Universe, builtinCatalogs } from '@cosmolabe/core';
import { UniverseRenderer, type RendererPlugin } from '@cosmolabe/three';

const SCALE = 1e-6;
const FADE_SECONDS = 1.2;

/** TDB seconds past J2000, then ECLIPJ2000 position (km) and velocity (km/s). */
type Sample = [number, number, number, number, number, number, number];
type Vector = [number, number, number];

interface BodySamples {
  samples: Sample[];
  texture?: string;
}

export interface Encounter {
  window: { start: number; end: number };
  bodies: Record<string, BodySamples>;
  shot: {
    direction: Vector;
    up: Vector;
    fovDeg: number;
    rate: number;
    posterEt: number;
  };
}

/** Where the look direction lands in the viewport and how tightly it is cropped. */
function framing(width: number, height: number): { x: number; y: number; zoom: number } {
  const aspect = width / height;
  // On phones the clipped limb sits beside the title, with Jupiter above it.
  if (aspect < 0.8) return { x: 1.02, y: 0.23, zoom: 0.5 };
  if (aspect < 1.45) return { x: 0.79, y: 0.43, zoom: 0.8 };
  if (width < 1280) return { x: 0.84, y: 0.52, zoom: 0.8 };
  return { x: 0.82, y: 0.52, zoom: 1 };
}

function samples(body: BodySamples) {
  return body.samples.map(([et, x, y, z, vx, vy, vz]) => ({
    et, position: [x, y, z] as Vector, velocity: [vx, vy, vz] as Vector,
  }));
}

function heroCatalog(encounter: Encounter) {
  const planets = builtinCatalogs.jupiter.items!;
  const moons = builtinCatalogs.jupiterGalilean.items!;
  const items = [...planets, ...moons].flatMap((item) => {
    const body = encounter.bodies[item.name as string];
    if (!body?.texture) return [];
    const baseMap = new URL(`${import.meta.env.BASE_URL}hero/${body.texture}`, location.href).href;
    return [{
      ...item,
      trajectory: { type: 'InterpolatedStates', samples: samples(body) },
      geometry: { ...(item.geometry as object), baseMap },
    }];
  });
  return {
    name: 'Home',
    items: [
      {
        name: 'Sun',
        class: 'star',
        trajectory: { type: 'FixedPoint', position: [0, 0, 0] },
        geometry: { type: 'Globe', radius: 695000, emissive: true },
      },
      ...items,
    ],
  };
}

/** The renderer tracks Europa as the origin. Place the camera at Clipper with fixed inertial pointing. */
function shotCamera(
  renderer: UniverseRenderer,
  universe: Universe,
  observer: InterpolatedStatesTrajectory,
  shot: Encounter['shot'],
): RendererPlugin {
  const europa = universe.getBody('Europa')!;
  const position = new THREE.Vector3();
  const moonPosition = new THREE.Vector3();
  const look = new THREE.Vector3(...shot.direction);
  return {
    name: 'home-shot-camera',
    onBeforeRender(et) {
      const cam = renderer.camera;
      position.set(...observer.stateAt(et).position).sub(moonPosition.set(...europa.stateAt(et).position));
      cam.position.copy(position).multiplyScalar(SCALE);
      cam.up.set(...shot.up);
      // The orbit target sets the scale of the near plane.
      const target = renderer.cameraController.controls.target;
      target.copy(cam.position).addScaledVector(look, position.length() * SCALE);
      cam.lookAt(target);
    },
  };
}

interface Hero {
  renderer: UniverseRenderer;
  universe: Universe;
  canvas: HTMLCanvasElement;
  dispose: () => void;
}

let hero: Hero | null = null;
/** Bumped by every start and stop, so a stale asset fetch knows to give up. */
let generation = 0;
/** The generation whose asset fetch is still in flight, or 0. */
let pending = 0;
let paused = false;
/** Its assets failed this session: keep the plain home screen, and do not keep retrying. */
let unavailable = false;

function reducedMotion(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** Whether the backdrop should be moving: visible, and neither paused nor asked to keep still. */
function shouldAnimate(): boolean {
  return !document.hidden && !paused && !reducedMotion();
}

/**
 * Start the backdrop on `canvas`, unless it is already running. `onReady`
 * fires once its ephemeris, textures and stars have landed, so the home screen
 * can fade it in instead of showing it half-drawn; it never fires if WebGL or
 * the assets are unavailable, which leaves the home screen on its plain
 * background.
 */
export function startHero(canvas: HTMLCanvasElement, onReady: () => void): void {
  if (hero || pending || unavailable) return;
  const mine = ++generation;
  pending = mine;
  const url = new URL(`${import.meta.env.BASE_URL}hero/encounter.json`, location.href).href;
  void fetch(url)
    .then((res) => {
      if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
      return res.json() as Promise<Encounter>;
    })
    .then((encounter) => {
      if (mine !== generation) return;
      pending = 0;
      build(canvas, encounter, onReady);
    })
    .catch((err) => {
      if (mine !== generation) return;
      pending = 0;
      unavailable = true;
      console.warn('[Cosmolabe] Home backdrop unavailable:', err);
    });
}
function build(canvas: HTMLCanvasElement, encounter: Encounter, onReady: () => void): void {
  let renderer: UniverseRenderer;
  let universe: Universe;
  const { window: span, shot } = encounter;
  try {
    universe = new Universe();
    universe.loadCatalog(heroCatalog(encounter) as never);
    const observer = new InterpolatedStatesTrajectory(samples(encounter.bodies['Europa Clipper']));
    const opening = reducedMotion() ? shot.posterEt : span.start;
    universe.setTime(opening);

    renderer = new UniverseRenderer(canvas, universe, {
      scaleFactor: SCALE,
      showTrajectories: false,
      showLabels: false,
      showStars: true,
      starFieldOptions: { catalogUrl: `${import.meta.env.BASE_URL}stars.bin` },
      // True sizes: a distant moon is a point of light or nothing, as it would be.
      minBodyPixels: 0,
      // The catalog's asset URLs are already absolute.
      modelResolver: (source: string) => source,
      antialias: true,
      bloom: { enabled: true },
    });

    const controller = renderer.cameraController;
    controller.controls.enabled = false;
    controller.keyboard.enabled = false;
    // Tracking the moon makes it the scene's origin, close to the camera; the
    // shot plugin then places the camera itself every frame.
    const moon = renderer.getBodyMesh('Europa');
    if (moon) controller.track(moon);
    renderer.camera.fov = shot.fovDeg;
    renderer.use(shotCamera(renderer, universe, observer, shot));
    renderer.timeController.setBounds(span.start, span.end);
    renderer.timeController.setTime(opening);
    // Held until the assets are in: the pass starts when it can be seen.
    renderer.timeController.setRate(0);
  } catch (err) {
    console.warn('[Cosmolabe] Home backdrop unavailable:', err);
    return;
  }

  const clock = renderer.timeController;
  let restarting: ReturnType<typeof setTimeout> | undefined;
  let ready = false;
  const fadeMs = FADE_SECONDS * 1000;
  const cancelRestart = () => {
    clearTimeout(restarting);
    restarting = undefined;
    canvas.style.transition = '';
    canvas.style.opacity = '';
  };
  const fadeAtEnd = (et: number) => {
    if (!ready || !shouldAnimate() || et < span.end || restarting !== undefined) return;
    clock.setRate(0);
    canvas.style.transition = `opacity ${FADE_SECONDS}s ease`;
    canvas.style.opacity = '0';
    restarting = setTimeout(() => {
      if (!shouldAnimate()) {
        cancelRestart();
        return;
      }
      restarting = undefined;
      clock.setTime(span.start);
      renderer.renderFrame();
      canvas.style.opacity = '';
      clock.setRate(shot.rate);
      // The clock can pause itself at the bound while rendering continues.
      clock.play();
    }, fadeMs);
  };
  const removeTime = clock.onTimeChange(fadeAtEnd);

  const sync = () => {
    if (document.hidden) {
      cancelRestart();
      renderer.stop();
    } else if (!ready) {
      renderer.start();
    } else if (!shouldAnimate()) {
      cancelRestart();
      clock.setRate(0);
      stillFrame(renderer);
    } else {
      if (clock.et === span.end) fadeAtEnd(clock.et);
      if (restarting === undefined) clock.setRate(shot.rate);
      renderer.start();
    }
  };
  const motion = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
  const onMotion = () => {
    if (reducedMotion()) clock.setTime(shot.posterEt);
    sync();
  };
  document.addEventListener('visibilitychange', sync);
  motion?.addEventListener?.('change', onMotion);
  hero = {
    renderer, universe, canvas,
    dispose: () => {
      document.removeEventListener('visibilitychange', sync);
      motion?.removeEventListener?.('change', onMotion);
      removeTime();
      cancelRestart();
    },
  };
  syncHero = sync;
  resizeHero(window.innerWidth, window.innerHeight);
  // Draw (unless hidden) until the assets are in, whatever the motion
  // setting: a still frame has to be drawn with its textures.
  sync();
  void renderer.waitForInitialAssets().then((summary) => {
    if (hero?.renderer !== renderer) return;
    // A missing map would show a blank moon: better the plain home screen.
    if (summary?.failures?.length || summary?.timedOut) {
      console.warn('[Cosmolabe] Home backdrop unavailable: assets failed to load', summary.failures);
      unavailable = true;
      stopHero();
      return;
    }
    ready = true;
    sync();
    onReady();
  });
}

/** Re-apply the motion state to the running backdrop (set by `build`). */
let syncHero: () => void = () => {};

/** Draw one more frame (so a resize or the last texture shows), then hold it. */
function stillFrame(renderer: UniverseRenderer): void {
  renderer.stop();
  requestAnimationFrame(() => {
    if (hero?.renderer === renderer && !document.hidden && !shouldAnimate()) renderer.renderFrame();
  });
}

/** Pause or resume the backdrop's motion (the home screen's pause control). */
export function setHeroPaused(value: boolean): void {
  paused = value;
  if (hero) syncHero();
}

export function heroPaused(): boolean {
  return paused;
}

/**
 * Fit the backdrop to the window. Driven by the app's own resize handling
 * (`loader.resize`), which also resets the canvas's backing size: a listener
 * of the backdrop's own could run before that and be undone by it.
 */
export function resizeHero(w: number, h: number): void {
  if (!hero) return;
  const { renderer } = hero;
  renderer.resize(w, h);
  // An off-axis frame rather than a turned camera: the composition moves
  // across the screen without the perspective changing.
  const f = framing(w, h);
  renderer.camera.zoom = f.zoom;
  renderer.camera.setViewOffset(w, h, (0.5 - f.x) * w, (0.5 - f.y) * h, w, h);
  renderer.camera.updateProjectionMatrix();
  if (!shouldAnimate() && !document.hidden) stillFrame(renderer);
}

/** Stop the backdrop and release it, leaving the canvas free for a scene. */
export function stopHero(): void {
  generation++;
  pending = 0;
  if (!hero) return;
  const { renderer, universe, dispose } = hero;
  hero = null;
  syncHero = () => {};
  dispose();
  renderer.stop();
  renderer.camera.clearViewOffset();
  renderer.dispose();
  universe.dispose();
}
