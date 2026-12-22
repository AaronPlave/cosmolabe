/**
 * The committed Europa Clipper catalog against the NAIF kernels it names (#410).
 * Needs scripts/fetch-europa-clipper-kernels.sh; CI fetches them, a checkout
 * without them skips.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { furnishMission, localName, PATHS, readSelection } from './build-europa-clipper-mission.mjs';
import { auditMission } from './lib/clipper-audit.mjs';
import { applyAudit, auditReport, JUPITER_ARRIVAL } from './lib/clipper-catalog.mjs';
import { catalogUniverse, worstPositionError } from './lib/clipper-universe.mjs';

const selected = JSON.parse(readFileSync(PATHS.selection, 'utf8')).trajectories;
const present = selected.every(k => existsSync(resolve(PATHS.kernels, 'europa-clipper', localName(k.name))));

describe.skipIf(!present && !process.env.CI)('Europa Clipper mission kernels', () => {
  let audit, catalog, kernels, selection, spice, universe;
  beforeAll(async () => {
    ({ kernels, selection } = readSelection());
    spice = await furnishMission(kernels);
    audit = auditMission(spice, new Map(kernels.map(k => [k.local, k])), { arrival: JUPITER_ARRIVAL });
    catalog = JSON.parse(readFileSync(PATHS.catalog, 'utf8'));
    universe = await catalogUniverse(catalog, kernels.map(k => [k.local, k.bytes]));
  }, 120_000);

  it('has a catalog and a report built from exactly these kernels', () => {
    const utc = (et, digits = 0) => `${spice.et2utc(et, 'ISOC', digits)}Z`;
    expect(applyAudit(catalog, audit, kernels, utc)).toEqual(catalog);
    expect(JSON.parse(readFileSync(PATHS.report, 'utf8'))).toEqual(auditReport(audit, kernels, selection, utc));
  });

  it('covers launch to the end of the tour without a gap, and uses every file', () => {
    expect(audit.handoffs.filter(h => h.gapSeconds)).toEqual([]);
    expect(audit.start).toBeLessThan(spice.str2et('2024-10-15T00:00:00'));
    expect(audit.end).toBeGreaterThan(spice.str2et('2034-09-02T00:00:00'));
    expect(new Set(audit.pieces.map(p => p.file))).toEqual(new Set(kernels.map(k => k.local)));
  });

  it('has the published encounters', () => {
    const near = (body, utc, hours) => audit.encounters.filter(e => e.body === body && Math.abs(e.et - spice.str2et(utc)) < hours * 3600);
    expect(near('Mars', '2025-03-01T17:57:00', 1)).toHaveLength(1);
    expect(near('Earth', '2026-12-03T12:00:00', 36)).toHaveLength(1);
    expect(audit.encounters.filter(e => e.body === 'Europa').length).toBeGreaterThanOrEqual(49);
  });

  it('places the spacecraft where CSPICE does at launch, handoffs, assists, flybys and the end', () => {
    const handoffs = audit.sources.flatMap(s => [s.start, s.end]);
    expect(worstPositionError(universe, spice, 'Sun', 10, [...handoffs, ...audit.encounters.map(e => e.et)])).toBeLessThan(0.01);
    for (const [name, id] of [['Mars', 4], ['Earth', 399], ['Io', 501], ['Europa', 502], ['Ganymede', 503], ['Callisto', 504]]) {
      const epochs = audit.encounters.filter(e => e.body === name).map(e => e.et);
      if (epochs.length) expect(worstPositionError(universe, spice, name, id, epochs), name).toBeLessThan(1e-3);
    }
  });
});
