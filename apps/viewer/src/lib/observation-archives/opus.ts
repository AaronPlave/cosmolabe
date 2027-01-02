import { opus, OPUS_API } from '@cosmolabe/interop';
import type { ObservationArchiveProvider, ObservationArchiveQuery } from '../../embed-api';
import { ARCHIVE_PAGE_SIZE, https, json } from '../observation-archives';

interface OpusInstrument {
  instrument: string;
  campaignColumn?: string;
  detectorColumn?: string;
  calibratedProductType?: string;
  calibratedFile?: RegExp;
  surfaceColumns?: boolean;
  productId: RegExp;
}

export function opusArchive(config: OpusInstrument): Pick<ObservationArchiveProvider, 'inspect' | 'photo'> & {
  search(q: ObservationArchiveQuery, signal: AbortSignal, surfaceTarget?: boolean): ReturnType<ObservationArchiveProvider['search']>;
} {
  async function preview(productId: string, size: 'thumbnail' | 'browse', signal: AbortSignal) {
    const kind = size === 'thumbnail' ? 'thumb' : 'med';
    const response = await fetch(`${OPUS_API}/image/${kind}/${encodeURIComponent(productId)}.json`, { signal });
    if (response.status === 404) return;
    if (!response.ok) throw new Error(`OPUS returned HTTP ${response.status}`);
    const result: { data?: { opus_id: string; url?: string }[] } = await response.json();
    return https(result.data?.find(image => image.opus_id === productId)?.url);
  }

  return {
    photo: { matches: id => config.productId.test(id), resolve: preview },
    async search(q, signal, surfaceTarget = false) {
      const params: Record<string, string> = {
        instrument: config.instrument, observationtype: 'Image',
        ...(q.allTargets ? {} : { target: q.target }), 'qtype-time': 'any', 'unit-time': 'ymdhms',
        order: 'time1,opusid',
      };
      if (q.product) params.opusid = q.product;
      if (q.detector && config.detectorColumn) params[config.detectorColumn] = q.detector;
      if (q.start) params.time1 = q.start;
      if (q.end) params.time2 = q.end;
      if (q.region && config.surfaceColumns && !q.allTargets) {
        const prefix = `SURFACEGEO${q.target.toLowerCase()}`;
        const lat = `${prefix}_planetocentriclatitude`, lon = `${prefix}_IAUeastlongitude`;
        params.surfacegeometrytargetname = q.target;
        params[`${lat}1`] = String(q.region.south);
        params[`${lat}2`] = String(q.region.north);
        params[`qtype-${lat}`] = 'any';
        params[`${lon}1`] = String(q.region.west);
        params[`${lon}2`] = String(q.region.east);
        params[`qtype-${lon}`] = 'any';
      }
      const resolutionColumn = config.surfaceColumns && !q.allTargets ? `SURFACEGEO${q.target.toLowerCase()}_centerresolution1` : undefined;
      if (surfaceTarget && resolutionColumn && !q.allTargets) {
        delete params.target;
        params.surfacegeometrytargetname = q.target;
        params[resolutionColumn] = '0';
      }
      if (resolutionColumn && q.maxResolutionM !== undefined) params[resolutionColumn.replace(/1$/, '2')] = String(q.maxResolutionM / 1000);
      if (resolutionColumn && q.sort === 'resolution') params.order = resolutionColumn + ',opusid';
      let total: number | null = null;
      const query = {
        params, limit: ARCHIVE_PAGE_SIZE, startObs: q.offset + 1,
        campaignColumn: config.campaignColumn, detectorColumn: config.detectorColumn, resolutionColumn,
        // Aimed at Sky, a ring or another body, an exposure can still hold a moon. One request says which.
        surfaceTargetsColumn: q.allTargets && config.surfaceColumns ? 'surfacegeometrytargetlist' : undefined,
      };
      const rows = await opus.search(query, async url => {
        const res = await fetch(url, { signal });
        return {
          ok: res.ok, status: res.status,
          async json() {
            const body = await res.json();
            if (Number.isSafeInteger(body.available) && body.available >= 0) total = body.available;
            return body;
          },
        };
      });
      const records = surfaceTarget ? rows.map(record => record.target && record.target.toLowerCase() !== q.target.toLowerCase()
        ? { ...record, target: q.target, archiveTarget: record.target } : record) : rows;
      const thumbnails = new Map<string, string>();
      if (records.length) {
        const url = opus.url(query).replace('/data.json?', '/images/thumb.json?');
        try {
          const preview = await json<{ data?: { opus_id: string; url?: string }[] }>(url, signal);
          for (const item of preview.data ?? []) {
            const link = https(item.url);
            if (link) thumbnails.set(item.opus_id, link);
          }
        } catch { signal.throwIfAborted(); }
      }
      return { records, thumbnails, total, more: total === null ? records.length === ARCHIVE_PAGE_SIZE : q.offset + records.length < total };
    },
    async inspect(record, signal) {
      const id = encodeURIComponent(record.id);
      const type = config.calibratedProductType;
      const [photo, files] = await Promise.allSettled([
        preview(record.id, 'browse', signal),
        type ? json<{ data?: Record<string, Record<string, string[]>> }>(
          `${OPUS_API}/files/${id}.json?types=${encodeURIComponent(type)}`, signal) : undefined,
      ]);
      signal.throwIfAborted();
      return {
        previewUrl: photo.status === 'fulfilled' ? photo.value : undefined,
        sourceUrl: `https://opus.pds-rings.seti.org/opus/#/view=detail&detail=${id}`,
        ...(files.status === 'rejected' ? { calibratedLookupFailed: true } : {}),
        calibratedUrl: type && files.status === 'fulfilled' ? https(files.value?.data?.[record.id]?.[type]?.find(url => config.calibratedFile?.test(url) ?? true)) : undefined,
      };
    },
  };
}
