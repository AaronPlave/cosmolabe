// Reading a NAIF PDS SPICE archive without downloading it: meta-kernel
// inventories, their precedence, and DAF segment descriptors over HTTP Range.
// Shared by the Cassini and LRO full-mission builders (#440, #457).

export async function fetchRetry(url, init = {}, tries = 5) {
  for (let i = 0; ; i++) {
    try {
      const res = await fetch(url, init);
      if (res.ok || res.status === 206) return res;
      if (res.status === 404) throw Object.assign(new Error(`404 ${url}`), { fatal: true });
      throw new Error(`${res.status} ${url}`);
    } catch (err) {
      if (err.fatal || i >= tries - 1) throw err;
      await new Promise((r) => setTimeout(r, 500 * 2 ** i));
    }
  }
}

export async function fetchText(url) {
  return (await fetchRetry(url)).text();
}

export async function fetchRange(url, start, length) {
  const res = await fetchRetry(url, { headers: { Range: `bytes=${start}-${start + length - 1}` } });
  if (res.status !== 206) throw new Error(`no range support for ${url}`);
  const total = Number(res.headers.get('content-range')?.split('/')[1]);
  return { bytes: new Uint8Array(await res.arrayBuffer()), total };
}

/** `$KERNELS/...` paths a meta-kernel's KERNELS_TO_LOAD lists, in order. */
export function metaKernelPaths(text) {
  const body = text.split('\\begindata')[1] ?? '';
  return [...body.matchAll(/'\$KERNELS\/([^']+)'/g)].map((m) => m[1]);
}

/**
 * The ordered union of several meta-kernels (first appearance wins), and each
 * one's own list, keyed by `key` (a year for annual meta-kernels).
 * `metaKernels` is [[key, text], ...] in the order they should be merged.
 */
export function metaKernelUnion(metaKernels) {
  const seen = new Set();
  const order = [];
  const lists = new Map();
  for (const [key, text, name] of metaKernels) {
    const paths = metaKernelPaths(text);
    lists.set(key, paths);
    for (const path of paths) {
      if (seen.has(path)) continue;
      seen.add(path);
      order.push({ path, firstKey: key, metaKernel: name });
    }
  }
  return { order, lists };
}

/** Approximate ET of 1 January of a year: only used to bound overlap tests. */
export const yearEt = (y) => (Date.UTC(y, 0, 1) - Date.UTC(2000, 0, 1, 12)) / 1000 + 64.184;

/**
 * Reorder `entries` (each { name, kind, coverage? }) so every year's
 * meta-kernel precedence holds wherever it can change an answer: for two SPKs
 * (or two CKs) a year lists in some order whose coverage overlaps inside that
 * year, the later-listed one must be furnished later. Everything else keeps
 * its current position (Kahn's algorithm, ties broken by current index).
 * An entry without coverage is treated as covering everything. Throws on
 * contradictory years.
 */
export function precedenceOrder(entries, years) {
  const index = new Map(entries.map((e, i) => [e.name, i]));
  const after = entries.map(() => new Set());
  const indegree = entries.map(() => 0);
  const overlaps = (a, b, lo, hi) =>
    (a.coverage ?? [[-Infinity, Infinity]]).some(([s1, e1]) =>
      (b.coverage ?? [[-Infinity, Infinity]]).some(([s2, e2]) => Math.max(s1, s2, lo) < Math.min(e1, e2, hi)));
  for (const [year, paths] of years) {
    const listed = paths.map((p) => index.get(p.split('/').pop())).filter((i) => i !== undefined);
    const lo = yearEt(year);
    const hi = yearEt(year + 1);
    for (let x = 0; x < listed.length; x++) {
      for (let y = x + 1; y < listed.length; y++) {
        const [a, b] = [entries[listed[x]], entries[listed[y]]];
        if (a.kind !== b.kind || !['SPK', 'CK'].includes(a.kind) || !overlaps(a, b, lo, hi)) continue;
        if (!after[listed[x]].has(listed[y])) {
          after[listed[x]].add(listed[y]);
          indegree[listed[y]]++;
        }
      }
    }
  }
  const out = [];
  const ready = entries.map((_, i) => i).filter((i) => indegree[i] === 0);
  while (ready.length) {
    ready.sort((a, b) => a - b);
    const i = ready.shift();
    out.push(entries[i]);
    for (const j of after[i]) if (--indegree[j] === 0) ready.push(j);
  }
  if (out.length !== entries.length) throw new Error('meta-kernels disagree on precedence: no order satisfies every year');
  return out;
}

/**
 * Segment descriptors of a DAF, read through Range requests. Each summary
 * also carries the byte range of its data words in the file.
 */
export async function dafSummaries(url) {
  const { bytes: fr, total } = await fetchRange(url, 0, 1024);
  const idword = new TextDecoder('latin1').decode(fr.subarray(0, 8)).trim();
  const fmt = new TextDecoder('latin1').decode(fr.subarray(88, 96));
  const little = fmt === 'LTL-IEEE';
  if (!little && fmt !== 'BIG-IEEE') throw new Error(`${url}: unexpected DAF format ${JSON.stringify(fmt)}`);
  const fv = new DataView(fr.buffer, fr.byteOffset);
  const nd = fv.getInt32(8, little);
  const ni = fv.getInt32(12, little);
  let next = fv.getInt32(76, little);
  const ss = nd + Math.ceil(ni / 2);
  const out = [];
  let guard = 0;
  while (next > 0) {
    if (++guard > 100_000) throw new Error(`${url}: summary chain does not end`);
    const { bytes } = await fetchRange(url, (next - 1) * 1024, 1024);
    const v = new DataView(bytes.buffer, bytes.byteOffset);
    next = Math.round(v.getFloat64(0, little));
    const nsum = Math.round(v.getFloat64(16, little));
    for (let i = 0; i < nsum; i++) {
      const base = 24 + i * ss * 8;
      const dc = [];
      for (let d = 0; d < nd; d++) dc.push(v.getFloat64(base + d * 8, little));
      const ic = [];
      for (let k = 0; k < ni; k++) ic.push(v.getInt32(base + nd * 8 + k * 4, little));
      out.push({ dc, ic, byteStart: (ic[ni - 2] - 1) * 8, byteEnd: ic[ni - 1] * 8 });
    }
  }
  return { idword, total, summaries: out, little, nd, ni };
}

export function mergeWindows(windows) {
  const sorted = windows.map((w) => [w[0], w[1]]).sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const w of sorted) {
    const last = out.at(-1);
    if (last && w[0] <= last[1]) last[1] = Math.max(last[1], w[1]);
    else out.push(w);
  }
  return out;
}

export async function pool(items, n, fn, label = '') {
  const results = new Array(items.length);
  let next = 0;
  let done = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
      if (++done % 50 === 0) process.stderr.write(`  ${label}${done}/${items.length}\n`);
    }
  }));
  return results;
}
