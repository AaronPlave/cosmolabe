/**
 * The home screen's backdrop (issues #94, #421): the view from Cassini as it
 * closes on Dione on 17 August 2015, its last close flyby of the moon, drawn by
 * the real renderer on the viewer's own canvas while no catalog is up.
 *
 * Real, not staged. Where everything is comes from the reconstructed Cassini
 * SPK, cut offline into a small sampled ephemeris (`hero/encounter.json`,
 * scripts/build-home-encounter.py, docs/home-encounter.md): Saturn about the
 * Sun, the moons and Cassini about Saturn, interpolated by the ordinary
 * `InterpolatedStates` trajectory. The camera sits where Cassini was, at the
 * same simulation time, so every bit of motion is the spacecraft's own:
 * Dione slides off the face of Saturn and swells as Cassini closes in, Saturn
 * and Tethys barely move, and the stars do not move at all. Bodies are at their
 * true sizes (minBodyPixels 0), lit by the actual Sun, with the renderer's
 * normal materials, ring shadows and atmosphere.
 *
 * The pointing is authored, not Cassini's attitude: one fixed inertial
 * direction for the whole pass (a spacecraft holding still while it falls past
 * the moon), with no roll beyond Saturn's north up. The asset carries it, so
 * the shot and the geometry it was chosen for travel together.
 *
 * Presentation only. It is not a catalog load: nothing here goes through the
 * loader, touches viewer state, the URL or the window title, or binds the
 * renderer the UI drives, so the home screen above it still means "no scene".
 * Its camera takes no input — pointer and keyboard controls are switched off
 * (the keyboard ones listen on the window, so this matters even with the home
 * screen covering the canvas).
 *
 * Cheap on purpose: no SPICE or WASM, a ~25 KB ephemeris, about 0.5 MB of
 * texture and the star catalog every scene already loads. The loader stops it
 * before a real scene takes the canvas (`initScene`), and the app stops it as
 * soon as a load begins, so the two never render at once.
 */
import * as THREE from 'three';
import { InterpolatedStatesTrajectory, Universe, builtinCatalogs } from '@cosmolabe/core';
import { UniverseRenderer, type RendererPlugin } from '@cosmolabe/three';

const SCALE = 1e-6;
const canonicalSaturn = builtinCatalogs.saturn.items![0];
const canonicalMoons = builtinCatalogs.saturnMajorMoons.items!;

/** One sampled state: `[et, x, y, z, vx, vy, vz]` (TDB s, km, km/s, ECLIPJ2000). */
type Sample = [number, number, number, number, number, number, number];

/** The asset scripts/build-home-encounter.py writes (only the parts used here). */
export interface Encounter {
  /** The one line of caption the home screen may show. */
  title: string;
  /** The moon Cassini is flying past. */
  target: string;
  closestApproach: { et: number; utc: string };
  /** The stretch the backdrop plays, in ET. */
  window: { start: number; end: number };
  bodies: Record<string, { center: string; samples: Sample[]; texture?: string }>;
  shot: Shot;
}

/** The authored part: how the camera looks and how the clock runs. */
interface Shot {
  /** Look direction: from Cassini's line of sight to Saturn's centre at the
   *  window's start, turned this far right (yaw) and up (pitch), in degrees,
   *  in a frame with Saturn's north up. Fixed in inertial space thereafter. */
  yawDeg: number;
  pitchDeg: number;
  /** Turn of the picture about the look direction, degrees (0: Saturn's north up). */
  rollDeg: number;
  /** Vertical field of view, degrees, at zoom 1. */
  fovDeg: number;
  /** Simulated seconds per real second. */
  rate: number;
  /** The frame shown when motion is reduced, as ET. */
  posterEt: number;
}

/** What the home screen is told once the backdrop has drawn. */
export interface HeroInfo {
  title: string;
}

/** Where the look direction lands, as a fraction of the viewport, and the zoom, for each shape of it. */
function framing(width: number, height: number): { x: number; y: number; zoom: number } {
  const aspect = width / height;
  // A phone: the planet's corner above the title, the moon falling behind the copy.
  if (aspect < 0.8) return { x: 0.62, y: 0.17, zoom: 0.5 };
  // Tablets and narrow windows.
  if (aspect < 1.45) return { x: 0.74, y: 0.36, zoom: 0.8 };
  // A small landscape window: the copy column takes more of it, so the planet
  // moves further right and the view widens.
  if (width < 1280) return { x: 0.8, y: 0.47, zoom: 0.8 };
  return { x: 0.74, y: 0.47, zoom: 1 };
}

/** Hold briefly on the last frame, fade out, then start again. In real seconds. */
const FADE = 1.2;

const vec = (a: readonly number[]) => new THREE.Vector3(a[0], a[1], a[2]);

function heroCatalog(encounter: Encounter): Record<string, unknown> {
  const asset = (path: string) => new URL(`${import.meta.env.BASE_URL}hero/${path}`, location.href).href;
  const states = (name: string) => ({
    type: 'InterpolatedStates',
    samples: encounter.bodies[name].samples.map(([et, x, y, z, vx, vy, vz]) => ({
      et, position: [x, y, z], velocity: [vx, vy, vz],
    })),
  });
  // The library's own moons (base/saturn-major-moons): their sizes, rotation
  // models and atmosphere, with a map sized for this view and positions from
  // the encounter.
  const moons = canonicalMoons
    .filter((item) => encounter.bodies[item.name as string]?.texture)
    .map((item) => {
      const name = item.name as string;
      return {
        ...item,
        center: 'Saturn',
        trajectory: states(name),
        geometry: { ...(item.geometry as object), baseMap: asset(encounter.bodies[name].texture!) },
      };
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
      {
        name: 'Saturn',
        class: 'planet',
        center: 'Sun',
        trajectory: states('Saturn'),
        // Share the ordinary catalog's frame and IAU rotation semantics.
        bodyFrame: canonicalSaturn.bodyFrame,
        rotationModel: canonicalSaturn.rotationModel,
        geometry: {
          ...(canonicalSaturn.geometry as object),
          baseMap: asset('saturn.jpg'),
          atmosphere: 'Saturn',
        },
        items: [
          {
            name: 'Saturn Rings',
            class: 'other',
            center: 'Saturn',
            geometry: {
              type: 'Rings',
              innerRadius: 74660,
              outerRadius: 140220,
              texture: asset('saturn-rings.png'),
            },
          },
        ],
      },
      ...moons,
    ],
  };
}

/** Saturn's north pole in world space. */
function saturnPole(universe: Universe, et: number): THREE.Vector3 {
  const q = universe.bodyToWorldQuat('Saturn', et)!;
  return new THREE.Vector3(0, 0, 1).applyQuaternion(new THREE.Quaternion(q[1], q[2], q[3], q[0]));
}

/** The fixed look direction and up vector, in world space. */
export function planShot(universe: Universe, cassini: InterpolatedStatesTrajectory, encounter: Encounter) {
  const { shot, window } = encounter;
  const et = window.start;
  // Cassini's line of sight to Saturn's centre (Cassini's states are Saturn-centred).
  const forward = vec(cassini.stateAt(et).position).negate().normalize();
  const pole = saturnPole(universe, et);
  const up = pole.clone().addScaledVector(forward, -pole.dot(forward)).normalize();
  const right = forward.clone().cross(up).normalize();
  const look = forward
    .clone()
    .applyAxisAngle(up, THREE.MathUtils.degToRad(-shot.yawDeg))
    .applyAxisAngle(right, THREE.MathUtils.degToRad(shot.pitchDeg))
    .normalize();
  const lookUp = up.clone().addScaledVector(look, -up.dot(look)).normalize()
    .applyAxisAngle(look, THREE.MathUtils.degToRad(shot.rollDeg));
  return { look, up: lookUp };
}

/**
 * Each frame, after the camera controller and before drawing, put the camera
 * where Cassini is at the renderer's time, looking the shot's fixed way. The
 * scene's origin is the target moon (the tracked body), so the camera's place
 * is Cassini's Saturn-centred position less the moon's.
 */
function shotCamera(
  renderer: UniverseRenderer,
  universe: Universe,
  cassini: InterpolatedStatesTrajectory,
  target: string,
  shot: ReturnType<typeof planShot>,
): RendererPlugin {
  const moon = universe.getBody(target)!;
  const position = new THREE.Vector3();
  return {
    name: 'home-shot-camera',
    onBeforeRender(et) {
      const cam = renderer.camera;
      position.copy(vec(cassini.stateAt(et).position)).sub(vec(moon.stateAt(et).position));
      cam.position.copy(position).multiplyScalar(SCALE);
      cam.up.copy(shot.up);
      // The orbit target only sets the near plane's scale: keep it ahead, at the moon's range.
      const range = position.length() * SCALE;
      renderer.cameraController.controls.target.copy(cam.position).addScaledVector(shot.look, range);
      cam.lookAt(renderer.cameraController.controls.target);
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
export function startHero(canvas: HTMLCanvasElement, onReady: (info: HeroInfo) => void): void {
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
function build(canvas: HTMLCanvasElement, encounter: Encounter, onReady: (info: HeroInfo) => void): void {
  let renderer: UniverseRenderer;
  let universe: Universe;
  const { window: span, shot } = encounter;
  try {
    universe = new Universe();
    universe.loadCatalog(heroCatalog(encounter) as never);
    const cassini = new InterpolatedStatesTrajectory(
      encounter.bodies.Cassini.samples.map(([et, x, y, z, vx, vy, vz]) => ({
        et, position: [x, y, z], velocity: [vx, vy, vz],
      })),
    );
    const plan = planShot(universe, cassini, encounter);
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
    const moon = renderer.getBodyMesh(encounter.target);
    if (moon) controller.track(moon);
    renderer.camera.fov = shot.fovDeg;
    renderer.use(shotCamera(renderer, universe, cassini, encounter.target, plan));
    renderer.timeController.setTime(opening);
    // Held until the assets are in: the pass starts when it can be seen.
    renderer.timeController.setRate(0);
  } catch (err) {
    console.warn('[Cosmolabe] Home backdrop unavailable:', err);
    return;
  }

  // At the end of the pass: hold, fade the canvas out, start again, fade in.
  // Simulation time only ever runs forward at the shot's rate; the fade is
  // the one thing that is not physical, and it is only the canvas's opacity.
  let restarting: ReturnType<typeof setTimeout> | undefined;
  /** The assets are in and the backdrop has been shown. */
  let ready = false;
  const fadeMs = FADE * 1000;
  canvas.style.transition = `opacity ${FADE}s ease`;
  const removeTime = renderer.timeController.onTimeChange((et) => {
    if (et < span.end || restarting !== undefined) return;
    renderer.timeController.setRate(0);
    canvas.style.opacity = '0';
    restarting = setTimeout(() => {
      renderer.timeController.setTime(span.start);
      renderer.timeController.setRate(ready && shouldAnimate() ? shot.rate : 0);
      canvas.style.opacity = '';
      restarting = undefined;
    }, fadeMs);
  });

  const sync = () => {
    if (document.hidden) renderer.stop();
    else if (!ready) renderer.start();
    else if (shouldAnimate()) {
      if (restarting === undefined) renderer.timeController.setRate(shot.rate);
      renderer.start();
    } else {
      renderer.timeController.setRate(0);
      stillFrame(renderer);
    }
  };
  const motion = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
  const onMotion = () => {
    if (reducedMotion()) renderer.timeController.setTime(shot.posterEt);
    sync();
  };
  document.addEventListener('visibilitychange', sync);
  motion?.addEventListener?.('change', onMotion);
  hero = {
    renderer, universe, canvas,
    dispose: () => {
      document.removeEventListener('visibilitychange', sync);
      motion?.removeEventListener?.('change', onMotion);
      removeTime?.();
      clearTimeout(restarting);
      canvas.style.transition = '';
      canvas.style.opacity = '';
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
    onReady({ title: encounter.title });
  });
}

/** Re-apply the motion state to the running backdrop (set by `build`). */
let syncHero: () => void = () => {};

/** Draw one more frame (so a resize or the last texture shows), then hold it. */
function stillFrame(renderer: UniverseRenderer): void {
  renderer.stop();
  requestAnimationFrame(() => {
    if (hero?.renderer === renderer && !shouldAnimate()) renderer.renderFrame();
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
