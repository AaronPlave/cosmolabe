"""Combine projected images into the atlas texture + UV sidecar.

composite.py ATLAS.npz IMG_DIR OUT_DIR [--exclude ID ...]
Writes OUT_DIR/basemap.jpg, uv-atlas.bin.gz, build-stats.json; work products
(IMG_DIR_mosaic_rel.npy, IMG_DIR_coverage.png) go beside IMG_DIR.
Per-image gains are balanced on overlaps (radiometric differences between
months: heliocentric distance, coma, residual photometry), then a weighted
mean is taken. Texels with no accepted sample are filled with the median
(flat, disclosed) and the chart gutters are dilated from their neighbours.
Texture value: linear relative reflectance scaled so the median is 0.36 (the
uniform display albedo this body used before), sRGB-encoded 8-bit grey.
"""
import glob, json, os, struct, sys, gzip
import numpy as np
from PIL import Image
from scipy import ndimage

DISPLAY_MEDIAN = 0.36


def srgb(x):
    x = np.clip(x, 0, 1)
    return np.where(x <= 0.0031308, 12.92 * x, 1.055 * x ** (1 / 2.4) - 0.055)


def main():
    atlas, img_dir, out = sys.argv[1:4]
    exclude = set(sys.argv[sys.argv.index('--exclude') + 1:]) if '--exclude' in sys.argv else set()
    a = np.load(atlas)
    size, tex = int(a['size']), a['tex']
    files = [f for f in sorted(glob.glob(f'{img_dir}/*.npz')) if os.path.basename(f)[:-4] not in exclude]
    imgs = [dict(np.load(f)) | {'id': os.path.basename(f)[:-4]} for f in files]
    n = len(tex)
    gain = np.ones(len(imgs))
    for it in range(6):
        num = np.zeros(n); den = np.zeros(n)
        for g, im in zip(gain, imgs):
            num += np.bincount(im['idx'], im['w'] * g * im['val'], n); den += np.bincount(im['idx'], im['w'], n)
        M = np.divide(num, den, out=np.zeros(n), where=den > 0)
        for k, im in enumerate(imgs):
            r = M[im['idx']] / (gain[k] * im['val'])
            gain[k] *= np.median(r[np.isfinite(r)])
        gain /= np.exp(np.log(gain).mean())
        print(f'iter {it}: gain range {gain.min():.3f}..{gain.max():.3f}', file=sys.stderr)
    covered = den > 0
    med = np.median(M[covered])
    rel = np.where(covered, M / med, 1.0)
    np.save(f'{img_dir.rstrip("/")}_mosaic_rel.npy', np.where(covered, M / med, np.nan).astype(np.float32))  # for validate.py
    # best-resolution map for disclosure
    best_gsd = np.full(n, np.inf)
    for im in imgs:
        np.minimum.at(best_gsd, im['idx'], im['gsd'])
    img = np.full(size * size, np.nan)
    img[tex] = DISPLAY_MEDIAN * rel
    grid = img.reshape(size, size)
    empty = np.isnan(grid)
    _, (iy, ix) = ndimage.distance_transform_edt(empty, return_indices=True)
    grid = grid[iy, ix]                       # gutters take the nearest chart texel
    os.makedirs(out, exist_ok=True)
    Image.fromarray(np.rint(srgb(grid) * 255).astype(np.uint8), 'L').save(f'{out}/basemap.jpg', quality=90, optimize=True)
    cov = np.zeros(size * size, np.uint8); cov[tex] = np.where(covered, 255, 64)
    Image.fromarray(cov.reshape(size, size), 'L').save(f'{img_dir.rstrip("/")}_coverage.png', optimize=True)  # work dir, not shipped
    # UV sidecar: 'CLUV' v1, nVerts, nPlates, vmap u32[nV], uv u16[2nV], index u32[3nP]
    vmap, uv, index = a['vmap'], a['uv'], a['index']
    body = (b'CLUV' + struct.pack('<III', 1, len(vmap), len(index)) + vmap.astype('<u4').tobytes()
            + np.rint(np.clip(uv, 0, 1) * 65535).astype('<u2').tobytes() + index.astype('<u4').tobytes())
    with gzip.open(f'{out}/uv-atlas.bin.gz', 'wb', 9) as f:
        f.write(body)
    stats = {
        'images': [{'id': im['id'], 'gain': round(float(g), 4), 'texels': int(len(im['idx'])),
                    'fitRmsPx': round(float(im['rms']), 3)} for g, im in zip(gain, imgs)],
        'atlasSize': size, 'surfaceTexels': int(n),
        'coveredFraction': round(float(covered.mean()), 4),
        'bestGsdMetres': {p: round(float(np.percentile(best_gsd[covered], q)), 2) for p, q in [('p10', 10), ('median', 50), ('p90', 90)]},
        'relativeReflectance': {p: round(float(np.percentile(rel[covered], q)), 3) for p, q in [('p1', 1), ('p50', 50), ('p99', 99)]},
    }
    json.dump(stats, open(f'{out}/build-stats.json', 'w'), indent=1)
    print(json.dumps({k: v for k, v in stats.items() if k != 'images'}, indent=1))


if __name__ == '__main__':
    main()
