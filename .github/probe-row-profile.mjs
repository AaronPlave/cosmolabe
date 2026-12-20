// Probe helper: compare golden vs actual captures as row and column luminance profiles.
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { PNG } from 'pngjs';
const dir = 'apps/viewer/test-screenshots';
const golden = join(dir, '__goldens__');
const lum = (d, i) => 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
for (const f of readdirSync(dir).filter((f) => f.endsWith('-actual.png'))) {
  const label = f.replace('-actual.png', '');
  const gpath = join(golden, `${label}.png`);
  if (!existsSync(gpath)) continue;
  const a = PNG.sync.read(readFileSync(join(dir, f))), g = PNG.sync.read(readFileSync(gpath));
  console.log(`\n== ${label} ${a.width}x${a.height}  rows: y golden actual (mean luminance; also max)`);
  const step = Math.max(1, Math.floor(a.height / 36));
  for (let y = 0; y < a.height; y += step) {
    let ga = 0, aa = 0, gm = 0, am = 0;
    for (let x = 0; x < a.width; x++) {
      const i = (y * a.width + x) * 4;
      const lg = lum(g.data, i), la = lum(a.data, i);
      ga += lg; aa += la; gm = Math.max(gm, lg); am = Math.max(am, la);
    }
    console.log(`  y=${String(y).padStart(4)} ${(ga / a.width).toFixed(1).padStart(6)} ${(aa / a.width).toFixed(1).padStart(6)}   max ${gm.toFixed(0).padStart(3)} ${am.toFixed(0).padStart(3)}`);
  }
  const mid = Math.floor(a.height / 2);
  const px = (d, x, y) => { const i = (y * a.width + x) * 4; return `${d[i]},${d[i + 1]},${d[i + 2]}`; };
  for (const y of [Math.floor(a.height * 0.25), mid, Math.floor(a.height * 0.75)]) {
    console.log(`  sample y=${y} x=${a.width / 2}: golden ${px(g.data, a.width / 2, y)} actual ${px(a.data, a.width / 2, y)}`);
  }
}
