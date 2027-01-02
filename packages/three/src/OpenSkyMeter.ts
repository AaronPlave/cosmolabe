import * as THREE from 'three';
import { METER_ADAPTATION, METER_MAX_STOPS, limitStops, type SkyMeter } from './ExposureMeter.js';

/**
 * What the exposure opens to where no ground or air around the camera sets it: fully in the
 * dark, so that stars show, and not at all with anything sunlit in the picture.
 *
 * It follows from the camera and the bodies of the frame alone. It closes before a sunlit
 * thing enters, over half the height of the picture around it, as a photographer shades a
 * lens from a light just outside the frame. So nothing jumps when that thing comes in.
 */

/** A light the picture is closed for. Positions are relative to the camera, in any one unit. */
export type OpenSkySource =
  | { kind: 'globe'; center: THREE.Vector3; radius: number; toSun: THREE.Vector3; sky: SkyMeter | null; /** How much of it is drawn, 0 to 1: a model fades in. */ shown: number; /** Sunlight left by eclipses, and share not hidden by others, 0 to 1. */ left: number }
  /** A spacecraft or anything else whose lit side is not worked out: lit all over. */
  | { kind: 'object'; center: THREE.Vector3; radius: number; shown: number; left: number }
  /** Rings are as bright from either side, except in their planet's shadow or behind it. */
  | { kind: 'ring'; center: THREE.Vector3; inner: number; outer: number; normal: THREE.Vector3; toSun: THREE.Vector3; planetRadius: number; left: number }
  /** The Sun itself: `light` is its light at the camera against that at 1 AU, `left` is 1 less `sunBehind`. */
  | { kind: 'sun'; center: THREE.Vector3; radius: number; light: number; left: number };

/** Light, against full sunlight, that counts as sunlit: Earth's ground with the Sun on the horizon. */
const SUNLIT = 0.04;
/** Without air, ground past the terminator darkens by this many stops per unit of sine: relief still catches the Sun there. All dark at 6 degrees. */
const RELIEF_STOPS = METER_MAX_STOPS / METER_ADAPTATION / Math.sin(6 * Math.PI / 180);
/** Radius of a world, as a share of half the picture's height, from which it starts to count, and from which it counts fully: half a pixel to five at 1080 rows. */
const SMALLEST = 0.001, WHOLE = 0.01;
/** The Sun closes the exposure fully out to 100 AU, far beyond every planet. */
const SUN_REACH = 1e4;

const smoothstep = (a: number, b: number, x: number) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
/** Stops that suit a light: 0 in sunlight. */
const stopsFor = (light: number) => limitStops(-METER_ADAPTATION * Math.log2(Math.max(1e-12, Math.min(1, light))));

/** Sunlit ground, or the twilight over it, against `SUNLIT`, for the sine of the Sun's elevation there. */
function groundLight(sky: SkyMeter | null, mu: number): number {
  if (mu >= 0) return 1;
  return sky ? sky.skylight(0, mu) / SUNLIT : 2 ** (RELIEF_STOPS * mu);
}

/**
 * The air the camera is in or just above, by day: what is left of the sky lights the picture wherever it looks.
 * Past most of the shell, and beyond its edge, it thins out evenly, so leaving the shell is no step.
 */
export function airStops(sky: SkyMeter, altitudeKm: number, sunUp: number, left = 1): number {
  const { model } = sky, scale = Math.max(model.rayleigh.scaleHeightKm, model.mie.scaleHeightKm), even = 0.6 * model.heightKm, h = Math.max(0, altitudeKm);
  return stopsFor(left * sky.skylight(Math.min(h, even), sunUp) * Math.exp(-Math.max(0, h - even) / scale) / SUNLIT);
}

/**
 * How deep behind a world the Sun has to be, in radians, for the picture to be open: as deep as the last sunlit peaks.
 * At most half the world's own size, and no deeper than the Sun can get: a moon the Sun's size hides it in the middle only.
 */
const SUN_DEPTH = 6 * Math.PI / 180;
/** The least of that depth, in radii of the Sun: a world hardly larger than the Sun opens the picture part of the way, and one as large not at all. */
const LEAST_DEPTH = 0.03;
/**
 * How far the Sun is put out of the picture by a world in front, 0 to 1: 0 from the moment its edge shows.
 * One sliver of it is as good as all of it, so the picture closes on the way there and not at the first light.
 */
export function sunBehind(sun: THREE.Vector3, sunRadius: number, center: THREE.Vector3, radius: number): number {
  const far = sun.length(), distance = center.length();
  if (distance >= far) return 0;
  const angle = distance <= radius ? Math.PI / 2 : Math.asin(radius / distance);
  const sunAngle = Math.asin(Math.min(1, sunRadius / far));
  return smoothstep(0, Math.min(SUN_DEPTH, angle / 2, Math.max(angle - sunAngle, LEAST_DEPTH * sunAngle)), angle - sun.angleTo(center) - sunAngle);
}

/** The frame of a picture, for how far outside it a direction is. */
export class PictureFrame {
  private readonly turn: THREE.Quaternion;
  private readonly x: number; private readonly y: number; private readonly midX: number; private readonly midY: number;
  private readonly d = new THREE.Vector3();
  constructor(camera: THREE.Camera) {
    this.turn = camera.quaternion.clone().invert();
    const e = camera.projectionMatrix.elements;
    const right = Math.atan((1 + e[8]) / e[0]), left = Math.atan((1 - e[8]) / e[0]), top = Math.atan((1 + e[9]) / e[5]), bottom = Math.atan((1 - e[9]) / e[5]);
    this.x = (right + left) / 2; this.y = (top + bottom) / 2; this.midX = (right - left) / 2; this.midY = (top - bottom) / 2;
  }
  get halfHeight(): number { return this.y; }
  /** 1 in the picture, falling to 0 half its height outside; `spread` is the radius of what is there, in radians. */
  pull(direction: THREE.Vector3, spread = 0): number {
    const d = this.d.copy(direction).applyQuaternion(this.turn), up = Math.asin(Math.max(-1, Math.min(1, d.y)));
    // Toward the pole of these angles a turn sideways covers less and less.
    const across = Math.max(0, Math.abs(Math.atan2(d.x, -d.z) - this.midX) - this.x) * Math.cos(up), high = Math.max(0, Math.abs(up - this.midY) - this.y);
    return 1 - smoothstep(0, this.y, Math.hypot(across, high) - spread);
  }
}

const _a = new THREE.Vector3(), _b = new THREE.Vector3(), _d = new THREE.Vector3();

/**
 * The least of `cost` over a patch given by two coordinates, `u` from 0 to 1 and `v` around a circle. Smaller and
 * smaller steps from every start, and from the best of a grid, so that the value moves evenly with the camera: one
 * search alone would sit in one dip and then jump to another, such as a sliver of light at the edge of a dark world.
 */
function least(cost: (u: number, v: number) => number, starts: readonly (readonly [number, number])[], rows: number, columns: number): number {
  let gu = 0, gv = 0, grid = Infinity;
  for (let i = 0; i <= rows; i++) for (let j = 0; j < columns; j++) {
    const u = i / rows, v = j / columns * 2 * Math.PI, c = cost(u, v);
    if (c < grid) { grid = c; gu = u; gv = v; }
  }
  let all = grid;
  for (const [su, sv] of [...starts, [gu, gv] as const]) {
    let u = su, v = sv, best = cost(u, v), du = 0.5 / rows, dv = Math.PI / columns;
    for (let step = 0; step < 60 && du > 1e-4; step++) {
      let nu = u, nv = v;
      for (let k = 0; k < 9; k++) {
        const tu = Math.min(1, Math.max(0, u + du * (k % 3 - 1))), tv = v + dv * (Math.floor(k / 3) - 1), c = cost(tu, tv);
        if (c < best) { best = c; nu = tu; nv = tv; }
      }
      if (nu === u && nv === v) { du /= 2; dv /= 2; } else { u = nu; v = nv; }
    }
    all = Math.min(all, best);
  }
  return all;
}

/** Any two unit vectors square to `n` and to each other. */
function basis(n: THREE.Vector3): [THREE.Vector3, THREE.Vector3] {
  const u = new THREE.Vector3(Math.abs(n.x) < 0.6 ? 1 : 0, Math.abs(n.x) < 0.6 ? 0 : 1, 0).cross(n).normalize();
  return [u, n.clone().cross(u)];
}

function sourceStops(frame: PictureFrame, forward: THREE.Vector3, source: OpenSkySource): number {
  const closed = (pull: number, stops: number) => METER_MAX_STOPS - pull * (METER_MAX_STOPS - stops);
  if (source.left <= 0) return METER_MAX_STOPS;
  const distance = source.center.length();
  if (source.kind === 'sun') {
    return closed(source.left * frame.pull(_d.copy(source.center).divideScalar(distance), Math.asin(Math.min(1, source.radius / distance))), stopsFor(source.light * SUN_REACH));
  }
  const radius = source.kind === 'ring' ? source.outer : source.radius;
  const angle = distance <= radius ? Math.PI / 2 : Math.asin(radius / distance);
  const size = smoothstep(Math.log(SMALLEST), Math.log(WHOLE), Math.log(angle / frame.halfHeight)) * (source.kind === 'ring' ? 1 : source.shown);
  if (size <= 0) return METER_MAX_STOPS;
  const toCenter = source.center.clone().divideScalar(distance || 1);
  // Nothing of it comes near the picture.
  if (source.kind !== 'ring' && frame.pull(toCenter, angle) <= 0) return METER_MAX_STOPS;
  if (source.kind === 'object') return closed(size * frame.pull(toCenter, angle), stopsFor(source.left));

  if (source.kind === 'ring') {
    const [u, v] = basis(source.normal), { center, inner, outer, toSun, planetRadius } = source;
    const cost = (s: number, phi: number) => {
      const r = inner + (outer - inner) * s;
      const local = _a.copy(u).multiplyScalar(r * Math.cos(phi)).addScaledVector(v, r * Math.sin(phi));
      const along = local.dot(toSun);
      // Soft over a tenth of the planet: the ring's own shadow edge is sharp, but the exposure need not be.
      let lit = along < 0 ? smoothstep(0.95, 1.05, _b.copy(local).addScaledVector(toSun, -along).length() / planetRadius) : 1;
      const at = _b.copy(local).add(center), d = at.length();
      if (d === 0) return METER_MAX_STOPS;
      at.divideScalar(d);
      const near = center.dot(at);
      if (near > 0 && near < d) lit *= smoothstep(0.95, 1.05, _d.copy(center).addScaledVector(at, -near).length() / planetRadius);
      return closed(size * frame.pull(at), stopsFor(lit * source.left));
    };
    // Start where the middle of the picture meets the plane, if it does.
    const slope = forward.dot(source.normal), t = Math.abs(slope) > 1e-6 ? center.dot(source.normal) / slope : -1;
    const hit = _d.copy(forward).multiplyScalar(Math.max(0, t)).sub(center);
    return least(cost, [[Math.min(1, Math.max(0, (hit.length() - inner) / (outer - inner))), Math.atan2(hit.dot(v), hit.dot(u))]], 4, 48);
  }

  const { center, toSun, sky, left } = source;
  const stops = (mu: number) => stopsFor(groundLight(sky, mu) * left);
  const [u, v] = basis(toCenter), square = distance * distance - radius * radius;
  const cost = (s: number, phi: number) => {
    // Closer together toward the edge, where a crescent is.
    const a = Math.sin(s * Math.PI / 2) * angle, sin = Math.sin(a);
    const d = _a.copy(toCenter).multiplyScalar(Math.cos(a)).addScaledVector(u, sin * Math.cos(phi)).addScaledVector(v, sin * Math.sin(phi));
    const along = d.dot(center), t = Math.max(0, along - Math.sqrt(Math.max(0, along * along - square)));
    const normal = _b.copy(d).multiplyScalar(t).sub(center).divideScalar(radius), mu = normal.dot(toSun);
    // At its very edge bare ground is seen end on, and covers nothing. Air glows there.
    const shown = sky ? 1 : smoothstep(0, 0.1, -normal.dot(d));
    return closed(size * shown * frame.pull(d), stops(Math.max(-1, Math.min(1, mu))));
  };
  // Start at the point of the disk nearest to the middle of the picture, at the edge beside it, and at the edge on
  // the Sun's side, where the first light of a dark world shows.
  const apart = Math.acos(Math.max(-1, Math.min(1, forward.dot(toCenter))));
  const ahead = Math.atan2(forward.dot(v), forward.dot(u)), sunward = Math.atan2(toSun.dot(v), toSun.dot(u));
  return least(cost, [[2 / Math.PI * Math.asin(Math.min(1, apart / angle)), ahead], [1, ahead], [1, sunward]], 8, 24);
}

/** Stops over `normalized` for a picture of open space: 0 with anything sunlit in it, `METER_MAX_STOPS` in the dark. */
export function openSkyStops(camera: THREE.Camera, sources: Iterable<OpenSkySource>): number {
  const frame = new PictureFrame(camera), forward = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion);
  let stops = METER_MAX_STOPS;
  for (const source of sources) {
    stops = Math.min(stops, sourceStops(frame, forward, source));
    if (stops <= 0) return 0;
  }
  return stops;
}
