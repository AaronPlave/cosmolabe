"""DSK -> UV atlas -> per-texel surface samples.

atlas.py DSK OUT_DIR SIZE
Writes OUT_DIR/atlas.npz: vmap, uv, index (xatlas output, plate order kept),
plus texel arrays: tex (flat texel ids), face, xyz (km), nrm.
"""
import sys, time
import numpy as np
import spiceypy as sp
import xatlas


def read_dsk(path):
    h = sp.dasopr(path)
    dla = sp.dlabfs(h)
    nv, npl = sp.dskz02(h, dla)
    v = np.array(sp.dskv02(h, dla, 1, nv), dtype=np.float64)
    p = np.array(sp.dskp02(h, dla, 1, npl), dtype=np.int64) - 1
    sp.dascls(h)
    return v, p


def unwrap(v, p, size):
    atlas = xatlas.Atlas()
    atlas.add_mesh(v.astype(np.float32), p.astype(np.uint32))
    co = xatlas.ChartOptions()
    po = xatlas.PackOptions()
    po.resolution = size
    po.padding = 4
    po.bilinear = True
    po.bruteForce = False
    atlas.generate(co, po)
    vmap, index, uv = atlas[0]
    return vmap.astype(np.uint32), index.astype(np.uint32), uv.astype(np.float32)


def rasterize(v, p, vmap, index, uv, size):
    """Texel centres inside each UV triangle -> face id + barycentric -> xyz."""
    tri_uv = uv[index] * size - 0.5          # (F,3,2) in texel-centre coords
    tri_xyz = v[vmap[index]]                  # (F,3,3)
    lo = np.floor(tri_uv.min(1)).astype(int).clip(0, size - 1)
    hi = np.ceil(tri_uv.max(1)).astype(int).clip(0, size - 1)
    owner = np.full(size * size, -1, np.int32)
    bary = np.zeros((size * size, 3), np.float32)
    for f in range(len(index)):
        x0, y0 = lo[f]; x1, y1 = hi[f]
        xs, ys = np.meshgrid(np.arange(x0, x1 + 1), np.arange(y0, y1 + 1))
        P = np.stack([xs.ravel(), ys.ravel()], 1).astype(np.float64)
        a, b, c = tri_uv[f].astype(np.float64)
        d = (b[1] - c[1]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[1] - c[1])
        if abs(d) < 1e-12:
            continue
        l0 = ((b[1] - c[1]) * (P[:, 0] - c[0]) + (c[0] - b[0]) * (P[:, 1] - c[1])) / d
        l1 = ((c[1] - a[1]) * (P[:, 0] - c[0]) + (a[0] - c[0]) * (P[:, 1] - c[1])) / d
        l2 = 1 - l0 - l1
        m = (l0 >= -1e-6) & (l1 >= -1e-6) & (l2 >= -1e-6)
        t = (P[m, 1].astype(int) * size + P[m, 0].astype(int))
        owner[t] = f
        bary[t] = np.stack([l0[m], l1[m], l2[m]], 1)
    tex = np.nonzero(owner >= 0)[0]
    face = owner[tex]
    xyz = np.einsum('nk,nkj->nj', bary[tex], tri_xyz[face])
    e1 = v[p[:, 1]] - v[p[:, 0]]; e2 = v[p[:, 2]] - v[p[:, 0]]
    fn = np.cross(e1, e2); fn /= np.linalg.norm(fn, axis=1, keepdims=True)
    return tex.astype(np.uint32), face, xyz.astype(np.float32), fn[face].astype(np.float32)


def main():
    dsk, out, size = sys.argv[1], sys.argv[2], int(sys.argv[3])
    t = time.time()
    v, p = read_dsk(dsk)
    print(f'DSK: {len(v)} vertices, {len(p)} plates', flush=True)
    vmap, index, uv = unwrap(v, p, size)
    print(f'xatlas: {len(vmap)} vertices ({time.time()-t:.0f}s)', flush=True)
    index = index.reshape(-1, 3)
    assert len(index) == len(p)
    assert np.array_equal(vmap[index], p), 'xatlas changed plate order or corners'
    tex, face, xyz, nrm = rasterize(v, p, vmap, index, uv, size)
    print(f'texels covered: {len(tex)} / {size*size} ({100*len(tex)/size/size:.1f}%) ({time.time()-t:.0f}s)')
    np.savez(f'{out}/atlas.npz', vmap=vmap, index=index, uv=uv, tex=tex, face=face, xyz=xyz, nrm=nrm, size=size)


if __name__ == '__main__':
    main()
