#!/usr/bin/env node
// Writes apps/viewer/test-catalogs/cassini-observations.json — real Cassini ISS
// observations of SOI (2004 DOY 183–185) as a **Cosmographia-format**
// observation catalog (issue #28, Phase 2).
//
// One acquisition per COISS_2004 image index record. A Cosmographia item is
// body-fixed on a candidate coverage body, so a record can occur in multiple
// items. Candidate names come from the image index and associated RMS geometry
// tables; surface intersections are evaluated by the viewer at the image epoch.
//
// Run: node scripts/generate-observation-catalog.mjs [--index path/to/index.tab]
//
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = resolve(repoRoot, 'apps/viewer/test-catalogs/cassini-observations.json');
const FIXTURE = resolve(repoRoot, 'packages/core/src/__tests__/__fixtures__/pds-geometry-soi.json');

/** Archive instrument → the Sensor body cassini-soi.json defines for it. */
const SENSORS = { ISSNA: 'ISS NAC', ISSWA: 'ISS WAC' };
/** Footprint colours per sensor, for the observations demo. */
const COLORS = { 'ISS NAC': [0.2, 0.48, 0.75], 'ISS WAC': [0.76, 0.42, 0.19] };
/** Archive target → catalog body name (the ones cassini-soi.json defines). */
const BODY = (t) => t.charAt(0).toUpperCase() + t.slice(1).toLowerCase();

/** `2004-183T03:11:40.291` (PDS3 day-of-year) or ISO calendar → ISO 8601
 *  calendar UTC with an explicit `Z`. The designator is what this repo's
 *  catalogs require (catalog-time-strings.test.ts): a naive string is local
 *  time to any reader that cannot reach str2et. */
function cosmoTime(s) {
  const doy = /^(\d{4})-(\d{3})T(\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/.exec(s);
  if (doy) {
    const d = new Date(Date.UTC(Number(doy[1]), 0, Number(doy[2])));
    return `${d.toISOString().slice(0, 10)}T${doy[3]}Z`;
  }
  const iso = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2}(?:\.\d+)?)Z?$/.exec(s);
  if (iso) return `${iso[1]}T${iso[2]}Z`;
  throw new Error(`unreadable time ${JSON.stringify(s)}`);
}

const INDEX_FIXTURE = resolve(repoRoot, 'packages/core/src/__tests__/__fixtures__/pds-image-index-soi.json');
const INDEX_SOURCE = 'https://pds-rings.seti.org/holdings/volumes/COISS_2xxx/COISS_2004/index/index.tab';
const KNOWN = new Set(['Saturn', 'Mimas', 'Enceladus', 'Tethys', 'Dione', 'Rhea', 'Titan', 'Hyperion', 'Iapetus', 'Phoebe']);
const { rows } = JSON.parse(readFileSync(FIXTURE, 'utf8'));
const byId = new Map();
for (const row of rows) {
  const acquisition = byId.get(row.opusId);
  if (acquisition) {
    if (acquisition.row.utcMid !== row.utcMid || acquisition.row.instrument !== row.instrument || acquisition.row.observationId !== row.observationId) {
      throw new Error(`inconsistent geometry rows for ${row.opusId}`);
    }
    acquisition.references.add(BODY(row.target));
  } else {
    byId.set(row.opusId, { row, references: new Set([BODY(row.target)]) });
  }
}

// Byte positions from COISS_2004/index/index.lbl (one-based START_BYTE).
const indexAt = process.argv.indexOf('--index');
if (process.argv.length > 2 && (indexAt !== 2 || process.argv.length !== 4)) {
  throw new Error('usage: node scripts/generate-observation-catalog.mjs [--index path/to/index.tab]');
}
if (indexAt !== -1) {
  const records = {};
  for (const row of readFileSync(process.argv[indexAt + 1], 'latin1').split(/\r?\n/)) {
    const id = /([NW]\d{10})/.exec(row.slice(1264, 1282))?.[1];
    const key = id && `co-iss-${id.toLowerCase()}`;
    if (!byId.has(key)) continue;
    if (records[key]) throw new Error(`duplicate image index product ${key}`);
    records[key] = {
      targetName: row.slice(1628, 1652).trim(),
      intendedTarget: row.slice(1550, 1625).trim(),
      start: cosmoTime(row.slice(1503, 1525).trim()),
      end: cosmoTime(row.slice(1526, 1548).trim()),
      mid: cosmoTime(row.slice(699, 721).trim()),
      shutter: row.slice(1427, 1435).trim(),
    };
  }
  if (Object.keys(records).length !== byId.size) throw new Error('image index and geometry fixture do not match');
  const entries = Object.entries(records).map(([id, record]) => `    ${JSON.stringify(id)}: ${JSON.stringify(record)}`);
  writeFileSync(INDEX_FIXTURE, `{\n  "source": ${JSON.stringify(INDEX_SOURCE)},\n  "records": {\n${entries.join(',\n')}\n  }\n}\n`);
}
const { records } = JSON.parse(readFileSync(INDEX_FIXTURE, 'utf8'));
const items = new Map();
for (const [id, { row, references }] of byId) {
  const index = records[id];
  if (!index || !SENSORS[row.instrument]) throw new Error(`missing image index or instrument for ${id}`);
  const intendedBody = BODY(index.intendedTarget);
  const catalogBody = BODY(index.targetName);
  const geometryReferences = [...references].sort();
  const candidates = new Set([
    ...geometryReferences,
    ...[intendedBody, catalogBody].filter(name => KNOWN.has(name)),
  ].filter(name => KNOWN.has(name)));
  const primary = candidates.has(intendedBody) ? intendedBody : candidates.has(catalogBody) ? catalogBody : candidates.values().next().value;
  if (!primary) throw new Error(`no catalog anchor for ${id}`);
  for (const target of candidates) {
    const sensor = SENSORS[row.instrument];
    const campaign = row.observationId;
    const key = JSON.stringify([campaign, sensor, target]);
    if (!items.has(key)) items.set(key, { campaign, sensor, target, groups: [] });
    items.get(key).groups.push({
      startTime: index.start, endTime: index.end, obsRate: 0, recordId: id, exposureTime: index.mid,
      intendedTarget: index.intendedTarget || null, archiveTarget: index.targetName,
      geometryReferences, primary: target === primary, shutterEnabled: index.shutter === 'ENABLED',
    });
  }
}

const sorted = [...items.values()]
  .map((it) => ({ ...it, groups: it.groups.sort((a, b) => a.startTime.localeCompare(b.startTime) || a.recordId.localeCompare(b.recordId)) }))
  .sort((a, b) => a.groups[0].startTime.localeCompare(b.groups[0].startTime) || a.target.localeCompare(b.target));

const catalog = {
  observationArchives: ['opus:cassini-iss'],
  name: 'Cassini ISS Observations (SOI)',
  description:
    `Real Cassini ISS frames of Saturn orbit insertion, 2004 DOY 183-185, as Cosmographia observations. ` +
    `PDS RMS geometry tables and the COISS_2004 image index (TARGET_DESC, TARGET_NAME and shutter times). Generated by scripts/generate-observation-catalog.mjs. PDS data are public domain.`,
  version: '1.0',
  require: ['cassini-soi.json'],
  defaultTime: '2004-07-02T09:45:24.608Z',
  defaultViewpoint: 'Titan south-pole campaign',
  items: [{
    name: 'Titan south-pole campaign',
    type: 'Viewpoint',
    center: 'Titan',
    distance: 7500,
    from: { kind: 'toward', body: 'Cassini' },
    time: '2004-07-02T09:45:24.608Z',
  }, {
    name: 'Iapetus · ISS NAC exposure',
    type: 'Viewpoint',
    center: 'Iapetus',
    distance: 2400,
    from: { kind: 'toward', body: 'Cassini' },
    time: '2004-07-03T11:22:33.392Z',
  }, {
    name: 'Saturn · SOI ring scan',
    type: 'Viewpoint',
    center: 'Saturn',
    distance: 320000,
    latitude: 18,
    longitude: -10,
    time: '2004-07-01T03:11:40.291Z',
  }, ...sorted.map((it) => ({
    class: 'observation',
    name: `${it.campaign} (${it.sensor} → ${it.target})`,
    startTime: it.groups[0].startTime,
    endTime: it.groups.map(g => g.endTime).sort().at(-1),
    center: it.target,
    trajectoryFrame: { type: 'BodyFixed', body: it.target },
    bodyFrame: { type: 'BodyFixed', body: it.target },
    label: { visible: false },
    geometry: {
      type: 'Observations',
      sensor: it.sensor,
      groups: it.groups,
      footprintColor: COLORS[it.sensor],
      footprintOpacity: 0.36,
      showResWithColor: false,
      sideDivisions: 8,
      alongTrackDivisions: 1,
      shadowVolumeScaleFactor: 1.75,
      fillInObservations: false,
      campaign: it.campaign,
    },
  }))],
};

// Keep one record per line even when the metadata includes several references.
const json = JSON.stringify(catalog, null, 2).replace(
  /^( {10})(\{\n {12}"startTime":.*?^ {10}\})/gms,
  (_, indent, group) => indent + JSON.stringify(JSON.parse(group)),
);
writeFileSync(OUT, json + '\n');
const groups = sorted.reduce((n, it) => n + it.groups.length, 0);
console.log(`wrote ${OUT}: ${sorted.length} observation items, ${byId.size} acquisitions, ${groups} candidate components`);
