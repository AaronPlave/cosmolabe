"""Project one OSIRIS NAC GEO product onto the atlas texels.

project.py ATLAS.npz IMG_PATH OUT.npz FK DSK
Camera: 3x4 projection fitted (DLT) to the product's own per-pixel body-fixed
X/Y/Z backplanes (SHAP7), so registration follows the archive's geometry.
Visibility: texel range from the fitted camera centre must match the DISTANCE
backplane at that pixel (rejects surfaces hidden behind SHAP7 terrain).
Shadow: a ray toward the Sun from each texel (raised SHADOW_LIFT_KM along its
normal) must miss the DSK, so cast shadows are not baked in as dark albedo.
Value: radiance * r_h^2 / (Lommel-Seeliger * linear phase law) -> relative
normalized reflectance (not albedo). Weight favours fine, well-lit, nadir views
and fades toward each footprint's edges so overlaps blend instead of seaming.
"""
import re, sys
import numpy as np
import spiceypy as sp
from scipy import ndimage

IFOV = 18.6e-6
PHASE_MAG_PER_DEG = 0.047     # 67P linear phase coefficient (Fornasier et al. 2015, A&A 583, A30)
VIS_TOL_KM = 0.02
MIN_COS_I, MIN_COS_E = 0.2, 0.3
FEATHER_PX = 64            # weight ramps up over this distance from a footprint edge (hides seams)
AU = 149597870.7
SHADOW_LIFT_KM = 0.003


def read_geo(path):
    raw = open(path, 'rb').read()
    lab = raw[:65536].decode('latin-1')
    rb = int(re.search(r'RECORD_BYTES\s*=\s*(\d+)', lab).group(1))
    planes = {}
    for name in ['IMAGE', 'DISTANCE_IMAGE', 'COORDINATE_X_IMAGE', 'COORDINATE_Y_IMAGE', 'COORDINATE_Z_IMAGE']:
        rec = int(re.search(rf'^\^{name}\s*=\s*(\d+)', lab, re.M).group(1))
        obj = re.search(rf'OBJECT\s*=\s*{name}\s(.*?)END_OBJECT', lab, re.S).group(1)
        ns = int(re.search(r'LINE_SAMPLES\s*=\s*(\d+)', obj).group(1))
        nl = int(re.search(r'\bLINES\s*=\s*(\d+)', obj).group(1))
        off = (rec - 1) * rb
        planes[name] = np.frombuffer(raw, '<f4', nl * ns, off).reshape(nl, ns)
    kv = lambda k: float(re.search(rf'^\s*{k}\s*=\s*([-\d.]+)', lab, re.M).group(1))
    sun = [kv('SUB_SOLAR_LATITUDE'), kv('SUB_SOLAR_LONGITUDE')]
    return planes, sun, kv('SPACECRAFT_SOLAR_DISTANCE') / AU


def fit_camera(X, Y, Z, D, n=8000, seed=0):
    v, u = np.nonzero(D > 0)
    i = np.random.default_rng(seed).choice(len(u), min(n, len(u)), replace=False)
    u, v = u[i].astype(float), v[i].astype(float)
    W = np.stack([X[v.astype(int), u.astype(int)], Y[v.astype(int), u.astype(int)], Z[v.astype(int), u.astype(int)]], 1).astype(float)
    # Hartley normalisation
    mw, sw = W.mean(0), np.sqrt(3) / np.linalg.norm(W - W.mean(0), axis=1).mean()
    mi = np.array([u.mean(), v.mean()]); si = np.sqrt(2) / np.linalg.norm(np.stack([u, v], 1) - mi, axis=1).mean()
    Wn, un, vn = (W - mw) * sw, (u - mi[0]) * si, (v - mi[1]) * si
    o, z = np.ones(len(u)), np.zeros((len(u), 4))
    Wh = np.c_[Wn, o]
    A = np.r_[np.c_[Wh, z, -un[:, None] * Wh], np.c_[z, Wh, -vn[:, None] * Wh]]
    Pn = np.linalg.svd(A, full_matrices=False)[2][-1].reshape(3, 4)
    Tw = np.eye(4); Tw[:3, :3] *= sw; Tw[:3, 3] = -mw * sw
    Ti = np.array([[si, 0, -mi[0] * si], [0, si, -mi[1] * si], [0, 0, 1]])
    P = np.linalg.inv(Ti) @ Pn @ Tw
    p = (P @ np.c_[W, o].T); res = np.hypot(p[0] / p[2] - u, p[1] / p[2] - v)
    C = np.linalg.svd(P)[2][-1]; C = C[:3] / C[3]
    return P, C, float(np.sqrt((res ** 2).mean())), float(np.percentile(res, 99))


def main():
    atlas, path, out, fk, dsk = sys.argv[1:6]
    sp.furnsh(fk); sp.furnsh(dsk)
    a = np.load(atlas)
    xyz, nrm = a['xyz'].astype(np.float64), a['nrm'].astype(np.float64)
    pl, (slat, slon), rh = read_geo(path)
    L, D = pl['IMAGE'], pl['DISTANCE_IMAGE']
    assert L.shape == D.shape, f'image {L.shape} vs backplanes {D.shape}'
    P, C, rms, p99 = fit_camera(pl['COORDINATE_X_IMAGE'], pl['COORDINATE_Y_IMAGE'], pl['COORDINATE_Z_IMAGE'], D)
    la, lo = np.radians(slat), np.radians(slon)
    s = np.array([np.cos(la) * np.cos(lo), np.cos(la) * np.sin(lo), np.sin(la)])
    p = P @ np.c_[xyz, np.ones(len(xyz))].T
    front = p[2] * np.sign(P[2, :3] @ (np.mean(xyz, 0) - C)) > 0
    u, v = p[0] / p[2], p[1] / p[2]
    nl, ns = L.shape
    ok = front & (u >= 0.5) & (u < ns - 1.5) & (v >= 0.5) & (v < nl - 1.5)
    idx = np.nonzero(ok)[0]
    ui, vi = np.rint(u[idx]).astype(int), np.rint(v[idx]).astype(int)
    to_c = C - xyz[idx]; rng = np.linalg.norm(to_c, axis=1); to_c /= rng[:, None]
    ce, ci = (nrm[idx] * to_c).sum(1), nrm[idx] @ s
    vis = (np.abs(D[vi, ui] - rng) < VIS_TOL_KM) & (ce > MIN_COS_E) & (ci > MIN_COS_I)
    idx, ce, ci, rng, to_c = idx[vis], ce[vis], ci[vis], rng[vis], to_c[vis]
    lit = ~np.asarray(sp.dskxv(False, '1000012', [], 0.0, '67P/C-G_CK', xyz[idx] + nrm[idx] * SHADOW_LIFT_KM,
                               np.tile(s, (len(idx), 1)))[1], bool)
    idx, ce, ci, rng, to_c = idx[lit], ce[lit], ci[lit], rng[lit], to_c[lit]
    # bilinear radiance
    uu, vv = u[idx], v[idx]; u0, v0 = np.floor(uu).astype(int), np.floor(vv).astype(int); fu, fv = uu - u0, vv - v0
    rad = (L[v0, u0] * (1 - fu) * (1 - fv) + L[v0, u0 + 1] * fu * (1 - fv) + L[v0 + 1, u0] * (1 - fu) * fv + L[v0 + 1, u0 + 1] * fu * fv)
    cos_g = np.clip((to_c * s).sum(1), -1, 1)
    alpha = np.degrees(np.arccos(cos_g))
    val = rad * rh ** 2 / (ci / (ci + ce)) / 10 ** (-0.4 * PHASE_MAG_PER_DEG * alpha)
    gsd = rng * 1000 * IFOV
    edge = np.zeros((nl + 2, ns + 2), bool); edge[1:-1, 1:-1] = D > 0       # frame border counts as an edge
    feather = np.clip(ndimage.distance_transform_edt(edge)[1:-1, 1:-1] / FEATHER_PX, 0, 1)
    w = (ci * ce) ** 2 / gsd ** 2 * feather[np.rint(vv).astype(int), np.rint(uu).astype(int)] ** 2 + 1e-12
    good = np.isfinite(val) & (val > 0)
    np.savez(out, idx=idx[good].astype(np.uint32), val=val[good].astype(np.float32), w=w[good].astype(np.float32),
             gsd=gsd[good].astype(np.float32), C=C, rms=rms, p99=p99)
    print(f'{path.rsplit("/",1)[-1]}: fit rms {rms:.2f}px p99 {p99:.2f}px, |C| {np.linalg.norm(C):.1f} km, '
          f'shadowed {100*(1-lit.mean()):.1f}%, texels {good.sum()} ({100*good.sum()/len(xyz):.1f}%), gsd med {np.median(gsd[good]):.2f} m')


if __name__ == '__main__':
    main()
