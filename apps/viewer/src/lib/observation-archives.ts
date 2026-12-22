import { archiveToObservation, catalogTimeParser, type LonLat, type Observation } from '@cosmolabe/core';
import type { ArchiveObservation } from '@cosmolabe/interop';
import type { ObservationArchiveDetails, ObservationArchiveProvider, ObservationArchiveQuery } from '../embed-api';
import type { UniverseRenderer } from '@cosmolabe/three';
import { acquisitionGeometry } from './observation-geometry';

export const ARCHIVE_PAGE_SIZE = 24;
export type ArchiveDetails = ObservationArchiveDetails;

export const archiveObservationSource = (provider: ObservationArchiveProvider, record: ArchiveObservation) =>
  `archive:${JSON.stringify(record.archiveTarget ? [provider.id, record.id, record.target] : [provider.id, record.id])}`;

/** The source of a record that automatic discovery placed: transient, and never one the user added. */
export const automaticObservationSource = (provider: ObservationArchiveProvider, record: ArchiveObservation) =>
  `auto-${archiveObservationSource(provider, record)}`;
export const isAutomaticSource = (source: string | null | undefined) => !!source?.startsWith('auto-archive:');

/** The record on the body its geometry was verified against, with the archive's own target kept beside it. */
export function surfaceRecord(record: ArchiveObservation, { surfaceTarget }: ArchiveDetails): ArchiveObservation {
  return !surfaceTarget || surfaceTarget.toUpperCase() === record.target?.toUpperCase() ? record
    : { ...record, target: surfaceTarget, archiveTarget: record.archiveTarget ?? record.target };
}

/**
 * The scene's row for an archive record. The same product can have been added from a search that
 * named its surface body and from one that did not.
 */
export function archiveSceneRow<T extends { target: string }>(rows: ReadonlyMap<string | null, T>, provider: ObservationArchiveProvider,
  record: ArchiveObservation): T | undefined {
  const exact = rows.get(archiveObservationSource(provider, record));
  if (exact) return exact;
  if (record.archiveTarget) {
    const row = rows.get(archiveObservationSource(provider, { ...record, archiveTarget: undefined }));
    return row?.target.toUpperCase() === record.target?.toUpperCase() ? row : undefined;
  }
  for (const target of record.surfaceTargets ?? []) {
    const row = rows.get(archiveObservationSource(provider, { ...record, target, archiveTarget: record.target ?? 'Unknown' }));
    if (row) return row;
  }
}

interface ArchiveReplay {
  resident?: () => boolean;
  prepare?: (signal: AbortSignal) => Promise<void>;
  unavailable?: string;
}

export const archiveReplay = new WeakMap<Observation, ArchiveReplay>();
const geometryRevisions = new WeakMap<Observation, string>();

/** Retain richer products when reinspection temporarily loses access to a file or geometry. */
export async function materializeArchiveObservation(renderer: UniverseRenderer, provider: ObservationArchiveProvider,
  record: ArchiveObservation, details: ArchiveDetails, signal: AbortSignal, existingName?: string,
  source = archiveObservationSource(provider, record)): Promise<string> {
  const currentRevision = acquisitionGeometry(renderer)?.sourceRevision;
  if (details.geometrySourceRevision !== undefined && details.geometrySourceRevision !== currentRevision) {
    details = await provider.inspect(record, signal);
  }
  const loaded = provider.load ? await provider.load(record, details, signal) : {
    observation: normalizeArchiveRecord(renderer, record, details),
  };
  signal.throwIfAborted();
  if (existingName && renderer.runtimeObservationSource(existingName) !== source) {
    throw new Error('The observation was removed while its archive products were loading.');
  }
  let { observation, image } = loaded;
  const previous = existingName ? renderer.getObservation(existingName) : null;
  const existing = previous && geometryRevisions.get(previous) === details.geometrySourceRevision ? previous : null;
  const oldGroup = existing?.groups[0];
  const nextGroup = observation.groups[0];
  if (existing) {
    observation = { ...existing, ...observation, name: existing.name,
      sensor: observation.sensor ?? existing.sensor,
      projectionNote: oldGroup?.image ? existing.projectionNote : observation.projectionNote,
      coverage: observation.coverage.kind === 'unavailable' ? existing.coverage : observation.coverage,
      groups: observation.groups.map((group, i) => {
        const old = existing.groups[i];
        return { ...group, image: old?.image ?? group.image, previewImage: group.previewImage ?? old?.previewImage,
          exposureEt: old?.image ? old.exposureEt : group.exposureEt ?? old?.exposureEt };
      }),
    };
    if (oldGroup?.image) image = undefined;
  }
  const canReplay = details.availability?.replay === 'resident' || details.availability?.replay === 'on-demand';
  const oldReplay = existing && archiveReplay.get(existing);
  const replay = canReplay || (!oldReplay?.prepare && !oldReplay?.resident) ? {
    resident: provider.replayResident ? () => provider.replayResident!(record, details) : undefined,
    prepare: provider.replay && canReplay ? (signal: AbortSignal) => provider.replay!(record, details, signal) : undefined,
    unavailable: canReplay ? undefined : details.availability?.message ?? 'Live replay has not been verified for this product.',
  } : oldReplay;
  const id = nextGroup?.recordId;
  const loaders = image && id ? new Map([[observation.name, new Map([[id, image]])]]) : undefined;
  const name = existing && !loaders && JSON.stringify(observation) === JSON.stringify(existing) ? existing.name
    : renderer.replaceObservationSource(source, [observation], loaders, existingName)[0]!;
  // Reinspection without the calibrated label can use a different, approximate epoch.
  // Keep the replay request that matches the epoch of the retained calibrated image.
  const retainedEpoch = oldGroup?.image && oldGroup.exposureEt !== nextGroup?.exposureEt;
  const materialized = renderer.getObservation(name)!;
  archiveReplay.set(materialized, retainedEpoch && oldReplay ? oldReplay : replay);
  if (details.geometrySourceRevision) geometryRevisions.set(materialized, details.geometrySourceRevision);
  return name;
}

export function https(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  try { const url = new URL(value); if (url.protocol === 'https:') return url.href; } catch { /* no valid link */ }
}

export async function json<T>(url: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`Archive returned HTTP ${response.status}`);
  return response.json() as Promise<T>;
}

export function archiveEpoch(renderer: UniverseRenderer, s: string, timeSystem = 'UTC'): number {
  const spice = renderer.getContext().universe.spiceInstance;
  if (spice) return spice.str2et(s);
  if (timeSystem.toUpperCase() !== 'UTC') throw new Error('SPICE is required for this archive time system.');
  return catalogTimeParser()(s.trim().replace(/ UTC$/, '').replace(' ', 'T'));
}

export function normalizeArchiveRecord(renderer: UniverseRenderer, listed: ArchiveObservation, details: ArchiveDetails, sensor?: string): Observation {
  const record = surfaceRecord(listed, details);
  const target = renderer.getBodyMesh(record.target ?? '')?.body.name ?? renderer.getContext().universe.getAllBodies()
    .find(body => body.name.toUpperCase() === record.target?.toUpperCase())?.name;
  if (!target) throw new Error('This product targets a body outside the scene.');
  const input = archiveToObservation({ ...record, target }, s => archiveEpoch(renderer, s, record.timeSystem), {
    sensor, allowUnavailableCoverage: true,
  });
  const radius = renderer.getBodyMesh(target)?.body.radii?.[0];
  const focus = input.coverage.kind === 'footprint' && radius
    ? footprintFocus(input.coverage.polygonLonLat, radius) : undefined;
  return {
    ...input, sourceUrl: https(details.sourceUrl), projectionNote: details.availability?.projectionReason,
    coverage: focus && input.coverage.kind === 'footprint' ? { ...input.coverage, focus } : input.coverage,
    groups: [{ ...input.groups[0]!, recordId: record.id, intendedTarget: record.archiveTarget ?? target,
      ...(record.archiveTarget ? { archiveTarget: record.archiveTarget } : {}),
      previewImage: https(details.previewUrl), provenance: 'observed' }],
  };
}

/** Frame the outer rings in body-fixed directions, including across the longitude seam. */
export function footprintFocus(rings: readonly (readonly LonLat[])[], radiusKm: number) {
  const points = rings.flatMap(ring => {
    const first = ring[0], last = ring.at(-1);
    return first && last && first[0] === last[0] && first[1] === last[1] ? ring.slice(0, -1) : ring;
  });
  const rad = Math.PI / 180;
  const unit = points.map(([lon, lat]) =>
    [Math.cos(lon * rad) * Math.cos(lat * rad), Math.sin(lon * rad) * Math.cos(lat * rad), Math.sin(lat * rad)] as const);
  const [x, y, z] = unit.reduce((sum, p) => [sum[0] + p[0], sum[1] + p[1], sum[2] + p[2]], [0, 0, 0] as [number, number, number]);
  const norm = Math.hypot(x, y, z);
  if (norm <= 1e-6) return;
  const lonLat: LonLat = [Math.atan2(y, x) / rad, Math.asin(z / norm) / rad];
  const span = unit.reduce((maxSpan, p) => {
    const dot = (x * p[0] + y * p[1] + z * p[2]) / norm;
    return Math.max(maxSpan, Math.acos(Math.min(1, Math.max(-1, dot))));
  }, 0);
  return { lonLat, rangeKm: Math.max(1, 4 * radiusKm * span) };
}

export function validateArchiveQuery(provider: ObservationArchiveProvider, q: ObservationArchiveQuery) {
  if (q.allTargets) {
    if (!provider.supportsAllTargets) throw new Error(`${provider.name} searches one target at a time. Select a target.`);
    if (!q.product && !(q.start && q.end)) throw new Error('Searching all targets needs a UTC range or a product ID.');
    if (q.region || q.maxResolutionM !== undefined || q.sort === 'resolution') {
      throw new Error('Region and resolution filters need a single target.');
    }
  } else if (!provider.targets.includes(q.target)) throw new Error('Select an archive target.');
  if (q.start && q.end && q.start >= q.end) throw new Error('End UTC must be later than start UTC.');
  if (q.maxResolutionM !== undefined && (!Number.isFinite(q.maxResolutionM) || q.maxResolutionM <= 0)) {
    throw new Error('Maximum metres per pixel must be positive.');
  }
  for (const range of Object.values(q.illumination ?? {})) {
    const { min = 0, max = 180 } = range;
    if (!Number.isFinite(min) || !Number.isFinite(max) || min < 0 || max > 180 || max < min) {
      throw new Error('Enter an ascending angle range from 0° to 180°.');
    }
  }
  if (provider.needsRegion && !q.region) throw new Error('This archive requires a search region.');
  const r = q.region;
  if (r && (![r.west, r.east, r.south, r.north].every(Number.isFinite) ||
      r.west < 0 || r.west > 360 || r.east < 0 || r.east > 360 || r.west === r.east ||
      r.south < -90 || r.north > 90 || r.south >= r.north)) {
    throw new Error('Enter valid longitude and latitude bounds.');
  }
}
