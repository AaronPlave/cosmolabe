/**
 * The versioned capture request (docs/capture.md): command-line shorthand to
 * JSON, and JSON to a checked, normalized request. An unknown or contradictory
 * field is refused rather than ignored, so a picture never answers a slightly
 * different question than the one asked.
 */
import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { validateViewState, ViewStateError } from '@cosmolabe/control';
import { deltaAtSeconds, etFromCalendarString, isLineSensor, pinholeCameraProblems, pinholeFromFov } from '@cosmolabe/core';
import { invalid } from './failure.mjs';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const VIEWER = join(ROOT, 'apps/viewer');
/** The largest drawing buffer every supported browser gives. */
export const MAX_IMAGE_PX = 8192;
export const GAP_KINDS = ['imagery', 'terrain', 'assets'];
const DEFAULT_TIMEOUT_S = 180;

export const isUrl = value => /^https?:\/\//i.test(value);

// ── Field checks ─────────────────────────────────────────────────────────────

export function record(value, where, fields) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid(`${where} must be an object.`);
  const extra = Object.keys(value).filter(k => !fields.includes(k));
  if (extra.length) throw invalid(`${where} has no field ${extra.map(k => JSON.stringify(k)).join(', ')}. It takes: ${fields.join(', ')}.`);
  return value;
}
function text(value, where, max = 512) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw invalid(`${where} must be a non-empty string of at most ${max} characters.`);
  return value;
}
function numbers(value, where, count) {
  if (!Array.isArray(value) || value.length !== count || !value.every(Number.isFinite)) throw invalid(`${where} must be ${count} finite numbers.`);
  return [...value];
}
function quaternion(value, where) {
  const q = numbers(value, where, 4);
  const n = Math.hypot(...q);
  if (Math.abs(n - 1) > 1e-6) throw invalid(`${where} must be a scalar-first unit quaternion [w, x, y, z]; its length is ${n}.`);
  return q.map(v => v / n);
}
function pixels(value, where, min) {
  if (!Number.isInteger(value) || value < min || value > MAX_IMAGE_PX) throw invalid(`${where} must be a whole number from ${min} to ${MAX_IMAGE_PX}.`);
  return value;
}
/** The name of a picture to write. */
export function checkOut(out, where) {
  if (typeof out !== 'string' || !out) throw invalid(`${where} is required: the picture's name, ending in .png.`);
  if (!/\.png$/i.test(out)) throw invalid(`${where} must end in .png.`);
}
const optional = (value, read) => (value === undefined ? {} : read(value));

/**
 * A UTC reading in the one form the request records, or null. `Date` rolls a
 * date that does not exist over into the next month and drops digits past the
 * millisecond, so both are checked here.
 */
function utcReading(value) {
  const read = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3})0*)?)?Z?)?$/.exec(value);
  if (!read) return null;
  const [, day, hour = '00', minute = '00', second = '00', fraction] = read;
  const midnight = Date.parse(`${day}T00:00:00Z`);
  if (Number.isNaN(midnight) || new Date(midnight).toISOString().slice(0, 10) !== day || +hour > 23 || +minute > 59) return null;
  if (+second > 59) {
    // The 61st second exists only at the end of the days a leap second was added to.
    const nextDay = midnight + 86_400_000;
    if (`${hour}:${minute}:${second}` !== '23:59:60' || deltaAtSeconds(nextDay) - deltaAtSeconds(nextDay - 1) !== 1) return null;
  }
  return `${day}T${hour}:${minute}:${second}${fraction ? `.${fraction}` : ''}Z`;
}

function time(value, where) {
  const t = record(value, where, ['utc', 'et']);
  if ((t.utc === undefined) === (t.et === undefined)) throw invalid(`${where} needs exactly one of utc and et.`);
  if (t.et !== undefined) {
    if (!Number.isFinite(t.et) || Math.abs(t.et) > 7.5e9) throw invalid(`${where}.et must be seconds past J2000 (TDB).`);
    return { et: t.et };
  }
  const utc = utcReading(text(t.utc, `${where}.utc`, 40).trim());
  if (!utc) throw invalid(`${where}.utc must be a UTC time that exists, such as 2024-07-04T00:00:00.000Z, to the millisecond at most. Use ${where}.et for finer times.`);
  return { utc };
}

function catalog(value) {
  const c = text(value, 'catalog', 4096);
  if (!isUrl(c) && /^[a-z][a-z\d+.-]+:/i.test(c)) throw invalid('catalog must be a file path or an http(s) address.');
  return c;
}

// ── Scene ────────────────────────────────────────────────────────────────────

function view(value, at) {
  if (value !== null && typeof value === 'object' && 'viewpoint' in value) {
    record(value, 'view', ['viewpoint']);
    return { viewpoint: text(value.viewpoint, 'view.viewpoint') };
  }
  let state;
  try {
    state = validateViewState(value);
  } catch (err) {
    if (err instanceof ViewStateError) throw invalid(`view must be { "viewpoint": name } or a version 1 view state: ${err.message}`);
    throw err;
  }
  if (state.time.kind === 'fixed') {
    const asked = at.et ?? etFromCalendarString(at.utc);
    if (Math.abs(asked - state.time.et) > 1e-3) throw invalid('time and the view state name different times.');
  }
  // Shared searches, profiles and measurements are checked by the viewer's own readers.
  const { events, profiles, measurements } = value;
  return { ...state, ...(events === undefined ? {} : { events }), ...(profiles === undefined ? {} : { profiles }), ...(measurements === undefined ? {} : { measurements }) };
}

function sceneRequest(value) {
  record(value, 'The request', ['version', 'mode', 'catalog', 'time', 'view', 'image', 'timeoutS', 'allowMissing', 'ids']);
  const image = record(value.image ?? {}, 'image', ['widthPx', 'heightPx', 'chrome']);
  if (image.chrome !== undefined && typeof image.chrome !== 'boolean') throw invalid('image.chrome must be true or false.');
  const at = time(value.time, 'time');
  return {
    version: 1, mode: 'scene', catalog: catalog(value.catalog), time: at, view: view(value.view, at),
    image: { widthPx: pixels(image.widthPx ?? 1600, 'image.widthPx', 16), heightPx: pixels(image.heightPx ?? 900, 'image.heightPx', 16), chrome: image.chrome ?? false },
    ...common(value),
  };
}

// ── Instrument ───────────────────────────────────────────────────────────────

function camera(value) {
  if (value && typeof value === 'object') {
    if (value.radialK1 !== undefined) throw invalid('camera.radialK1: lens distortion is not drawn yet (#282). Give the camera without it.');
    if (value.kind !== undefined && value.kind !== 'pinhole') throw invalid(`camera.kind ${JSON.stringify(value.kind)} is not drawn; only framing pinhole cameras are.`);
  }
  const c = record(value, 'camera', ['kind', 'widthPx', 'heightPx', 'focalLengthPx', 'principalPointPx', 'fovDeg', 'source']);
  const widthPx = pixels(c.widthPx, 'camera.widthPx', 2), heightPx = pixels(c.heightPx, 'camera.heightPx', 2);
  if (isLineSensor(widthPx, heightPx)) throw invalid(`camera: ${widthPx} × ${heightPx} is a line sensor; only framing cameras are drawn.`);
  const source = c.source === undefined ? undefined : text(c.source, 'camera.source');
  if (c.fovDeg !== undefined) {
    if (c.focalLengthPx !== undefined || c.principalPointPx !== undefined) throw invalid('camera takes either fovDeg or focalLengthPx with principalPointPx, not both.');
    const fovDeg = numbers(c.fovDeg, 'camera.fovDeg', 2);
    if (!fovDeg.every(v => v > 0 && v < 180)) throw invalid('camera.fovDeg must be between 0 and 180 degrees.');
    return { widthPx, heightPx, fovDeg, source: source ?? 'ideal pinhole' };
  }
  const read = { widthPx, heightPx, focalLengthPx: numbers(c.focalLengthPx, 'camera.focalLengthPx', 2), principalPointPx: numbers(c.principalPointPx, 'camera.principalPointPx', 2),
    ...(source === undefined ? {} : { source }) };
  const problems = pinholeCameraProblems({ kind: 'pinhole', ...read });
  if (problems.length) throw invalid(`camera: ${problems.join('; ')}.`);
  return read;
}

/** The pinhole a checked `camera` describes. */
export function pinholeOf(c) {
  const source = c.source ?? 'not stated';
  return c.fovDeg ? pinholeFromFov(c.widthPx, c.heightPx, c.fovDeg, source)
    : { kind: 'pinhole', widthPx: c.widthPx, heightPx: c.heightPx, focalLengthPx: c.focalLengthPx, principalPointPx: c.principalPointPx, calibration: { source } };
}

const POSES = {
  explicit: p => ({ ...placed(p, ['cameraToFrame']), cameraToFrame: quaternion(p.cameraToFrame, 'pose.cameraToFrame') }),
  spacecraft: p => {
    const at = placed(p, ['bodyToFrame', 'mounting']);
    const m = record(p.mounting, 'pose.mounting', ['cameraToBody', 'offsetKm']);
    return { ...at, bodyToFrame: quaternion(p.bodyToFrame, 'pose.bodyToFrame'),
      mounting: { cameraToBody: quaternion(m.cameraToBody, 'pose.mounting.cameraToBody'), ...optional(m.offsetKm, v => ({ offsetKm: numbers(v, 'pose.mounting.offsetKm', 3) })) } };
  },
  spice: p => {
    record(p, 'pose', ['source', 'observer', 'instrumentFrame', 'cameraToInstrument', 'abcorr']);
    if (p.abcorr !== undefined && !['NONE', 'LT', 'LT+S'].includes(p.abcorr)) throw invalid('pose.abcorr must be NONE, LT or LT+S.');
    return { source: 'spice', observer: text(p.observer, 'pose.observer'), instrumentFrame: text(p.instrumentFrame, 'pose.instrumentFrame'),
      ...optional(p.cameraToInstrument, v => ({ cameraToInstrument: quaternion(v, 'pose.cameraToInstrument') })), abcorr: p.abcorr ?? 'LT+S' };
  },
  sensor: p => {
    record(p, 'pose', ['source', 'sensor']);
    return { source: 'sensor', sensor: text(p.sensor, 'pose.sensor') };
  },
};
function placed(p, attitude) {
  record(p, 'pose', ['source', 'frame', 'center', 'positionKm', ...attitude]);
  for (const field of ['positionKm', ...attitude]) if (p[field] === undefined) throw invalid(`pose.${field} is missing; a position or attitude is never guessed.`);
  return { source: p.source, frame: text(p.frame, 'pose.frame'), center: text(p.center, 'pose.center'), positionKm: numbers(p.positionKm, 'pose.positionKm', 3) };
}

function instrumentRequest(value) {
  record(value, 'The request', ['version', 'mode', 'catalog', 'exposure', 'target', 'camera', 'pose', 'timeoutS', 'allowMissing', 'ids']);
  if (value.pose === null || typeof value.pose !== 'object' || !Object.hasOwn(POSES, value.pose.source)) throw invalid(`pose.source must be one of ${Object.keys(POSES).join(', ')}.`);
  return {
    version: 1, mode: 'instrument', catalog: catalog(value.catalog), exposure: time(value.exposure, 'exposure'), target: text(value.target, 'target'),
    camera: camera(value.camera), pose: POSES[value.pose.source](value.pose), ...common(value),
  };
}

function common(value) {
  const timeoutS = value.timeoutS ?? DEFAULT_TIMEOUT_S;
  if (!Number.isFinite(timeoutS) || timeoutS <= 0 || timeoutS > 3600) throw invalid('timeoutS must be more than 0 and at most 3600 seconds.');
  const allowMissing = value.allowMissing ?? [];
  if (!Array.isArray(allowMissing) || !allowMissing.every(k => GAP_KINDS.includes(k))) throw invalid(`allowMissing takes ${GAP_KINDS.join(', ')}.`);
  const out = { timeoutS, allowMissing: [...new Set(allowMissing)] };
  if (value.ids !== undefined) {
    const ids = record(value.ids, 'ids', ['request', 'run', 'observation']);
    out.ids = Object.fromEntries(Object.entries(ids).map(([k, v]) => [k, text(v, `ids.${k}`, 256)]));
  }
  return out;
}

/** Check a request and fill in its defaults. Throws a `CaptureError`. */
export function validateRequest(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid('The request must be a JSON object.');
  if (value.version !== 1) throw invalid(`Unsupported request version ${JSON.stringify(value.version)}; this command reads version 1.`);
  if (value.mode === 'scene') return sceneRequest(value);
  if (value.mode === 'instrument') return instrumentRequest(value);
  throw invalid('mode must be "scene" or "instrument".');
}

// ── View links ───────────────────────────────────────────────────────────────

/**
 * The catalog and view of a shared link, as a request's `catalog`, `time` and
 * `view`. The link's site is never contacted: its catalog is the file of the
 * same name in this repository's viewer.
 */
export function readViewLink(link) {
  let params;
  try { params = new URL(link).searchParams; } catch { throw invalid('--view-link must be a complete link.'); }
  const text = params.get('view');
  if (text === null) throw invalid('The link has no view. Copy it with Share view in the viewer.');
  let state;
  try { state = JSON.parse(text); } catch { throw invalid('The view in the link is not valid JSON.'); }
  let path;
  const name = params.get('catalog'), entry = params.get('entry');
  if (name) path = resolve(VIEWER, `${name}.json`);
  else if (entry?.startsWith('examples/')) {
    const index = JSON.parse(readFileSync(join(VIEWER, 'test-catalogs/index.json'), 'utf8'));
    const found = index.catalogs.find(c => c.id === entry.slice('examples/'.length));
    if (!found) throw invalid(`The link's catalog ${JSON.stringify(entry)} is not one of this repository's examples.`);
    path = resolve(VIEWER, 'test-catalogs', found.catalog);
  } else throw invalid(entry ? `The link names ${JSON.stringify(entry)}, a catalog of another site, which is never opened. Use --request with the catalog and the view state.` : 'The link names no catalog.');
  if (!path.startsWith(VIEWER + sep)) throw invalid('The link names a catalog outside the viewer.');
  const t = state?.time;
  return { catalog: relative(process.cwd(), path) || path, view: state, ...(t?.kind === 'fixed' ? { time: { et: t.et } } : {}) };
}

// ── Command line ─────────────────────────────────────────────────────────────

export const USAGE = `Usage:
  node scripts/capture.mjs scene --catalog <path|URL> --utc <time> --viewpoint <name> --out view.png
  node scripts/capture.mjs scene --view-link <link> --out view.png
  node scripts/capture.mjs instrument --request exposure.json --out exposure.png
  node scripts/capture.mjs validate --request exposure.json
Many pictures, with the scene kept between them:
  node scripts/capture.mjs batch --requests pictures.json [--overwrite] [--stop-on-failure]
  node scripts/capture.mjs serve [--name default] [--out-dir .] [--idle-timeout 1800]
  node scripts/capture.mjs send [--name default] --request exposure.json --out exposure.png
  node scripts/capture.mjs status|stop [--name default]
Options of scene, instrument and send:
  --request <file|->     the JSON request itself, from a file or stdin
  --size <W>x<H>         scene size in pixels (1600x900)
  --chrome               include the viewer's panels
  --timeout <seconds>    give up after this long (180)
  --allow-missing <kind> accept a gap: imagery, terrain or assets (repeatable)
  --overwrite            replace an existing picture and its JSON
See docs/capture.md.`;

const FLAGS = {
  request: { type: 'string' }, catalog: { type: 'string' }, utc: { type: 'string' }, viewpoint: { type: 'string' }, 'view-link': { type: 'string' },
  size: { type: 'string' }, chrome: { type: 'boolean' }, timeout: { type: 'string' }, 'allow-missing': { type: 'string', multiple: true },
  out: { type: 'string' }, overwrite: { type: 'boolean' }, help: { type: 'boolean' },
};

const NAME = { name: { type: 'string', default: 'default' }, help: { type: 'boolean' } };
/** The commands that take no request of their own, or several. */
const SESSION_FLAGS = {
  batch: { requests: { type: 'string' }, overwrite: { type: 'boolean', default: false }, 'stop-on-failure': { type: 'boolean', default: false }, help: { type: 'boolean' } },
  serve: { ...NAME, 'out-dir': { type: 'string', default: '.' }, 'idle-timeout': { type: 'string', default: '1800' } },
  status: NAME,
  stop: NAME,
};
const COMMANDS = ['scene', 'instrument', 'validate', 'send', ...Object.keys(SESSION_FLAGS)];

function readFlags(args, options) {
  try { return parseArgs({ args, options, strict: true }).values; } catch (err) { throw invalid(err.message); }
}
function readJson(path, what, readInput) {
  let body;
  try { body = readInput(path); } catch (err) { throw invalid(`The ${what} could not be read: ${err.message}`); }
  try { return JSON.parse(body); } catch (err) { throw invalid(`The ${what} is not valid JSON: ${err.message}`); }
}

function parseSessionCommand(command, args, readInput) {
  const flags = readFlags(args, SESSION_FLAGS[command]);
  if (flags.help) return { command: 'help' };
  if (command === 'batch') {
    if (flags.requests === undefined) throw invalid('batch needs --requests <file>, or --requests - for stdin.');
    return { command, batch: readJson(flags.requests, 'batch', readInput), overwrite: flags.overwrite, stopOnFailure: flags['stop-on-failure'] };
  }
  if (command !== 'serve') return { command, name: flags.name };
  const idleTimeoutS = Number(flags['idle-timeout']);
  // A timer of Node.js counts at most 2^31 ms.
  if (!(idleTimeoutS > 0 && idleTimeoutS <= 2_000_000)) throw invalid('--idle-timeout must be more than 0 and at most 2000000 seconds.');
  return { command, name: flags.name, outDir: flags['out-dir'], idleTimeoutS };
}

/** @returns {{ command: string, request?: object, out?: string, overwrite?: boolean, name?: string }} what the other commands take is in `parseSessionCommand` */
export function parseCommand(argv, readInput = path => readFileSync(path === '-' ? 0 : path, 'utf8')) {
  const [command, ...rest] = argv;
  if (command === undefined || command === '--help' || command === 'help') return { command: 'help' };
  if (!COMMANDS.includes(command)) throw invalid(`Unknown command ${JSON.stringify(command)}. Use ${COMMANDS.slice(0, -1).join(', ')} or ${COMMANDS.at(-1)}.`);
  if (Object.hasOwn(SESSION_FLAGS, command)) return parseSessionCommand(command, rest, readInput);
  const flags = readFlags(rest, command === 'send' ? { ...FLAGS, ...NAME } : FLAGS);
  if (flags.help) return { command: 'help' };
  const shorthand = ['catalog', 'utc', 'viewpoint', 'view-link', 'size', 'chrome'].filter(f => flags[f] !== undefined);
  let value;
  if (flags.request !== undefined) {
    if (shorthand.length) throw invalid(`--${shorthand[0]} cannot be combined with --request; put it in the request.`);
    value = readJson(flags.request, 'request', readInput);
  } else {
    if (command !== 'scene' && command !== 'send') throw invalid(`${command} needs --request <file>, or --request - for stdin.`);
    value = { version: 1, mode: 'scene' };
    if (flags['view-link'] !== undefined) {
      if (flags.catalog !== undefined || flags.viewpoint !== undefined) throw invalid('--view-link already names a catalog and a view.');
      Object.assign(value, readViewLink(flags['view-link']));
      if (!value.time && flags.utc === undefined) throw invalid('The link does not fix a time. Add --utc.');
    } else {
      for (const f of ['catalog', 'utc', 'viewpoint']) if (flags[f] === undefined) throw invalid(`${command} needs --${f}, or --view-link, or --request.`);
      value.catalog = flags.catalog;
      value.view = { viewpoint: flags.viewpoint };
    }
    if (flags.utc !== undefined) value.time = { utc: flags.utc };
    value.image = { chrome: flags.chrome ?? false };
    if (flags.size !== undefined) {
      const m = /^(\d+)x(\d+)$/.exec(flags.size);
      if (!m) throw invalid('--size must look like 1600x900.');
      value.image.widthPx = Number(m[1]);
      value.image.heightPx = Number(m[2]);
    }
  }
  if (value && typeof value === 'object') {
    if (flags.timeout !== undefined) value.timeoutS = Number(flags.timeout);
    if (flags['allow-missing']) value.allowMissing = flags['allow-missing'].flatMap(k => k.split(','));
  }
  const request = validateRequest(value);
  if (command !== 'validate') {
    if (command !== 'send' && request.mode !== command) throw invalid(`The request is for ${request.mode}, not ${command}.`);
    checkOut(flags.out, '--out');
  }
  return { command, request, out: flags.out, overwrite: flags.overwrite ?? false, ...(command === 'send' ? { name: flags.name } : {}) };
}
