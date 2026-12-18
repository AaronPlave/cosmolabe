// A small Well-Known Text reader for archive footprints. ODE sometimes
// includes polygons alongside zero-area components in a geometry collection.
// Preserve its polygons and rings in the original east-positive lon/lat.

/** A `[longitude, latitude]` pair in degrees, in the order WKT writes them. */
export type LonLat = readonly [number, number];

/** One polygon: its exterior ring first, then any holes. Rings are closed as
 *  written (WKT repeats the first vertex last). */
export type WktPolygon = readonly (readonly LonLat[])[];

export class WktError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WktError';
  }
}

/**
 * Extract polygons from WKT polygon, multipolygon or geometry collection.
 * A polygon returns one element, and EMPTY returns none.
 */
export function parseWktPolygons(text: string): WktPolygon[] {
  return parseGeometry(text.trim(), 0);
}

function parseGeometry(src: string, level: number): WktPolygon[] {
  if (level > 8) throw new WktError('WKT: geometry collection is too deeply nested');
  const collection = /^GEOMETRYCOLLECTION\s*(?:(?:ZM|Z|M)\s*)?/i.exec(src);
  if (collection) {
    const content = src.slice(collection[0].length).trim();
    if (/^EMPTY$/i.test(content)) return [];
    if (!content.startsWith('(') || !content.endsWith(')')) throw new WktError('WKT: invalid geometry collection');
    const polygons: WktPolygon[] = [];
    let start = 1;
    let depth = 0;
    for (let i = 1; i < content.length; i++) {
      const char = content[i];
      if (char === ',' && depth === 0 || i === content.length - 1 && depth === 0) {
        const member = content.slice(start, i).trim();
        if (!/^(?:MULTI)?(?:POINT|LINESTRING)\b/i.test(member)) polygons.push(...parseGeometry(member, level + 1));
        start = i + 1;
      } else if (char === '(') depth++;
      else if (char === ')') depth--;
      if (depth < 0) throw new WktError('WKT: invalid geometry collection member');
    }
    if (depth !== 0 || start !== content.length) throw new WktError('WKT: unclosed geometry collection');
    return polygons;
  }
  const head = /^(MULTIPOLYGON|POLYGON)\s*(?:(ZM|Z|M)\s*)?/i.exec(src);
  if (!head) {
    throw new WktError(`WKT: expected POLYGON or MULTIPOLYGON at offset 0, got ${JSON.stringify(src.slice(0, 24))}`);
  }
  const kind = head[1]!.toUpperCase();
  let pos = head[0].length;
  if (/^EMPTY\s*$/i.test(src.slice(pos))) return [];

  const fail = (what: string): never => {
    throw new WktError(`WKT: expected ${what} at offset ${pos}, got ${JSON.stringify(src.slice(pos, pos + 16))}`);
  };
  const skipWs = () => {
    while (pos < src.length && /\s/.test(src[pos]!)) pos++;
  };
  const expect = (ch: string) => {
    skipWs();
    if (src[pos] !== ch) fail(`'${ch}'`);
    pos++;
  };
  /** True (and consumed) if the next non-space character is a comma. */
  const comma = () => {
    skipWs();
    if (src[pos] === ',') {
      pos++;
      return true;
    }
    return false;
  };
  const number = (): number => {
    skipWs();
    const m = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/.exec(src.slice(pos));
    if (!m) fail('a number');
    pos += m![0].length;
    return Number(m![0]);
  };
  const ring = (): LonLat[] => {
    expect('(');
    const pts: LonLat[] = [];
    do {
      const lon = number();
      const lat = number();
      // A Z or M ordinate, if the geometry declared one: read and dropped.
      skipWs();
      if (/[-+.\d]/.test(src[pos] ?? '')) number();
      pts.push([lon, lat]);
    } while (comma());
    expect(')');
    if (pts.length < 4) {
      throw new WktError(`WKT: ring ending at offset ${pos} has ${pts.length} vertices; a closed ring needs at least 4`);
    }
    return pts;
  };
  const polygon = (): WktPolygon => {
    expect('(');
    const rings: LonLat[][] = [];
    do rings.push(ring());
    while (comma());
    expect(')');
    return rings;
  };

  const out: WktPolygon[] = [];
  if (kind === 'POLYGON') {
    out.push(polygon());
  } else {
    expect('(');
    do out.push(polygon());
    while (comma());
    expect(')');
  }
  skipWs();
  if (pos !== src.length) fail('end of input');
  return out;
}
