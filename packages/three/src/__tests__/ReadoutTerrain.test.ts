import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReadoutTerrain } from '../ReadoutTerrain.js';
import type { BodyMesh } from '../BodyMesh.js';

afterEach(() => vi.restoreAllMocks());

describe('informational terrain reads', () => {
  it('advances cold work across frames and discards work from old revisions', () => {
    const readout = new ReadoutTerrain();
    let chunks = 0, cancelled = 0;
    const body = { terrainRevision: 1, sampleResidentTerrainSteps: function* () {
      try { for (let i = 0; i < 200; i++) { chunks++; yield; } return null; }
      finally { cancelled++; }
    } } as unknown as BodyMesh;
    vi.spyOn(performance, 'now').mockReturnValue(0);
    const point = { latDeg: 1, lonDeg: 2, heightKm: 3 };
    readout.altitude(body, point, 0);
    expect(chunks).toBe(64);
    readout.altitude(body, point, 16);
    expect(chunks).toBe(128);
    Object.assign(body, { terrainRevision: 2 });
    readout.altitude(body, point, 32);
    expect(cancelled).toBe(1);
    expect(chunks).toBe(192);
  });

  it('holds a coherent altitude during horizontal motion and updates vertical motion without resampling', () => {
    vi.spyOn(performance, 'now').mockReturnValue(0);
    const readout = new ReadoutTerrain();
    let unavailable = false;
    const query = vi.fn((lat: number, lon: number) => (function* () {
      yield; return unavailable ? null : { elevationKm: 100 * (lat + lon) + 1 };
    })());
    const body = { terrainRevision: 1, sampleResidentTerrainSteps: query } as unknown as BodyMesh;
    expect(readout.altitude(body, { latDeg: 0, lonDeg: 0, heightKm: 100 }, 0)).toBe(99);
    expect(readout.altitude(body, { latDeg: 0, lonDeg: 0, heightKm: 110 }, 20)).toBe(109);
    expect(query).toHaveBeenCalledTimes(1);
    // Continuous motion: a different reference height must not be mixed with
    // the old ground, so the last complete reading is held until refresh.
    expect(readout.altitude(body, { latDeg: 0.01, lonDeg: 0, heightKm: 500 }, 40)).toBe(109);
    expect(readout.altitude(body, { latDeg: 0.01, lonDeg: 0, heightKm: 500 }, 200)).toBeCloseTo(498, 9);
    expect(query).toHaveBeenLastCalledWith(0.01, 0);
    expect(readout.altitude(body, { latDeg: 0.01, lonDeg: 0, heightKm: 501 }, 201)).toBeCloseTo(499, 9);
    expect(query).toHaveBeenCalledTimes(2);
    Object.assign(body, { terrainRevision: 2 }); unavailable = true;
    const point = { latDeg: 0.01, lonDeg: 0, heightKm: 501 };
    expect(readout.altitude(body, point, 300)).toBeNull();
    expect(readout.altitude(body, point, 400)).toBeNull();
    expect(readout.altitude(body, point, 1000)).toBeNull();
    expect(query).toHaveBeenCalledTimes(3);
    const other = { terrainRevision: 2, sampleResidentTerrainSteps: query } as unknown as BodyMesh;
    readout.altitude(other, point, 1001);
    expect(query).toHaveBeenCalledTimes(4);
  });

  // Two spacecraft over the same parent body share one parent-terrain readout.
  function parentTerrain(cold = 1) {
    const cancelled: number[] = [];
    const query = vi.fn((lat: number, lon: number) => (function* () {
      try { for (let i = 0; i < cold; i++) yield; return { elevationKm: lat + lon }; }
      finally { cancelled.push(lat); }
    })());
    const body = { terrainRevision: 1, sampleResidentTerrainSteps: query } as unknown as BodyMesh;
    return { body, query, cancelled };
  }

  it('never shows a warm reading from the previously selected body over the same parent', () => {
    vi.spyOn(performance, 'now').mockReturnValue(0);
    const readout = new ReadoutTerrain();
    const { body: mars, query } = parentTerrain();
    const a = { name: 'A' }, b = { name: 'B' };
    // A at a subpoint with 2 km terrain, flying 10 km above it.
    expect(readout.altitude(mars, { latDeg: 1, lonDeg: 1, heightKm: 12 }, 0, a)).toBe(10);
    // B is selected 50 ms later over a different subpoint (terrain 0.02 km).
    // Within the refresh interval A's reading would still have been held.
    expect(readout.altitude(mars, { latDeg: 0.01, lonDeg: 0.01, heightKm: 5 }, 50, b)).toBeCloseTo(4.98, 9);
    expect(query).toHaveBeenLastCalledWith(0.01, 0.01);
    // Switching back to A is a new subject again, not B's reading.
    expect(readout.altitude(mars, { latDeg: 1, lonDeg: 1, heightKm: 12 }, 60, a)).toBe(10);
  });

  it('discards in-flight work for the previously selected body', () => {
    vi.spyOn(performance, 'now').mockReturnValue(0);
    const readout = new ReadoutTerrain();
    const { body: mars, query, cancelled } = parentTerrain(100);
    const a = { name: 'A' }, b = { name: 'B' };
    // A's cold sample needs two calls of work; select B before it completes.
    expect(readout.altitude(mars, { latDeg: 1, lonDeg: 1, heightKm: 12 }, 0, a)).toBeNull();
    expect(readout.altitude(mars, { latDeg: 0.01, lonDeg: 0.01, heightKm: 5 }, 16, b)).toBeNull();
    expect(cancelled).toEqual([1]);
    expect(query).toHaveBeenLastCalledWith(0.01, 0.01);
    // A's query can never complete and publish into B's readout.
    let value: number | null = null;
    for (let t = 32; value == null && t < 1000; t += 16) value = readout.altitude(mars, { latDeg: 0.01, lonDeg: 0.01, heightKm: 5 }, t, b);
    expect(value).toBeCloseTo(4.98, 9);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('falls back to unknown after a seek or jump instead of holding an unrelated reading', () => {
    vi.spyOn(performance, 'now').mockReturnValue(0);
    const readout = new ReadoutTerrain();
    const { body: mars, cancelled } = parentTerrain(100);
    const subject = { name: 'A' };
    let value: number | null = null;
    for (let t = 0; value == null; t += 16) value = readout.altitude(mars, { latDeg: 1, lonDeg: 1, heightKm: 12 }, t, subject);
    expect(value).toBe(10);
    // Same subject, same refresh window, but a time seek moved its subpoint
    // 2 degrees: neither the warm reading nor stale in-flight work survives.
    expect(readout.altitude(mars, { latDeg: 3, lonDeg: 1, heightKm: 12 }, 20, subject)).toBeNull();
    expect(readout.altitude(mars, { latDeg: 1, lonDeg: 1.5, heightKm: 12 }, 30, subject)).toBeNull();
    expect(cancelled).toContain(3);
    value = null;
    for (let t = 40; value == null && t < 1000; t += 16) value = readout.altitude(mars, { latDeg: 1, lonDeg: 1.5, heightKm: 12 }, t, subject);
    expect(value).toBeCloseTo(9.5, 9);
  });
});

describe('readout status', () => {
  it('says whether a reading is current, held, pending or uncovered', () => {
    vi.spyOn(performance, 'now').mockReturnValue(0);
    const readout = new ReadoutTerrain();
    let covered = true;
    const body = { terrainRevision: 1, sampleResidentTerrainSteps: () => (function* () {
      yield; return covered ? { elevationKm: 1 } : null;
    })() } as unknown as BodyMesh;
    expect(readout.read(body, { latDeg: 0, lonDeg: 0, heightKm: 3 }, 0)).toMatchObject({ status: 'current', altitudeKm: 2 });
    // Moving within the jump distance before a refresh: the old ground is held.
    expect(readout.read(body, { latDeg: 0.01, lonDeg: 0, heightKm: 3 }, 20).status).toBe('held');
    readout.reset();
    covered = false;
    // A completed query with no decoded terrain is uncovered, not still sampling.
    expect(readout.read(body, { latDeg: 5, lonDeg: 5, heightKm: 3 }, 1000)).toMatchObject({ status: 'uncovered', altitudeKm: null });
    // A jump away before any reading there completes is pending.
    const slow = { terrainRevision: 1, sampleResidentTerrainSteps: () => (function* () {
      for (let i = 0; i < 1000; i++) yield; return { elevationKm: 1 };
    })() } as unknown as BodyMesh;
    expect(new ReadoutTerrain().read(slow, { latDeg: 9, lonDeg: 9, heightKm: 3 }, 0).status).toBe('pending');
  });
});

describe('reach of a held reading (#349)', () => {
  // A body 1,000 km in radius: 0.001° is about 17 m along the ground.
  function sized(cold = 1) {
    const query = vi.fn(() => (function* () { for (let i = 0; i < cold; i++) yield; return { elevationKm: 0 }; })());
    const body = { terrainRevision: 1, sampleResidentTerrainSteps: query, surfaceRadiusAtLat: () => 1000 } as unknown as BodyMesh;
    return { body, query };
  }

  it('treats a subpoint that differs only in the last bits as the same one', () => {
    vi.spyOn(performance, 'now').mockReturnValue(0);
    const { body, query } = sized();
    const readout = new ReadoutTerrain();
    expect(readout.read(body, { latDeg: 10, lonDeg: 20, heightKm: 1 }, 0).status).toBe('current');
    expect(readout.read(body, { latDeg: 10 + 1e-12, lonDeg: 20, heightKm: 1 }, 500)).toMatchObject({ status: 'current', altitudeKm: 1 });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('holds a reading within a reach proportional to the height, and no farther', () => {
    vi.spyOn(performance, 'now').mockReturnValue(0);
    // A slow sample, so the held reading stays in view while the new one is worked on.
    const { body } = sized(10_000);
    const readout = new ReadoutTerrain();
    let r = readout.read(body, { latDeg: 0, lonDeg: 0, heightKm: 30 }, 0);
    for (let t = 1; r.status !== 'current' && t < 1000; t++) r = readout.read(body, { latDeg: 0, lonDeg: 0, heightKm: 30 }, t);
    expect(r.altitudeKm).toBe(30);
    // 30 km up, a camera 5 km away (about 0.29°) still shows its reading from there.
    expect(readout.read(body, { latDeg: 0.29, lonDeg: 0, heightKm: 30 }, 1100)).toMatchObject({ status: 'held', altitudeKm: 30 });
    // 20 km away is beyond half its height: no reading until a sample there completes.
    expect(readout.read(body, { latDeg: 1.2, lonDeg: 0, heightKm: 30 }, 1200)).toMatchObject({ status: 'pending', altitudeKm: null });
  });

  it('keeps the reach from collapsing near the ground, and bounds how long a reading from elsewhere is held', () => {
    vi.spyOn(performance, 'now').mockReturnValue(0);
    const { body } = sized(10_000);
    const readout = new ReadoutTerrain();
    let r = readout.read(body, { latDeg: 0, lonDeg: 0, heightKm: 0.002 }, 0);
    for (let t = 1; r.status !== 'current' && t < 1000; t++) r = readout.read(body, { latDeg: 0, lonDeg: 0, heightKm: 0.002 }, t);
    // 2 m up, moving 5 m is within the 10 m minimum reach.
    expect(readout.read(body, { latDeg: 0.0003, lonDeg: 0, heightKm: 0.002 }, 1100).status).toBe('held');
    // Past the hold limit a reading from elsewhere is no longer shown.
    expect(readout.read(body, { latDeg: 0.0003, lonDeg: 0, heightKm: 0.002 }, 40_000).status).toBe('pending');
  });
});

describe('coarse grids (#349)', () => {
  it('refines a reading answered by a coarser grid: asks for the finest, and is not current until it answers', () => {
    vi.spyOn(performance, 'now').mockReturnValue(0);
    let state: 'parent-fallback' | 'finest' = 'parent-fallback', elevationKm = 0.16, revision = 1;
    const requestTerrainDetail = vi.fn();
    const body = {
      get terrainRevision() { return revision; },
      sampleResidentTerrainSteps: () => (function* () { yield; return { elevationKm }; })(),
      terrainCubeCoverage: () => ({ state, availableLevel: 8, residentLevel: state === 'finest' ? 8 : 3, residentTileId: null }),
      requestTerrainDetail,
    } as unknown as BodyMesh;
    const readout = new ReadoutTerrain();
    const point = { latDeg: -89.7, lonDeg: 0.8, heightKm: 0.5 };
    const coarse = readout.read(body, point, 0);
    expect(coarse).toMatchObject({ status: 'held', refining: true });
    expect(coarse.altitudeKm).toBeCloseTo(0.34, 9);
    expect(requestTerrainDetail).toHaveBeenCalledWith(-89.7, 0.8);
    // The finest grid arrives: the revision moves on, and the place is read again.
    state = 'finest'; elevationKm = 0; revision = 2;
    const fine = readout.read(body, point, 100);
    expect(fine).toMatchObject({ status: 'current', refining: false, altitudeKm: 0.5 });
  });
});

describe('terrain revisions (#349)', () => {
  it('holds a completed reading through terrain refinement, marked as refining, until the new terrain answers', () => {
    vi.spyOn(performance, 'now').mockReturnValue(0);
    const readout = new ReadoutTerrain();
    let elevationKm = 1, steps = 1;
    const body = { terrainRevision: 1, sampleResidentTerrainSteps: () => (function* () {
      for (let i = 0; i < steps; i++) yield; return { elevationKm };
    })() } as unknown as BodyMesh & { terrainRevision: number };
    expect(readout.read(body, { latDeg: 0, lonDeg: 0, heightKm: 3 }, 0)).toMatchObject({ status: 'current', altitudeKm: 2, refining: false });
    // The camera zooms in: finer tiles arrive, the revision moves on, and the
    // new query takes many frames. The reading is kept, never dropped.
    body.terrainRevision = 2; elevationKm = 1.2; steps = 1e6;
    for (let t = 16; t < 400; t += 16) {
      const r = readout.read(body, { latDeg: 0, lonDeg: 0, heightKm: 3 }, t);
      expect(r).toMatchObject({ status: 'held', altitudeKm: 2, refining: true });
    }
    // Revisions moving on repeatedly while zooming do not starve the reading either.
    body.terrainRevision = 3;
    expect(readout.read(body, { latDeg: 0, lonDeg: 0, heightKm: 3 }, 400)).toMatchObject({ status: 'held', refining: true, altitudeKm: 2 });
    // Once the new terrain answers, it is current on the new elevation.
    steps = 1; body.terrainRevision = 4;
    let r = readout.read(body, { latDeg: 0, lonDeg: 0, heightKm: 3 }, 500);
    for (let t = 516; r.status !== 'current' && t < 2000; t += 16) r = readout.read(body, { latDeg: 0, lonDeg: 0, heightKm: 3 }, t);
    expect(r).toMatchObject({ status: 'current', refining: false });
    expect(r.altitudeKm).toBeCloseTo(1.8, 9);
  });

  it('still clears a held reading on a seek away or another subject', () => {
    vi.spyOn(performance, 'now').mockReturnValue(0);
    const readout = new ReadoutTerrain();
    const body = { terrainRevision: 1, sampleResidentTerrainSteps: () => (function* () {
      for (let i = 0; i < 1000; i++) yield; return { elevationKm: 1 };
    })() } as unknown as BodyMesh & { terrainRevision: number };
    const fast = { terrainRevision: 1, sampleResidentTerrainSteps: () => (function* () { yield; return { elevationKm: 1 }; })() } as unknown as BodyMesh;
    expect(readout.read(fast, { latDeg: 0, lonDeg: 0, heightKm: 3 }, 0).status).toBe('current');
    expect(readout.read(body, { latDeg: 0, lonDeg: 0, heightKm: 3 }, 10).status).toBe('pending');
  });
});

describe('simulation time (#349)', () => {
  it('does not carry a reading from another subpoint across a time seek, however close', () => {
    vi.spyOn(performance, 'now').mockReturnValue(0);
    const readout = new ReadoutTerrain();
    let steps = 1;
    const body = { terrainRevision: 1, sampleResidentTerrainSteps: () => (function* () {
      for (let i = 0; i < steps; i++) yield; return { elevationKm: 1 };
    })() } as unknown as BodyMesh;
    // Landed: a reading at the landing site at ET 1000.
    expect(readout.read(body, { latDeg: 0, lonDeg: 0, heightKm: 1 }, 0, body, 1000)).toMatchObject({ status: 'current', altitudeKm: 0 });
    steps = 1e6;
    // Ordinary motion a few seconds on: held.
    expect(readout.read(body, { latDeg: 0.001, lonDeg: 0, heightKm: 1.003 }, 50, body, 1005).status).toBe('held');
    // A seek to the flight ten minutes later, a few metres away: not held.
    expect(readout.read(body, { latDeg: 0.002, lonDeg: 0, heightKm: 1.003 }, 60, body, 1600)).toMatchObject({ status: 'pending', altitudeKm: null });
  });

  it('keeps a same-subpoint reading across time, with the subject\'s height now (paused zoom, a vertical seek)', () => {
    vi.spyOn(performance, 'now').mockReturnValue(0);
    const readout = new ReadoutTerrain();
    const body = { terrainRevision: 1, sampleResidentTerrainSteps: () => (function* () { yield; return { elevationKm: 1 }; })() } as unknown as BodyMesh;
    expect(readout.read(body, { latDeg: 0, lonDeg: 0, heightKm: 1 }, 0, body, 1000).altitudeKm).toBe(0);
    expect(readout.read(body, { latDeg: 0, lonDeg: 0, heightKm: 1.003 }, 10, body, 5000)).toMatchObject({ status: 'current' });
    expect(readout.read(body, { latDeg: 0, lonDeg: 0, heightKm: 1.003 }, 10, body, 5000).altitudeKm).toBeCloseTo(0.003, 9);
  });
});

describe('seeks, playback rate and source changes (#349)', () => {
  const slowBody = (extra: Record<string, unknown> = {}) => {
    let steps = 1;
    const body = { terrainRevision: 1, terrainSourceId: 'lola', terrainSourceRevision: 'v1', ...extra, sampleResidentTerrainSteps: () => (function* () {
      for (let i = 0; i < steps; i++) yield; return { elevationKm: 1 };
    })() } as unknown as BodyMesh & { terrainRevision: number; terrainSourceId: string; terrainSourceRevision: string };
    return { body, slow: () => { steps = 1e6; } };
  };
  it('holds a nearby reading through playback, forward or reverse, and drops it on a paused seek', () => {
    vi.spyOn(performance, 'now').mockReturnValue(0);
    const { body, slow } = slowBody();
    const readout = new ReadoutTerrain();
    expect(readout.read(body, { latDeg: 0, lonDeg: 0, heightKm: 2 }, 0, body, { et: 1000, rate: 10 }).status).toBe('current');
    slow();
    // 10x for 0.5 s of wall time: 5 s of simulation, as the rate explains.
    expect(readout.read(body, { latDeg: 0.001, lonDeg: 0, heightKm: 2 }, 500, body, { et: 1005, rate: 10 }).status).toBe('held');
    expect(readout.read(body, { latDeg: 0.001, lonDeg: 0, heightKm: 2 }, 500, body, { et: 995, rate: -10 }).status).toBe('held');
    // Paused, the clock moved 20 s: a seek, however close the new subpoint.
    expect(readout.read(body, { latDeg: 0.001, lonDeg: 0, heightKm: 2 }, 500, body, { et: 1020, rate: 0 })).toMatchObject({ status: 'pending', altitudeKm: null });
  });

  it('runs out between samples at a high rate rather than holding an old reading', () => {
    vi.spyOn(performance, 'now').mockReturnValue(0);
    const { body, slow } = slowBody();
    const readout = new ReadoutTerrain();
    readout.read(body, { latDeg: 0, lonDeg: 0, heightKm: 2 }, 0, body, { et: 0, rate: 1000 });
    slow();
    expect(readout.read(body, { latDeg: 0.001, lonDeg: 0, heightKm: 2 }, 200, body, { et: 200, rate: 1000 }).status).toBe('pending');
  });

  it('keeps a reading through refinement of the same source, never across a source change', () => {
    vi.spyOn(performance, 'now').mockReturnValue(0);
    const { body, slow } = slowBody();
    const readout = new ReadoutTerrain();
    readout.read(body, { latDeg: 0, lonDeg: 0, heightKm: 2 }, 0, body, { et: 0, rate: 0 });
    slow();
    body.terrainRevision = 2;
    expect(readout.read(body, { latDeg: 0, lonDeg: 0, heightKm: 2 }, 16, body, { et: 0, rate: 0 })).toMatchObject({ status: 'held', refining: true });
    body.terrainRevision = 3; body.terrainSourceRevision = 'v2';
    expect(readout.read(body, { latDeg: 0, lonDeg: 0, heightKm: 2 }, 32, body, { et: 0, rate: 0 })).toMatchObject({ status: 'pending', altitudeKm: null });
  });
});
