"""Greedy image selection for global coverage, from survey headers only.

select_images.py SURVEY.csv ATLAS.npz N OUT.txt [--max-km D] [--fill MOSAIC_REL.npy]
--fill counts only texels a previous bake left uncovered (and skips images
already listed in OUT.txt-free runs: pass earlier lists, comma-separated, via --exclude-list).
Proxy: a texel counts as seen-and-lit when its normal faces both the camera
(sub-spacecraft direction) and the Sun, inside a NAC field of view aimed at the
body centre. Occlusion is ignored here; the bake does the real visibility test.
"""
import csv, sys
import numpy as np

GOOD_SHAPE = 'cg-dlr_spg-shap7-v1.0_4Mfacets.ver'
IFOV = 18.6e-6          # NAC rad/pixel
HALF_FOV = np.radians(1.1)


def unit(lat, lon):
    la, lo = np.radians(lat), np.radians(lon)
    return np.array([np.cos(la) * np.cos(lo), np.cos(la) * np.sin(lo), np.sin(la)])


def main():
    survey, atlas, n, out = sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4]
    opt = lambda k, d=None: sys.argv[sys.argv.index(k) + 1] if k in sys.argv else d
    max_km = float(opt('--max-km', 300))
    skip = {u for f in (opt('--exclude-list') or '').split(',') if f for u in open(f).read().split()}
    a = np.load(atlas)
    keep = slice(None, None, 40)
    xyz, nrm = a['xyz'][keep].astype(np.float64), a['nrm'][keep].astype(np.float64)
    if opt('--fill'):
        todo = ~np.isfinite(np.load(opt('--fill'))[keep])
        xyz, nrm = xyz[todo], nrm[todo]
    rows = [r for r in csv.DictReader(open(survey))
            if r['GEO_SHAPE_MODEL'] == GOOD_SHAPE and r['IMAGE_LINES'] == '2048' and r['url'] not in skip
            and 40 <= float(r['TARGET_CENTER_DISTANCE']) <= max_km and float(r['PHASE_ANGLE']) <= 95]
    print(f'{len(rows)} candidates', file=sys.stderr)
    q = np.zeros((len(rows), len(xyz)), np.float32)
    for i, r in enumerate(rows):
        d = float(r['TARGET_CENTER_DISTANCE'])
        C = unit(float(r['SUB_SPACECRAFT_LATITUDE']), float(r['SUB_SPACECRAFT_LONGITUDE'])) * d
        s = unit(float(r['SUB_SOLAR_LATITUDE']), float(r['SUB_SOLAR_LONGITUDE']))
        to_c = C - xyz; rng = np.linalg.norm(to_c, axis=1); to_c /= rng[:, None]
        ce, ci = (nrm * to_c).sum(1), nrm @ s
        inside = np.arccos(np.clip((-to_c) @ (-C / d), -1, 1)) <= HALF_FOV
        ok = (ce > 0.3) & (ci > 0.2) & inside
        # quality ~ 1/metres per pixel; a --fill pass scores lighting/view only, since any coverage beats none
        q[i] = np.where(ok, ci * ce * (1 if opt('--fill') else 1 / (rng * IFOV * 1000)), 0)
    best = np.zeros(len(xyz), np.float32)
    chosen = []
    for _ in range(n):
        gain = np.maximum(q - best, 0).sum(1)
        i = int(gain.argmax())
        if gain[i] <= 0:
            break
        chosen.append(i); best = np.maximum(best, q[i])
        print(f"{rows[i]['url'].rsplit('/', 1)[1]} gain {gain[i]:.0f} covered {100*(best > 0).mean():.1f}%", file=sys.stderr)
    with open(out, 'w') as f:
        f.writelines(rows[i]['url'] + '\n' for i in chosen)


if __name__ == '__main__':
    main()
