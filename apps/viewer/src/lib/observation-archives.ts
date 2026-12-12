import { archiveToObservation, catalogTimeParser, type LonLat, type Observation } from '@cosmolabe/core';
import type { ArchiveObservation } from '@cosmolabe/interop';
import type { ObservationArchiveDetails, ObservationArchiveProvider, ObservationArchiveQuery } from '../embed-api';
import type { UniverseRenderer } from '@cosmolabe/three';

export const ARCHIVE_PAGE_SIZE = 24;
export type ArchiveDetails = ObservationArchiveDetails;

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

export function normalizeArchiveRecord(renderer: UniverseRenderer, record: ArchiveObservation, details: ArchiveDetails, sensor?: string): Observation {
  const target = renderer.getBodyMesh(record.target ?? '')?.body.name ?? renderer.getContext().universe.getAllBodies()
    .find(body => body.name.toUpperCase() === record.target?.toUpperCase())?.name;
  if (!target) throw new Error('This product targets a body outside the scene.');
  let input = archiveToObservation({ ...record, target }, s => archiveEpoch(renderer, s, record.timeSystem), {
    sensor, allowUnavailableCoverage: true,
  });
  if (input.coverage.kind === 'footprint') {
    const points = input.coverage.polygonLonLat.flatMap(ring => {
      const first = ring[0], last = ring.at(-1);
      return first && last && first[0] === last[0] && first[1] === last[1] ? ring.slice(0, -1) : ring;
    });
    const unit = points.map(([lon, lat]) => {
      const rad = Math.PI / 180;
      return [Math.cos(lon * rad) * Math.cos(lat * rad), Math.sin(lon * rad) * Math.cos(lat * rad), Math.sin(lat * rad)] as const;
    });
    const centroid = unit.reduce((sum, p) => [sum[0] + p[0], sum[1] + p[1], sum[2] + p[2]], [0, 0, 0] as [number, number, number]);
    const norm = Math.hypot(...centroid);
    const radius = renderer.getBodyMesh(target)?.body.radii?.[0];
    if (norm > 1e-6 && radius) {
      const [x, y, z] = centroid;
      const lonLat: LonLat = [Math.atan2(y, x) * 180 / Math.PI, Math.asin(z / norm) * 180 / Math.PI];
      const span = unit.reduce((span, p) => {
        const dot = (x * p[0] + y * p[1] + z * p[2]) / norm;
        return Math.max(span, Math.acos(Math.min(1, Math.max(-1, dot))));
      }, 0);
      input = { ...input, coverage: { ...input.coverage, focus: { lonLat, rangeKm: Math.max(1, 4 * radius * span) } } };
    }
  }
  return {
    ...input, sourceUrl: https(details.sourceUrl),
    groups: [{ ...input.groups[0]!, recordId: record.id, intendedTarget: target,
      previewImage: https(details.previewUrl), provenance: 'observed' }],
  };
}

export function validateArchiveQuery(provider: ObservationArchiveProvider, q: ObservationArchiveQuery) {
  if (!provider.targets.includes(q.target)) throw new Error('Select an archive target.');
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
