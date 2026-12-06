"""Check the mosaic against a held-out OSIRIS image in that image's own camera.

validate.py ATLAS.npz MOSAIC_REL.npy IMG_PATH OUT_PNG
Renders mosaic texels into the held-out camera (fitted from its backplanes),
then FFT cross-correlates high-passed render vs the real (shaded) image over
the commonly valid area. Reports the peak offset (px, m) and correlation; the
real image keeps its own lighting, so correlation measures feature agreement.
"""
import sys
import numpy as np
from PIL import Image
from scipy import ndimage

sys.path.insert(0, __file__.rsplit('/', 1)[0])
import project as pj  # noqa: E402


def main():
    atlas, rel_path, path, out_png = sys.argv[1:5]
    a = np.load(atlas); rel = np.load(rel_path)
    xyz, nrm = a['xyz'].astype(np.float64), a['nrm'].astype(np.float64)
    pl, (slat, slon), _ = pj.read_geo(path)
    L, D = pl['IMAGE'], pl['DISTANCE_IMAGE']
    P, C, _, _ = pj.fit_camera(pl['COORDINATE_X_IMAGE'], pl['COORDINATE_Y_IMAGE'], pl['COORDINATE_Z_IMAGE'], D)
    la, lo = np.radians(slat), np.radians(slon)
    s = np.array([np.cos(la) * np.cos(lo), np.cos(la) * np.sin(lo), np.sin(la)])
    p = P @ np.c_[xyz, np.ones(len(xyz))].T
    u, v = p[0] / p[2], p[1] / p[2]
    nl, ns = L.shape
    ok = (u >= 0) & (u < ns - 1) & (v >= 0) & (v < nl - 1) & np.isfinite(rel)
    idx = np.nonzero(ok)[0]
    ui, vi = np.rint(u[idx]).astype(int), np.rint(v[idx]).astype(int)
    rng = np.linalg.norm(C - xyz[idx], axis=1)
    ci = nrm[idx] @ s
    vis = np.abs(D[vi, ui] - rng) < pj.VIS_TOL_KM
    idx, ui, vi, ci = idx[vis], ui[vis], vi[vis], ci[vis]
    # Render: mosaic reflectance x held-out lighting (Lambert-ish), splatted then gap-filled.
    acc = np.zeros((nl, ns)); cnt = np.zeros((nl, ns))
    np.add.at(acc, (vi, ui), rel[idx] * np.clip(ci, 0, None)); np.add.at(cnt, (vi, ui), 1)
    have = cnt > 0
    R = np.where(have, acc / np.maximum(cnt, 1), 0)
    dist, (iy, ix) = ndimage.distance_transform_edt(~have, return_indices=True)
    R = R[iy, ix]
    # Texels can be coarser than pixels (sparse splats): judge coverage by distance to a splat.
    mask = ndimage.binary_erosion((dist <= 3) & (D > 0) & (L > 0), iterations=6)
    def hp(x):
        x = np.where(mask, x, 0.0)
        return np.where(mask, x - ndimage.gaussian_filter(x, 8) / np.maximum(ndimage.gaussian_filter(mask * 1.0, 8), 1e-6), 0)
    A, B = hp(L.astype(np.float64)), hp(R)
    A /= A[mask].std(); B /= B[mask].std()
    X = np.fft.irfft2(np.fft.rfft2(A) * np.conj(np.fft.rfft2(B)), s=A.shape)
    X = np.fft.fftshift(X) / mask.sum()
    cy, cx = np.unravel_index(X.argmax(), X.shape)
    dy, dx = cy - nl // 2, cx - ns // 2
    gsd = float(np.median(D[mask])) * 1000 * pj.IFOV
    print(f'{path.rsplit("/",1)[-1]}: peak corr {X.max():.3f} at shift ({dx},{dy}) px = {np.hypot(dx,dy)*gsd:.1f} m '
          f'(gsd {gsd:.2f} m, {mask.sum()} px compared, zero-shift corr {X[nl//2, ns//2]:.3f})')
    def show(x):
        lo_, hi_ = np.percentile(x[mask], [1, 99])
        return np.where(mask, np.clip((x - lo_) / (hi_ - lo_), 0, 1) * 255, 0).astype(np.uint8)
    Image.fromarray(np.hstack([show(L.astype(float)), show(R)])).resize((1024, 512)).save(out_png)


if __name__ == '__main__':
    main()
