/**
 * The committed Europa Clipper catalog against the NAIF kernels it names (#410).
 * Needs scripts/fetch-europa-clipper-kernels.sh; CI fetches them, a checkout
 * without them skips. The same script gets the reduced CKs from the pinned hosted
 * build, so in CI the pointing checks fail until that build has them.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { TrajectoryCache } from '../packages/three/src/TrajectoryCache.ts';
import { kernelsForWindow } from '../apps/viewer/src/lib/geometry-kernels.ts';
import { furnishOrder, kernelName, workerKernels } from '../apps/viewer/src/lib/kernel-set.ts';
import { furnishMission, measure, PATHS, readSelection } from './build-europa-clipper-mission.mjs';
import { CLIPPER } from './lib/clipper-audit.mjs';
import { TOUR_TRAIL } from './lib/clipper-catalog.mjs';
import { selectTrajectories } from './lib/clipper-navigation.mjs';
import { catalogUniverse, trailError, worstPositionError } from './lib/clipper-universe.mjs';

const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
const local = name => resolve(PATHS.kernels, 'europa-clipper', name);
const present = readJson(PATHS.selection).trajectories.every(k => existsSync(local(k.name)));
const attitude = existsSync(PATHS.attitudeReport) ? readJson(PATHS.attitudeReport) : null;
const pointing = attitude ? ['planned', 'flown'].map(kind => attitude.outputs[kind]) : [];
const pointingPresent = pointing.length > 0 && pointing.every(k => existsSync(local(k.name)));

describe.skipIf(!present && !process.env.CI)('Europa Clipper mission kernels', () => {
  let built, catalog, kernels, selection, spice, audit, universe;
  beforeAll(async () => {
    ({ kernels, selection } = await readSelection());
    built = await measure({ kernels, selection });
    ({ spice, audit } = built);
    catalog = readJson(PATHS.catalog);
    universe = await catalogUniverse(catalog, kernels.map(k => [k.name, k.bytes]));
  }, 240_000);

  it('has a catalog, a report and an overview built from exactly these kernels', () => {
    expect(built.catalog).toEqual(catalog);
    expect(JSON.parse(JSON.stringify(built.report))).toEqual(readJson(PATHS.report));
    for (const [name, text] of Object.entries(built.overview)) expect(readFileSync(resolve(PATHS.overview, name), 'utf8') === text, name).toBe(true);
  });

  it('selected the best solution at every epoch from measured coverage', () => {
    const coverage = new Map(selection.candidates.map(k => [k.name, k.coverage]));
    expect(selectTrajectories([...coverage.keys()], n => coverage.get(n)).map(k => k.name)).toEqual(kernels.map(k => k.name));
    // `readSelection` has already checked these windows against the files; CSPICE agrees.
    for (const k of kernels) expect(spice.spkCoverage(k.name, CLIPPER), k.name).toEqual(coverage.get(k.name));
  });

  it('covers launch to the end of the design without a gap, and uses every file', () => {
    expect(audit.handoffs.filter(h => h.gapSeconds)).toEqual([]);
    expect(Math.abs(audit.start - spice.str2et('2024-10-14T17:08:34'))).toBeLessThan(5);
    expect(new Set(audit.pieces.map(p => p.file))).toEqual(new Set(kernels.map(k => k.name)));
  });

  it('has every flyby of the published tour, at its published time', () => {
    expect(audit.unmatchedFlybys).toEqual([]);
    const named = new Map(audit.encounters.filter(e => e.designation).map(e => [e.designation, e]));
    expect(['E', 'G', 'C'].map(l => [...named.keys()].filter(id => id[0] === l).length)).toEqual([53, 8, 9]);
    // The two flybys before the first Europa campaign were redesigned after publication.
    for (const [id, e] of named) expect(Math.abs(e.publishedOffsetSeconds), id).toBeLessThan({ G00: 900, G01: 60 }[id] ?? 2);
    // Altitudes the paper states for the first two Europa flybys.
    expect(Math.abs(named.get('E01').altitudeKm - 631)).toBeLessThan(5);
    expect(Math.abs(named.get('E02').altitudeKm - 278)).toBeLessThan(5);
    // NASA's figures for the two flown assists: 884 km at Mars, about 3,200 km at Earth.
    const assist = body => audit.encounters.filter(e => e.body === body);
    expect(assist('Mars')).toHaveLength(1);
    expect(Math.abs(assist('Mars')[0].et - spice.str2et('2025-03-01T17:57:00'))).toBeLessThan(120);
    expect(Math.abs(assist('Mars')[0].altitudeKm - 884)).toBeLessThan(15);
    expect(assist('Earth').filter(e => Math.abs(e.et - spice.str2et('2026-12-03T20:15:00')) < 600)).toHaveLength(1);
    // The design ends at Ganymede.
    expect(Math.abs(audit.finish.publishedOffsetSeconds)).toBeLessThan(1);
    expect(Math.abs(audit.finish.altitudeKm)).toBeLessThan(10);
  });

  it('carries planets and moons that agree between files', () => {
    for (const b of built.report.ephemerides) {
      expect(b.samples, b.body).toBeGreaterThan(0);
      expect(b.maxPositionKm, b.body).toBeLessThan(0.1);
      expect(b.maxStepKm, b.body).toBeLessThan(0.1);
    }
  });

  it('gives the viewer and its workers the same answer as the audit', async () => {
    const refs = catalog.spiceKernels.filter(k => typeof k === 'object' && /\.bsp$/.test(k.url)).map(k => ({ url: k.url }));
    const bytes = new Map(kernels.map(k => [k.name, k]));
    const furnished = furnishOrder([], refs, kernelName).map(source => ({ source, name: kernelName(source), coverage: spice.spkCoverage(kernelName(source), CLIPPER).map(([start, end]) => ({ start, end })) }));
    expect(furnished.map(k => k.name)).toEqual(kernels.map(k => k.name));
    expect(workerKernels(furnished)).toEqual(furnished);
    // A search is handed only the files near its window; precedence has to survive that.
    for (const s of [audit.sources[0], audit.sources.at(-3), audit.sources.at(-1)]) {
      const window = { start: s.start + 0.4 * (s.end - s.start), end: s.start + 0.5 * (s.end - s.start) };
      const near = kernelsForWindow(furnished, k => k.coverage, window);
      const worker = await furnishMission(near.map(k => bytes.get(k.name)));
      for (const et of [window.start, (window.start + window.end) / 2, window.end]) for (const body of ['-159', '399', '502']) {
        expect(worker.spkezr(body, et, 'J2000', 'NONE', '10')).toEqual(spice.spkezr(body, et, 'J2000', 'NONE', '10'));
      }
    }
  });

  it('places the spacecraft where CSPICE does at launch, handoffs, assists, flybys and the end', () => {
    const handoffs = audit.sources.flatMap(s => [s.start, s.end]);
    expect(worstPositionError(universe, spice, 'Sun', 10, [...handoffs, ...audit.encounters.map(e => e.et)])).toBeLessThan(0.01);
    for (const [name, id] of [['Mars', 4], ['Earth', 399], ['Io', 501], ['Europa', 502], ['Ganymede', 503], ['Callisto', 504]]) {
      const epochs = audit.encounters.filter(e => e.body === name).map(e => e.et);
      if (epochs.length) expect(worstPositionError(universe, spice, name, id, epochs), name).toBeLessThan(1e-3);
    }
  });

  it('draws a tour trail that keeps every flyby', () => {
    const at = et => { const p = spice.spkpos('-159', et, 'J2000', 'NONE', '599').position; return [p.x, p.y, p.z]; };
    // The settings the catalog gives the renderer, for the arc that holds the tour.
    const cache = TrajectoryCache.build(at, audit.arrival, audit.end, { maxPoints: TOUR_TRAIL.cachePoints, deviationThreshold: TOUR_TRAIL.cacheToleranceKm, maxDeviationKm: TOUR_TRAIL.cacheMaxDeviationKm, coverageWindows: [{ start: audit.arrival, end: audit.end }] });
    const errors = Object.fromEntries(audit.encounters.filter(e => e.designation).map(e => [e.designation, Number(trailError(cache, at, e.et - 1800, e.et + Math.min(1800, audit.end - e.et - 1), 20).toFixed(1))]));
    const worst = Math.max(...Object.values(errors));
    console.log(`Clipper tour trail: ${cache.count} points, at most ${worst} km from the path at a flyby`);
    expect(Object.entries(errors).filter(([, km]) => km >= 10)).toEqual([]);
  }, 120_000);
});

describe.skipIf(!(present && pointingPresent) && !process.env.CI)('Europa Clipper pointing kernels', () => {
  const ARRAY_PARTS = [['Europa Clipper +X solar array', 'array +X'], ['Europa Clipper -X solar array', 'array -X']];
  let scene;
  const bytes = name => readFileSync(local(name));
  beforeAll(async () => {
    for (const k of pointing) expect(createHash('sha256').update(bytes(k.name)).digest('hex'), k.name).toBe(k.sha256);
    const { kernels } = await readSelection();
    scene = await catalogUniverse(readJson(PATHS.catalog), [...kernels.map(k => [k.name, k.bytes]), ...pointing.map(k => [k.name, bytes(k.name)])]);
  }, 240_000);

  /** What the viewer reports at `et`: 'pointing', 'rest pose' or 'none'. */
  const state = (name, et) => {
    const { rotation } = scene.getBody(name), a = (rotation.rotationFor?.(et) ?? rotation).availabilityAt(et);
    return !a.available ? 'none' : a.fallbackFrame ? 'rest pose' : 'pointing';
  };

  it('has pointing exactly where the report says, for the spacecraft and each array', () => {
    for (const [name, part, without] of [['Europa Clipper', 'bus', 'none'], ...ARRAY_PARTS.map(p => [...p, 'rest pose'])]) {
      const windows = ['flown', 'planned'].flatMap(kind => attitude.coverage[kind][part].windows);
      const wrong = [];
      windows.forEach(([a, b], i) => {
        // Just inside both ends, and halfway through the gap that follows.
        if (b - a > 0.1) for (const et of [a + 0.01, b - 0.01]) if (state(name, et) !== 'pointing') wrong.push(['window', et, state(name, et)]);
        const next = windows[i + 1]?.[0];
        if (next - b > 0.1 && state(name, (b + next) / 2) !== without) wrong.push(['gap', (b + next) / 2, state(name, (b + next) / 2)]);
      });
      expect(wrong, name).toEqual([]);
    }
  });

  it('keeps the solar cells near the Sun in cruise', () => {
    // From geometry alone: a wrong frame, clock or model axis would show here.
    for (const kind of ['flown', 'planned']) expect(attitude.physical[kind].cellsToSun.medianDegrees, kind).toBeLessThan(75);
  });
});
