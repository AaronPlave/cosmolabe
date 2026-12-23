/**
 * The parts of NAIF's DAF container the Europa Clipper builds need (#410): which
 * segments a kernel holds, read from its summary records alone, and a CK writer.
 * Formats: DAF, SPK and CK Required Reading,
 * https://naif.jpl.nasa.gov/pub/naif/toolkit_docs/C/req/daf.html
 *
 * A remote kernel can be measured with a few small range requests. The writer
 * puts many segments in one file, which the `writeCk03` binding cannot; callers
 * check its output by reading it back with CSPICE.
 */
const RECORD = 1024;
const SUMMARY = 40;
const PER_RECORD = 25;

/** Segment descriptors of an SPK or CK: two doubles and six integers. */
export async function dafSummaries(read, kind) {
  const file = await read(0, RECORD);
  if (file.toString('latin1', 0, 8).trim() !== `DAF/${kind}`) throw new Error(`not a ${kind} file`);
  const format = file.toString('latin1', 88, 96);
  const little = format === 'LTL-IEEE';
  if (!little && format !== 'BIG-IEEE') throw new Error(`unsupported binary format "${format}"`);
  const int = (b, at) => little ? b.readInt32LE(at) : b.readInt32BE(at);
  const dbl = (b, at) => little ? b.readDoubleLE(at) : b.readDoubleBE(at);
  if (int(file, 8) !== 2 || int(file, 12) !== 6) throw new Error(`unexpected ${kind} summary format`);
  const segments = [];
  const seen = new Set();
  for (let record = int(file, 76); record > 0;) {
    if (seen.has(record)) throw new Error('summary records form a loop');
    seen.add(record);
    const b = await read((record - 1) * RECORD, RECORD);
    for (let i = 0, n = dbl(b, 16); i < n; i++) {
      const at = 24 + i * SUMMARY;
      segments.push({ start: dbl(b, at), end: dbl(b, at + 8), ints: [0, 1, 2, 3, 4, 5].map(k => int(b, at + 16 + 4 * k)) });
    }
    record = dbl(b, 0);
  }
  return { segments, little, firstSummary: int(file, 76) };
}

function merged(windows) {
  const out = [];
  for (const [a, b] of windows.sort((x, y) => x[0] - y[0])) {
    const last = out.at(-1);
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** Windows of `body` in an SPK, in ET. */
export async function spkCoverage(read, body) {
  const { segments } = await dafSummaries(read, 'SPK');
  return merged(segments.filter(s => s.ints[0] === body).map(s => [s.start, s.end]));
}

/**
 * Windows of structure `inst` in a CK, in encoded clock ticks. These are segment
 * bounds: a segment can still hold gaps between its interpolation intervals, which
 * `ckIntervals` finds.
 */
export async function ckCoverage(read, inst) {
  const { segments } = await dafSummaries(read, 'CK');
  return merged(segments.filter(s => s.ints[0] === inst).map(s => [s.start, s.end]));
}

/**
 * Windows in which a type 3 CK has pointing for `inst`, in encoded clock ticks:
 * its interpolation intervals, cut to the segment bounds. Reads the interval
 * list, and the record times only where a segment has more than one interval.
 */
export async function ckIntervals(read, inst) {
  const { segments, little } = await dafSummaries(read, 'CK');
  const windows = [];
  for (const { start, end, ints: [id, , type, av, first, last] } of segments) {
    if (id !== inst) continue;
    if (type !== 3) throw new Error(`structure ${inst} uses CK type ${type}; only type 3 is supported`);
    const words = async (address, count) => {
      const bytes = Buffer.from(await read((address - 1) * 8, count * 8));
      if (!little) bytes.swap64();
      return new Float64Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
    };
    const [count, n] = await words(last - 1, 2);
    const times = first + n * (av ? 7 : 4), list = times + n + Math.floor((n - 1) / 100);
    if (!(n >= 1 && count >= 1) || list + count + Math.floor((count - 1) / 100) + 1 !== last) throw new Error(`malformed type 3 segment for ${inst}`);
    const starts = await words(list, count);
    const ticks = count > 1 ? await words(times, n) : await words(times + n - 1, 1);
    for (let k = 0, i = 0; k < count; k++) {
      if (k + 1 < count) while (ticks[i] < starts[k + 1]) i++;
      const a = Math.max(start, starts[k]), b = Math.min(end, k + 1 < count ? ticks[i - 1] : ticks.at(-1));
      if (b > a) windows.push([a, b]);
    }
  }
  return merged(windows);
}

/** The comment area, where NAIF states what a binary kernel is and how it was made. */
export async function dafComments(read, kind) {
  const { firstSummary } = await dafSummaries(read, kind);
  const lines = [];
  for (let record = 2; record < firstSummary; record++) lines.push((await read((record - 1) * RECORD, RECORD)).toString('latin1', 0, 1000));
  return lines.join('').split('\x04')[0].replace(/\0/g, '\n').trimEnd();
}

/**
 * A reader over HTTP range requests, for a server that honors them. A dropped
 * connection is tried again: a selection takes hundreds of requests, and NAIF
 * closes some of them. A wrong status or length is an answer, and fails at once.
 */
export function rangeReader(url, { attempts = 5, delayMs = 500 } = {}) {
  const request = async (offset, length) => {
    const res = await fetch(url, { headers: { Range: `bytes=${offset}-${offset + length - 1}` } });
    if (res.status !== 206) {
      await res.body?.cancel();
      return { problem: `HTTP ${res.status} for a range request` };
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    return bytes.length === length ? { bytes } : { problem: `${bytes.length} of ${length} bytes for a range request` };
  };
  return async (offset, length) => {
    for (let attempt = 1; ; attempt++) {
      let answer;
      try {
        answer = await request(offset, length);
      } catch (error) {
        if (attempt >= attempts) throw new Error(`${url}: no answer in ${attempts} attempts`, { cause: error });
        await new Promise(done => setTimeout(done, delayMs * 2 ** (attempt - 1)));
        continue;
      }
      if (answer.problem) throw new Error(`${url}: ${answer.problem}`);
      return answer.bytes;
    }
  };
}

export const bufferReader = buffer => async (offset, length) => buffer.subarray(offset, offset + length);

/** The numbers of a CK type 3 segment, in the order the format stores them. */
function type3Data({ ticks, quats, avs, starts }) {
  const n = ticks.length, width = avs ? 7 : 4;
  const directory = list => Array.from({ length: Math.floor((list.length - 1) / 100) }, (_, i) => list[100 * i + 99]);
  const out = new Float64Array(n * width + n + Math.floor((n - 1) / 100) + starts.length + Math.floor((starts.length - 1) / 100) + 2);
  let at = 0;
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < 4; k++) out[at++] = quats[4 * i + k];
    if (avs) for (let k = 0; k < 3; k++) out[at++] = avs[3 * i + k];
  }
  for (const list of [ticks, directory(ticks), starts, directory(starts), [starts.length, n]]) { out.set(list, at); at += list.length; }
  return out;
}

/**
 * A little-endian CK of type 3 segments: `{ inst, ref, id, ticks, quats, avs, starts }`,
 * `ref` being the numeric frame ID. `template` is any CK CSPICE wrote on this
 * platform; its file record supplies the identification and transfer-check strings.
 */
export function writeCk(template, segments, name) {
  const summaries = Math.ceil(segments.length / PER_RECORD);
  const data = segments.map(type3Data);
  const firstWord = (1 + 2 * summaries) * 128 + 1;
  const words = data.reduce((sum, d) => sum + d.length, 0);
  const out = Buffer.alloc((1 + 2 * summaries + Math.ceil(words / 128)) * RECORD);
  template.copy(out, 0, 0, RECORD);
  if (out.toString('latin1', 88, 96) !== 'LTL-IEEE') throw new Error('the CK template is not little-endian');
  out.write(name.slice(0, 60).padEnd(60), 16, 'latin1');
  out.writeInt32LE(2, 76);
  out.writeInt32LE(2 * summaries, 80);
  out.writeInt32LE(firstWord + words, 84);
  let address = firstWord;
  segments.forEach((s, i) => {
    const page = Math.floor(i / PER_RECORD), slot = i % PER_RECORD;
    const record = (1 + 2 * page) * RECORD, names = record + RECORD;
    if (!slot) {
      out.fill(' ', names, names + RECORD, 'latin1');
      out.writeDoubleLE(page + 1 < summaries ? 2 * page + 4 : 0, record);
      out.writeDoubleLE(page ? 2 * page : 0, record + 8);
      out.writeDoubleLE(Math.min(PER_RECORD, segments.length - i), record + 16);
    }
    const at = record + 24 + slot * SUMMARY, d = data[i];
    out.writeDoubleLE(s.ticks[0], at);
    out.writeDoubleLE(s.ticks.at(-1), at + 8);
    [s.inst, s.ref, 3, s.avs ? 1 : 0, address, address + d.length - 1].forEach((v, k) => out.writeInt32LE(v, at + 16 + 4 * k));
    out.write(s.id.slice(0, 40), names + slot * 40, 'latin1');
    Buffer.from(d.buffer, d.byteOffset, d.byteLength).copy(out, (address - 1) * 8);
    address += d.length;
  });
  return out;
}
