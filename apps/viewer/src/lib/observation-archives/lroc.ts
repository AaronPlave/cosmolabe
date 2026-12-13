import { ode, ODE_API, type FetchLike } from '@cosmolabe/interop';
import type { ObservationArchiveProvider } from '../../embed-api';
import type { UniverseRenderer } from '@cosmolabe/three';
import { ARCHIVE_PAGE_SIZE, https, normalizeArchiveRecord } from '../observation-archives';

const angleSlugs = { incidence: 'inangle', emission: 'emangle', phase: 'phangle' } as const;

async function odePhoto(productId: string, size: 'thumbnail' | 'browse', signal: AbortSignal) {
  const url = new URL(ODE_API);
  url.search = new URLSearchParams({
    query: size, target: 'moon', pdsid: productId, ihid: 'LRO', iid: 'LROC', pt: 'CDRNAC4',
  }).toString();
  const response = await fetch(url, { method: 'HEAD', signal });
  if (!response.ok) throw new Error(`Lunar ODE returned HTTP ${response.status}`);
  return response.headers.get('content-type')?.startsWith('image/') ? url.href : undefined;
}

const odeProvider: ObservationArchiveProvider = {
  id: 'ode:lro-lroc-nac', name: 'LRO LROC NAC', archiveName: 'Lunar ODE', targets: ['Moon'],
  defaults: { target: 'Moon' }, supportsRegionBounds: true, supportsContainment: true, illuminationFilters: ['incidence', 'emission', 'phase'],
  photo: { matches: id => /^nac\.m\d+[lr]c$/i.test(id), resolve: odePhoto },
  async search(q, signal) {
    const params: Record<string, string> = { target: 'moon', ihid: 'LRO', iid: 'LROC', pt: 'CDRNAC4', results: 'opmf', order: 'oba' };
    if (q.region) Object.assign(params, { loc: q.spatialMatch === 'inside' ? 'o' : 'f',
      westernlon: String(q.region.west), easternlon: String(q.region.east), minlat: String(q.region.south), maxlat: String(q.region.north) });
    if (q.start) params.minobtime = q.start;
    if (q.end) params.maxobtime = q.end;
    if (q.product) params.pdsid = q.product;
    for (const field of Object.keys(angleSlugs) as (keyof typeof angleSlugs)[]) {
      const angle = q.illumination?.[field];
      if (angle?.min !== undefined) params['min' + angleSlugs[field]] = String(angle.min);
      if (angle?.max !== undefined) params['max' + angleSlugs[field]] = String(angle.max);
    }
    const fetchWithSignal: FetchLike = url => fetch(url, { signal });
    const records = await ode.search({ params, limit: ARCHIVE_PAGE_SIZE, offset: q.offset + 1 }, fetchWithSignal);
    return { records, total: null, more: records.length === ARCHIVE_PAGE_SIZE };
  },
  async inspect(record, signal) {
    return {
      sourceUrl: https(record.sourceUrl),
      previewUrl: https(record.browseUrl) ?? await odePhoto(record.id, 'browse', signal),
    };
  },
};

export function lrocProvider(renderer: UniverseRenderer): ObservationArchiveProvider | undefined {
  if (!renderer.getBodyMesh('Moon')) return;
  const normalize = (record: Parameters<NonNullable<ObservationArchiveProvider['load']>>[0],
    details: Parameters<NonNullable<ObservationArchiveProvider['load']>>[1]) => {
    const observation = normalizeArchiveRecord(renderer, record, details);
    const coverage = observation.coverage;
    return { ...observation, coverage: coverage.kind === 'footprint'
      ? { ...coverage, frame: 'MOON_ME_DE421' } : coverage };
  };
  const frameMatches = renderer.getBodyMesh('Moon')?.bodyFixedFrame === 'MOON_ME_DE421';
  const availability: NonNullable<ObservationArchiveProvider['availability']> = record => ({
    surface: frameMatches && record.footprint?.length ? 'footprint' : 'none', replay: 'none',
    projectionReason: 'NAC strip projection is not implemented.',
    replayReason: 'This archive integration has no live LRO spacecraft and instrument replay.',
    ...(!frameMatches ? { message: 'LROC footprints require the Moon mean-Earth frame.' } : {}),
  });
  return {
    ...odeProvider, availability,
    async inspect(record, signal) {
      const details = await odeProvider.inspect(record, signal);
      return { ...details, availability: availability(record) };
    },
    previewFootprint: (record, details) => frameMatches && record.footprint?.length ? normalize(record, details ?? {}) : null,
    async load(record, details) { return { observation: normalize(record, details) }; },
  };
}
