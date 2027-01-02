import { profileDensity, raySphereInterval, transmittanceToSpace, type AtmosphereModel, type RGB } from './AtmosphereModel.js';

/**
 * The light meter of the `automatic` exposure policy: how much sunlight and
 * skylight reaches a camera, and what of it is in its picture, worked out from
 * the scene and never from pixels or earlier frames. All light is relative to unshaded sunlight on a surface that
 * faces the Sun, the scene's unit: 1 on the Moon at noon.
 *
 * See docs/exposure-policy.md for the reasons behind the numbers.
 */

/**
 * Share of a change in light, in stops, that exposure makes up for. The rest is seen as darker or brighter.
 * At 0.8 Earth's sky toward a Sun 3 degrees down was as bright as at noon.
 */
export const METER_ADAPTATION = 0.6;
/**
 * The most exposure is opened, in stops over `normalized`: in true night, and in open space with nothing sunlit near
 * the picture. In a view 60 degrees and 1080 rows high, a star of magnitude 0 then peaks at level 134 of 255, and
 * the faintest to be seen are of magnitude 5. At 10 stops, the limit before stars had their true flux, it was level 21.
 */
export const METER_MAX_STOPS = 15;
/** Stops below and above the limit over which the exposure eases into it. Twilight up to there is as metered. */
const LIMIT_EASE = 2;
/** `stops` eased into `METER_MAX_STOPS`, with no corner on the way. */
export function limitStops(stops: number): number {
  const over = METER_MAX_STOPS + LIMIT_EASE - stops;
  return over <= 0 ? METER_MAX_STOPS : over >= 2 * LIMIT_EASE ? stops : METER_MAX_STOPS - over * over / (4 * LIMIT_EASE);
}
/**
 * Stops at full sunlight on the ground: log2(π / 2). A card facing the Sun is
 * then shown at its own reflectance, as in a correctly exposed photograph, so
 * an 18% card reads 18% of white (sRGB 118). `normalized` shows it at 2 / π of that.
 */
export const METER_DAYLIGHT_STOPS = Math.log2(Math.PI / 2);
/** Level ground is lit by the sine of the Sun's elevation, but slopes and walls still face a low Sun: never less than this. */
const LOW_SUN = 0.15;
/**
 * How far the metered light is that of the picture itself, against that of the place in a level view
 * all around. At 1, turning toward a low Sun on Mars would darken the ground by over 2 stops.
 */
const VIEW_SHARE = 0.75;
/**
 * The same in the last light, and the stops of the place between which it takes over. The glow left at the horizon is
 * then hundreds of times as bright as the sky overhead: a tilt would otherwise open up by 6 stops in a second.
 */
const LAST_LIGHT_VIEW_SHARE = 0.2, LAST_LIGHT = [7, 10] as const;
/** Half the height, in radians, over which a sample of the picture turns from ground to sky. */
const SKYLINE_HALF_WIDTH = 6 * Math.PI / 180;
/** Reflectance of the ground a picture is metered for: the standard gray card. */
const CARD = 0.18;
/** Vertical optical depth at which an atmosphere counts as air that lights the ground, rather than a trace. */
const AIR_DEPTH = 0.02;
/** Without air, the ground stops setting the exposure over this fraction of the body's radius. */
const GROUND_FADE = 0.02;
/** Half the height, in radians, over which ground light loses a setting Sun: relief spreads what a small disk would end at once. */
const HORIZON_HALF_WIDTH = 0.5 * Math.PI / 180;

const luminance = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** Sunlight left at a point beside its Sun, 0 to 1: `x`, `y`, `z` in km in the sky meter's frame. */
export type SunVisibilityAt = (x: number, y: number, z: number) => number;

/** x, y, z of a view direction, with the Sun towards +x, for each sample. The sky mirrors in z. */
type Directions = readonly (readonly [number, number, number])[];
/** Even in sin²(zenith angle), so that each counts the same on level ground. */
const DOME: Directions = Array.from({ length: 48 }, (_, d) => {
  const y = Math.sqrt(1 - (d + 0.5) / 48), s = Math.sqrt(1 - y * y), phi = Math.PI * (((d + 0.5) * 0.61803398875) % 1);
  return [s * Math.cos(phi), y, s * Math.sin(phi)] as const;
});
/** The sky in a level view: 5, 15 and 30 degrees up, all around. */
const HORIZON: Directions = [5, 15, 30].flatMap(up => [22.5, 67.5, 112.5, 157.5].map(azimuth => {
  const e = up * Math.PI / 180, a = azimuth * Math.PI / 180;
  return [Math.cos(e) * Math.cos(a), Math.sin(e), Math.cos(e) * Math.sin(a)] as const;
}));
const PICTURE_PAIRS = 48;
/**
 * Where a picture is metered: x and y from -1 to 1, and a weight. The middle counts most and the
 * edge not at all, as in a camera, so nothing jumps as it enters the frame: by 1 - x² and 1 - y², which
 * is how close together the samples lie. Their weights are equal.
 *
 * Mirrored pairs, each at its own height and its own distance from the middle (golden ratio). In twilight most light
 * lies in a thin band at the horizon. Rows or columns of samples would cross it together, and the exposure jump with each.
 */
export const pictureSamples: readonly (readonly [number, number, number])[] = Array.from({ length: PICTURE_PAIRS }, (_, i) => {
  // Solves v (3 - v²) / 2 = u, the share of the weight between the middle and v.
  const place = (u: number) => 2 * Math.sin(Math.asin(u) / 3);
  return [place(((i + 0.5) * 0.61803398875) % 1), place((i + 0.5) / PICTURE_PAIRS * 2 - 1)];
}).flatMap(([x, y]) => [x, -x].map(side => [side, y, 0.5 / PICTURE_PAIRS] as const));
const SKY_STEPS = 16, VIEW_STEPS = 8;
const SKY_COLUMNS = 96, SKY_ROWS = 16;
const SUN_COLUMNS = 128, SUN_ROWS = 48, SUN_STEPS = 40;
const BOUNCE_COLUMNS = 48, BOUNCE_ROWS = 12, BOUNCE_DIRECTIONS = 32, BOUNCE_STEPS = 20;

/** Three values per cell, filled when first read. The values depend on nothing but the atmosphere. */
class LazyTable {
  private readonly values: Float64Array;
  constructor(readonly columns: number, readonly rows: number, private readonly fill: (column: number, row: number, out: Float64Array) => void) {
    this.values = new Float64Array(columns * rows * 3).fill(NaN);
  }
  private readonly cellOut = new Float64Array(3);
  private cell(column: number, row: number): number {
    const at = (row * this.columns + column) * 3;
    if (Number.isNaN(this.values[at])) {
      const out = new Float64Array(3);
      this.fill(column, row, out);
      this.values.set(out, at);
    }
    return at;
  }
  /** Bilinear, with cells at 0 and 1 on both axes. `log` interpolates ratios, for light that spans decades. */
  read(u: number, v: number, out: Float64Array, log = false): void {
    const x = Math.min(1, Math.max(0, u)) * (this.columns - 1), y = Math.min(1, Math.max(0, v)) * (this.rows - 1);
    const c = Math.min(this.columns - 2, Math.floor(x)), r = Math.min(this.rows - 2, Math.floor(y));
    const fx = x - c, fy = y - r;
    const a = this.cell(c, r), b = this.cell(c + 1, r), d = this.cell(c, r + 1), e = this.cell(c + 1, r + 1);
    const t = this.values;
    for (let i = 0; i < 3; i++) {
      const mix = (p: number, q: number, s: number, w: number) => (p * (1 - fx) + q * fx) * (1 - fy) + (s * (1 - fx) + w * fx) * fy;
      this.cellOut[i] = log
        ? Math.exp(mix(Math.log(t[a + i] + 1e-12), Math.log(t[b + i] + 1e-12), Math.log(t[d + i] + 1e-12), Math.log(t[e + i] + 1e-12)))
        : mix(t[a + i], t[b + i], t[d + i], t[e + i]);
    }
    out.set(this.cellOut);
  }
}

/**
 * Sunlight and skylight on level ground in one atmosphere, by the equations of
 * its shaders (`AtmosphereProfiles`, `MultiScatterLUT`, `SkyIrradianceLUT`), on
 * the CPU. In its frame `y` is up at the camera and the Sun lies in the x-y plane.
 */
export class SkyMeter {
  private readonly shellKm: number;
  private readonly sun: LazyTable;
  private readonly bounce: LazyTable;
  private readonly dome: LazyTable;
  private readonly around: LazyTable;
  private readonly rgb = new Float64Array(3);
  private readonly rgb2 = new Float64Array(3);

  constructor(readonly model: AtmosphereModel, readonly radiusKm: number) {
    this.shellKm = radiusKm + model.heightKm;
    this.sun = new LazyTable(SUN_COLUMNS, SUN_ROWS, (column, row, out) => {
      const r = radiusKm + model.heightKm * (row / (SUN_ROWS - 1)) ** 2;
      const horizon = this.horizon(r), mu = Math.min(1, horizon + (1 - horizon) * (column / (SUN_COLUMNS - 1)) ** 2);
      out.set(transmittanceToSpace(model, radiusKm, [0, r, 0], [Math.sqrt(1 - mu * mu), mu, 0], SUN_STEPS, false));
    });
    this.bounce = new LazyTable(BOUNCE_COLUMNS, BOUNCE_ROWS, (column, row, out) => this.fillBounce(column, row, out));
    const sky = (directions: Directions) => new LazyTable(SKY_COLUMNS, SKY_ROWS, (column, row, out) => {
      const c = column / (SKY_COLUMNS - 1) * 2 - 1, mu = c * Math.abs(c), v = row / (SKY_ROWS - 1);
      this.integrateSky(directions, radiusKm + v * v * model.heightKm, mu, null, out);
    });
    this.dome = sky(DOME);
    this.around = sky(HORIZON);
  }

  private horizon(r: number): number {
    const ratio = Math.min(1, this.radiusKm / r);
    return -Math.sqrt(Math.max(0, 1 - ratio * ratio));
  }

  /** Mean optical depth straight up from an altitude: what is left of the air above. */
  depthAbove(altitudeKm: number): number {
    const { rayleigh, mie, absorption, heightKm } = this.model, h = Math.max(0, altitudeKm);
    if (h >= heightKm) return 0;
    const mean = (c: RGB) => (c[0] + c[1] + c[2]) / 3;
    const column = (scale: number) => scale * (Math.exp(-h / scale) - Math.exp(-heightKm / scale));
    let absorbed: number;
    if (absorption.profile.type === 'tent') {
      const steps = 32, step = (heightKm - h) / steps;
      absorbed = 0;
      for (let i = 0; i < steps; i++) absorbed += profileDensity(absorption.profile, h + (i + 0.5) * step) * step;
    } else absorbed = column(absorption.profile.scaleHeightKm);
    return mean(rayleigh.scattering) * column(rayleigh.scaleHeightKm) + mean(mie.extinction) * column(mie.scaleHeightKm) + mean(absorption.extinction) * absorbed;
  }

  /** Scattering of Rayleigh and Mie, and total extinction, per km at a radius. Valid until the next call. */
  private readonly medium = new Float64Array(9);
  private sample(r: number): Float64Array {
    const { rayleigh, mie, absorption } = this.model, h = Math.max(0, r - this.radiusKm), m = this.medium;
    const ray = Math.exp(-h / rayleigh.scaleHeightKm), dust = Math.exp(-h / mie.scaleHeightKm), gas = profileDensity(absorption.profile, h);
    for (let i = 0; i < 3; i++) {
      m[i] = rayleigh.scattering[i] * ray;
      m[3 + i] = mie.scattering[i] * dust;
      m[6 + i] = m[i] + mie.extinction[i] * dust + absorption.extinction[i] * gas;
    }
    return m;
  }

  /** Sunlight that reaches a point, 0 in the solid body's shadow. */
  private sunlight(r: number, mu: number, out: Float64Array): boolean {
    const horizon = this.horizon(r);
    if (mu < horizon) return false;
    this.sun.read(Math.sqrt((mu - horizon) / (1 - horizon)), Math.sqrt(Math.max(0, r - this.radiusKm) / this.model.heightKm), out);
    return true;
  }

  /** Light scattered more than once, as `MultiScatterLUT`. */
  private fillBounce(column: number, row: number, out: Float64Array): void {
    const mu = column / (BOUNCE_COLUMNS - 1) * 2 - 1, sin = Math.sqrt(1 - mu * mu);
    const y0 = this.radiusKm + row / (BOUNCE_ROWS - 1) * this.model.heightKm;
    const light = [0, 0, 0], transfer = [0, 0, 0], sun = new Float64Array(3);
    for (let d = 0; d < BOUNCE_DIRECTIONS; d++) {
      const t = (d + 0.5) / BOUNCE_DIRECTIONS, phi = t * 2 * Math.PI * 1.61803398875, cos = 1 - 2 * t, s = Math.sqrt(1 - cos * cos);
      const dir: RGB = [s * Math.cos(phi), cos, s * Math.sin(phi)];
      const shell = raySphereInterval([0, y0, 0], dir, this.shellKm);
      if (!shell) continue;
      const ground = cos < 0 ? raySphereInterval([0, y0, 0], dir, this.radiusKm) : null;
      const step = (ground ? ground[0] : shell[1]) / BOUNCE_STEPS, through = [1, 1, 1];
      for (let j = 0; j < BOUNCE_STEPS; j++) {
        const a = step * (j + 0.5), x = dir[0] * a, y = y0 + dir[1] * a, z = dir[2] * a, r = Math.hypot(x, y, z);
        const m = this.sample(r), lit = this.sunlight(r, (x * sin + y * mu) / r, sun);
        for (let i = 0; i < 3; i++) {
          const attenuated = Math.exp(-m[6 + i] * step), weight = m[6 + i] > 1e-12 ? (1 - attenuated) / m[6 + i] : step;
          const scattered = through[i] * (m[i] + m[3 + i]) * weight / (4 * Math.PI);
          if (lit) light[i] += scattered * sun[i];
          transfer[i] += scattered;
          through[i] *= attenuated;
        }
      }
      if (ground) {
        const x = dir[0] * ground[0], y = y0 + dir[1] * ground[0], z = dir[2] * ground[0], r = Math.hypot(x, y, z), up = (x * sin + y * mu) / r;
        if (up > 0 && this.sunlight(r, up, sun)) for (let i = 0; i < 3; i++) light[i] += through[i] * sun[i] * this.model.groundAlbedo[i] * up / Math.PI;
      }
    }
    for (let i = 0; i < 3; i++) out[i] = light[i] / BOUNCE_DIRECTIONS / Math.max(1e-4, 1 - transfer[i] * 4 * Math.PI / BOUNCE_DIRECTIONS);
  }

  /** Mean radiance of the sky over some directions, times π: skylight on level ground for `DOME`. As `SkyIrradianceLUT`. */
  private integrateSky(directions: Directions, r0: number, mu: number, visible: SunVisibilityAt | null, out: Float64Array, steps = SKY_STEPS, mirrored = true): void {
    const sin = Math.sqrt(Math.max(0, 1 - mu * mu)), g = this.model.mie.g, k = 1.55 * g - 0.55 * g ** 3;
    const { rgb: sun, rgb2: many } = this;
    out.fill(0);
    for (const [dx, y, dz] of directions) {
      const cos = dx * sin + y * mu;
      const rayleigh = 0.75 * (1 + cos * cos) / (4 * Math.PI), mie = (1 - k * k) / (1 + k * cos) ** 2 / (4 * Math.PI); // presets' g is negative
      const b = r0 * y, reach = -b + Math.sqrt(Math.max(0, b * b - r0 * r0 + this.shellKm ** 2));
      const depth = [0, 0, 0];
      for (let j = 0; j < steps; j++) {
        const a0 = j / steps, a1 = (j + 1) / steps, step = reach * (a1 * a1 - a0 * a0), a = reach * 0.5 * (a0 * a0 + a1 * a1);
        const px = dx * a, py = r0 + y * a, pz = dz * a, r = Math.hypot(px, py, pz), up = (px * sin + py * mu) / r;
        this.bounce.read(up * 0.5 + 0.5, (r - this.radiusKm) / this.model.heightKm, many);
        // After the read, which may fill cells and use the same scratch.
        const m = this.sample(r), lit = this.sunlight(r, up, sun), shown = !visible ? 1 : mirrored ? 0.5 * (visible(px, py - r0, pz) + visible(px, py - r0, -pz)) : visible(px, py - r0, pz); // The sky mirrors in z; an eclipse need not.
        for (let i = 0; i < 3; i++) {
          const attenuated = Math.exp(-m[6 + i] * step), weight = m[6 + i] > 1e-12 ? (1 - attenuated) / m[6 + i] : step;
          out[i] += Math.exp(-depth[i]) * weight * shown * ((lit ? sun[i] * (rayleigh * m[i] + mie * m[3 + i]) : 0) + many[i] * (m[i] + m[3 + i]));
          depth[i] += m[6 + i] * step;
        }
      }
    }
    for (let i = 0; i < 3; i++) out[i] *= Math.PI / directions.length;
  }

  private readonly result = new Float64Array(3);
  private readonly ratio = new Float64Array(3);

  /** Skylight on level ground at an altitude, for the sine of the Sun's elevation. `visible` is an eclipse, if there is one near. */
  skylight(altitudeKm: number, mu: number, visible: SunVisibilityAt | null = null): number {
    return this.readSky(this.dome, DOME, altitudeKm, mu, visible);
  }

  /** The sky around the horizon, as the light that makes a white level surface as bright. */
  horizonSky(altitudeKm: number, mu: number, visible: SunVisibilityAt | null = null): number {
    return this.readSky(this.around, HORIZON, altitudeKm, mu, visible);
  }

  /** The sky in one direction (a unit vector in the meter's frame), in the unit of `horizonSky`. */
  skyToward(x: number, y: number, z: number, altitudeKm: number, mu: number, visible: SunVisibilityAt | null = null): number {
    if (altitudeKm >= this.model.heightKm) return 0;
    this.integrateSky([[x, y, z]], this.radiusKm + Math.max(0, altitudeKm), mu, visible, this.result, VIEW_STEPS, false);
    return luminance(this.result[0], this.result[1], this.result[2]);
  }

  private readSky(table: LazyTable, directions: Directions, altitudeKm: number, mu: number, visible: SunVisibilityAt | null): number {
    const h = Math.min(this.model.heightKm, Math.max(0, altitudeKm));
    if (h >= this.model.heightKm) return 0;
    const { result, ratio } = this;
    table.read(0.5 + 0.5 * Math.sign(mu) * Math.sqrt(Math.abs(mu)), Math.sqrt(h / this.model.heightKm), result, true);
    const open = luminance(result[0], result[1], result[2]);
    if (!visible) return open;
    // The eclipse as a ratio, so the light has no step where a shadow first comes near.
    this.integrateSky(directions, this.radiusKm + h, mu, null, ratio);
    const whole = luminance(ratio[0], ratio[1], ratio[2]);
    this.integrateSky(directions, this.radiusKm + h, mu, visible, ratio);
    return whole > 0 ? open * luminance(ratio[0], ratio[1], ratio[2]) / whole : 0;
  }

  /** Sunlight on a surface that faces the Sun. The solid body is left to the caller: its horizon has a width. */
  sunlightAt(altitudeKm: number, mu: number): number {
    const t = transmittanceToSpace(this.model, this.radiusKm, [0, this.radiusKm + Math.max(0, altitudeKm), 0], [Math.sqrt(Math.max(0, 1 - mu * mu)), mu, 0], 96, false);
    return luminance(t[0], t[1], t[2]);
  }
}

/** One body as the camera stands to it. */
export interface MeteredBody {
  radiusKm: number;
  /** Height over the reference ellipsoid, in km. Below it counts as on it. */
  altitudeKm: number;
  /** Sine of the Sun's elevation at the camera. */
  sunUp: number;
  /** Angular radius of the Sun, in radians. */
  sunRadius: number;
  /** Null without an atmosphere. */
  sky: SkyMeter | null;
  /** An eclipse by other bodies, if one is near. */
  visible: SunVisibilityAt | null;
  /** Directions spread over the picture: x, y, z of each in the sky meter's frame, and its weight. The weights sum to 1. Without it, the place alone is metered. */
  view?: ArrayLike<number>;
  /** Other worlds in the picture. */
  seen?: readonly SeenBody[];
}

export interface SeenBody {
  /** Share of the picture its disk covers, 0 to 1, weighed as `pictureSamples` are. */
  share: number;
  /** Share of the disk that is in sunlight, 0 to 1. */
  lit: number;
  /** Sine of its elevation at the camera. */
  up: number;
}

const smoothstep = (a: number, b: number, x: number) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

/**
 * The light a camera's picture is metered at, and how far the ground and air there set the exposure (0 in open space).
 * `air` is how far it is air that lights the place, 0 without an atmosphere.
 */
export function meterBody(body: MeteredBody): { light: number; weight: number; air: number } {
  const h = Math.max(0, body.altitudeKm), near = Math.exp(-h / (GROUND_FADE * body.radiusKm));
  const air = body.sky ? 1 - Math.exp(-((body.sky.depthAbove(h) / AIR_DEPTH) ** 2)) : 0;
  const weight = 1 - (1 - near) * (1 - air);
  if (weight < 1e-4) return { light: 1, weight: 0, air };
  // A meter held level, but never blind to what faces the Sun.
  const facing = Math.sqrt(LOW_SUN ** 2 + (1 - LOW_SUN ** 2) * Math.max(0, body.sunUp) ** 2);
  // Without air there is no light in a shadow, and none is drawn: opening up for it would show nothing new, and
  // burn out the sunlit peaks and the Earth in the sky. So the meter stays with what the Sun does light. With
  // nothing sunlit in the picture, `openSky` opens it for the stars (`meteredStops`).
  let light = (1 - air) * facing;
  const horizon = -Math.sqrt(Math.max(0, 1 - (body.radiusKm / (body.radiusKm + h)) ** 2));
  if (air > 0) {
    const width = Math.max(body.sunRadius, HORIZON_HALF_WIDTH);
    const risen = smoothstep(-width, width, body.sunUp - horizon) * (body.visible?.(0, 0, 0) ?? 1);
    const sky = body.sky!, ground = (risen > 0 ? risen * facing * sky.sunlightAt(h, body.sunUp) : 0) + sky.skylight(h, body.sunUp, body.visible);
    // Half the view is gray ground, half is sky. Near sunset the sky is far brighter than what it lights:
    // metered for the ground alone, dusk would come out brighter than noon. A sky darker than the ground,
    // as in clear air at noon, does not count: the ground would be too bright.
    const place = Math.max(ground, 0.5 * (ground + sky.horizonSky(h, body.sunUp, body.visible) / CARD));
    const { view } = body;
    let metered = place;
    if (view?.length && place > 0) {
      const dip = Math.asin(horizon);
      let sum = 0;
      for (let i = 0; i < view.length; i += 4) {
        const elevation = Math.asin(Math.min(1, Math.max(-1, view[i + 1])));
        const open = smoothstep(dip - SKYLINE_HALF_WIDTH, dip + SKYLINE_HALF_WIDTH, elevation);
        let seen = (1 - open) * ground;
        if (open > 0) {
          // Below the skyline there is ground, however far the sample reaches: read the sky just above it.
          const e = Math.max(elevation, dip + 0.01), y = Math.sin(e), level = Math.cos(e) / (Math.hypot(view[i], view[i + 2]) || 1);
          seen += open * sky.skyToward(view[i] * level, y, view[i + 2] * level, h, body.sunUp, body.visible) / CARD;
        }
        sum += view[i + 3] * seen;
      }
      const late = smoothstep(...LAST_LIGHT, METER_DAYLIGHT_STOPS - METER_ADAPTATION * Math.log2(place));
      metered = place * (Math.max(ground, sum) / place) ** (VIEW_SHARE + (LAST_LIGHT_VIEW_SHARE - VIEW_SHARE) * late);
    }
    light += air * metered;
  }
  // The Moon from a dark Earth, the Earth from a dark Moon: nothing in a wide view, but not to be burnt out in a close one.
  for (const { share, lit, up } of body.seen ?? []) {
    if (share <= 0 || up <= horizon) continue;
    const reaching = lit * smoothstep(horizon, horizon + 0.02, up) * (body.sky ? body.sky.sunlightAt(h, up) : 1);
    light += Math.min(1, share) * Math.max(0, reaching - light);
  }
  return { light, weight, air };
}

/**
 * Exposure over `normalized`, in stops: a continuous function of the camera, the Sun, the bodies and their air.
 * `openSky` is what the picture would be opened to without them (`openSkyStops`): it sets the exposure as far as no
 * ground or air does. On ground without air it also applies, when it is more: there, the sky is as dark as in space.
 */
export function meteredStops(bodies: Iterable<MeteredBody>, openSky = 0): number {
  let stops = 0, open = 1;
  for (const body of bodies) {
    const { light, weight, air } = meterBody(body);
    if (weight <= 0) continue;
    const metered = limitStops(METER_DAYLIGHT_STOPS - METER_ADAPTATION * Math.log2(Math.max(light, 1e-12)));
    stops += weight * (metered + (1 - air) * Math.max(0, openSky - metered));
    open *= 1 - weight;
  }
  return Math.min(METER_MAX_STOPS, stops + open * openSky);
}
