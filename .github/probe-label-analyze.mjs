// Probe helper: explain every ownership loss of the label that fails checkZoom.
import { readFileSync } from 'node:fs';
const { results } = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const overlap = (a, b) => a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];
for (const r of results.filter((r) => r.samples?.[0]?.layout)) {
  // Which ids gained ownership more than twice?
  const runs = new Map();
  r.samples.forEach((s) => {
    for (const st of s.layout) {
      const seq = runs.get(st.id) ?? []; seq.push({ i: s.i, a: st.a }); runs.set(st.id, seq);
    }
  });
  const bad = [...runs].filter(([, seq]) => seq.filter((v, i) => v.a && (i === 0 || !seq[i - 1].a)).length > 2).map(([id]) => id);
  console.log(`\n== ${r.body} / ${r.phase}: ${r.samples.length} samples, repeated owners: ${bad.join(', ') || 'none'}`);
  for (const id of bad) {
    let prev;
    for (const s of r.samples) {
      const st = s.layout.find((x) => x.id === id);
      const now = st ? (st.a ? 'owner' : 'leaving') : 'absent';
      if (now !== prev) {
        let why = '';
        if (st && !st.a) {
          const fp = st.box;
          const blockers = s.layout.filter((o) => o.a && o.id !== id && overlap(o.box, fp)).map((o) => `${o.id.split(':').pop()}(p${o.p},e${o.e})`);
          why = `elig ${st.e} prio ${st.p} hidden ${st.h} blockers ${blockers.join(' ') || 'none'} obstacles ${s.obstacleHits ?? '?'}`;
        } else if (st) why = `elig ${st.e} prio ${st.p} hidden ${st.h}`;
        else why = `vis ${JSON.stringify(s.vis?.[id] ?? null)}`;
        console.log(`  #${String(s.i).padStart(3)} ${s.rangeKm.toFixed(0).padStart(6)} km  ${now.padEnd(7)} ${why}`);
        prev = now;
      }
    }
  }
}
