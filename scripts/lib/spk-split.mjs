/**
 * Cut an SPK into smaller SPKs by time with CSPICE's own `spksub_c`, so a viewer
 * can hold only the part around its clock (#410). `spksub_c` copies the records
 * that a time range needs, whatever the segment type: nothing is refitted, and a
 * state read from a piece is the state read from the whole. The caller checks
 * that against the source; see build-europa-clipper-streaming.mjs.
 *
 * Every segment keeps its body, center, frame, name and place in the order.
 */
import CSpice from '../../packages/cspice-wasm/wasm/cspice.mjs';

const DAY = 86_400;

/** An SPK opened for cutting. Call `close` when done. */
export async function openSpk(bytes) {
  const mod = await CSpice();
  const text = s => { const n = mod.lengthBytesUTF8(s) + 1, p = mod._malloc(n); mod.stringToUTF8(s, p, n); return p; };
  const run = (name, ...args) => {
    mod[`_${name}`](...args);
    if (!mod._failed_c()) return;
    const long = text('LONG'), message = mod._malloc(1841);
    mod._getmsg_c(long, 1841, message);
    throw new Error(`${name}: ${mod.UTF8ToString(message)}`);
  };
  run('erract_c', text('SET'), 0, text('RETURN'));
  run('errprt_c', text('SET'), 0, text('NONE'));
  const [ints, doubles, summary, id, found, handle] = [24, 16, 40, 41, 4, 4].map(n => mod._malloc(n));
  const int = p => mod.getValue(p, 'i32'), double = p => mod.getValue(p, 'double');

  mod.FS.writeFile('/source.bsp', new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  run('dafopr_c', text('/source.bsp'), handle);
  const source = int(handle);

  /** Call `visit` for every segment, in file order, with the search state on it. */
  const each = visit => {
    run('dafbfs_c', source);
    for (run('daffna_c', found); int(found); run('daffna_c', found)) {
      run('dafgs_c', summary);
      run('dafgn_c', 41, id);
      run('dafus_c', summary, 2, 6, doubles, ints);
      visit({ start: double(doubles), end: double(doubles + 8), body: int(ints), center: int(ints + 4), frame: int(ints + 8), type: int(ints + 12) });
    }
  };
  const segments = [];
  each(s => segments.push(s));

  return {
    segments,
    /** A new SPK with [start, end] of every segment `keep` accepts, or null if there is none. */
    cut(name, start, end, keep = () => true) {
      const path = text('/piece.bsp'), internal = text(name.slice(0, 60));
      run('spkopn_c', path, internal, 0, handle);
      const out = int(handle);
      let kept = 0;
      each(s => {
        const from = Math.max(s.start, start), to = Math.min(s.end, end);
        if (from >= to || !keep(s)) return;
        run('spksub_c', source, summary, id, from, to, out);
        kept++;
      });
      if (kept) run('spkcls_c', out); else run('dafcls_c', out);
      const piece = kept ? Buffer.from(mod.FS.readFile('/piece.bsp')) : null;
      mod.FS.unlink('/piece.bsp');
      for (const p of [path, internal]) mod._free(p);
      return piece;
    },
    close() { run('dafcls_c', source); },
  };
}

/** `a.bsp` -> `a.p01.bsp`. */
export const pieceName = (name, i) => name.replace(/(\.[^.]+)$/, `.p${String(i).padStart(2, '0')}$1`);

/**
 * Cut `bytes` into pieces of at most `maxBytes`, halving the time span until each
 * fits. Neighbors share only the instant where they meet. `standing` bodies go
 * into one piece of their own that covers the whole span: they are small, and
 * long trails need all of it. Returns `{ name, bytes, start, end, standing }` in
 * time order, the standing piece first.
 */
export async function splitSpk(bytes, { name, maxBytes, standing = [], start = -Infinity, end = Infinity }) {
  const spk = await openSpk(bytes);
  try {
    const span = list => [Math.max(start, Math.min(...list.map(s => s.start))), Math.min(end, Math.max(...list.map(s => s.end)))];
    const always = s => standing.includes(s.body), rest = s => !always(s);
    const out = [];
    const add = (from, to, piece, standing) => out.push({ name: pieceName(name, out.length + (out[0]?.standing || standing ? 0 : 1)), bytes: piece, start: from, end: to, standing });
    const whole = spk.segments.filter(always), parts = spk.segments.filter(rest);
    if (whole.length) { const [a, b] = span(whole); add(a, b, spk.cut(pieceName(name, 0), a, b, always), true); }
    const halve = (a, b) => {
      const piece = spk.cut(name, a, b, rest);
      if (!piece) return;
      if (piece.length <= maxBytes || b - a <= 2 * DAY) { add(a, b, piece, false); return; }
      const middle = Math.round((a + b) / 2);
      halve(a, middle);
      halve(middle, b);
    };
    if (parts.length) halve(...span(parts));
    return out;
  } finally { spk.close(); }
}
