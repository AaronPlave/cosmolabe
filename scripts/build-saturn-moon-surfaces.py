#!/usr/bin/env python3
"""Build the shared Saturnian moon shape kernels, refinement inputs and Enceladus imagery pyramid (#456).

Usage: python3 scripts/build-saturn-moon-surfaces.py CACHE [--skip-refinement]

CACHE holds the pinned sources below (scripts/fetch-saturn-moon-surfaces.sh downloads them).
Requires NumPy, SciPy, Pillow and SpiceyPy. Outputs:

  kernels/saturn-moon-shapes/   the annual-meta-kernel Enceladus DSK, unmodified and gzipped,
                                and DSKs written from the Rhea and Hyperion plate models
  CACHE/*-refinement.glb        plate models as raw body-fixed km GLB for pack-irregular-mesh.mjs
  data/enceladus-surface-*/mosaic/{z}/{x}/{y}.webp
                                the Schenk 100 m controlled mosaic in the SSD frame

Nothing is fitted: every vertex is the source's, in the source's frame.
"""

from hashlib import sha256
from pathlib import Path
import gzip
import json
import struct
import sys

import numpy as np
from PIL import Image
from scipy.ndimage import map_coordinates

ROOT = Path(__file__).resolve().parents[1]
CATALOGS = ROOT / 'apps/viewer/test-catalogs'
KERNELS = CATALOGS / 'kernels/saturn-moon-shapes'
ENCELADUS_SURFACE = CATALOGS / 'data/enceladus-surface-v1'
RHEA_SURFACE = CATALOGS / 'data/rhea-surface-v1'

# Same tie as build-cassini-moon-relief.py: Schenk longitude = SSD longitude + 0.72 degrees.
ENCELADUS_TIE_DEG = 0.72

SOURCES = {
    'cas_enceladus_ssd_spc_0128icq_v2.bds': 'e6c828757ecdc364ee267e4ff07c08ede8caed6d2257fe614107d4a5c43f85ba',
    'cas_enceladus_ssd_spc_1024icq_v2.bds': '3f7972b000d21fa272ebaf3a7949709e312c191adc4051852b1285aee33b875b',
    'rhea_128_p.tab': 'c01aaab5c85124e0c7e9a6c59163f9c4b644dbc4deb009fedfeea8799e1cbc52',
    'rhea_512_p.tab': 'd53f113ba53696ca12193f586fa57daf847eb4cf7f1ff44cd227fa00cb6b8227',
    'hyperion_30k_plt.tab': 'cf90156a297d3078375583a99c2367bfe265bc5175710772e173544a25c37002',
    'Enceladus_Cassini_mosaic_global_100m_schenk2024.tif': '1738c5cf8e856c7ae262d858261af0fbb32503a68a524884d36194afb23afcc5',
}


def checked(cache, name):
    path = cache / name
    digest = sha256(path.read_bytes()).hexdigest()
    if SOURCES[name] and digest != SOURCES[name]:
        raise ValueError(f'{path} differs from the archived input ({digest})')
    return path, digest


def read_plt(path, one_based):
    """Gaskell/Thomas plate text: a count line, vertex rows, a count line, plate rows."""
    lines = path.read_text().split('\n')
    if one_based:
        # Weirich et al. PLT: "NV", then "n x y z"; "NP", then "n v1 v2 v3", all 1-based.
        nv = int(lines[0])
        vertices = np.loadtxt(lines[1:1 + nv], usecols=(1, 2, 3))
        np_ = int(lines[1 + nv])
        plates = np.loadtxt(lines[2 + nv:2 + nv + np_], usecols=(1, 2, 3), dtype=np.int64) - 1
    else:
        # Thomas PDS4 table: "NV NP" on one line, vertex rows, then 0-based plate rows.
        nv, np_ = map(int, lines[0].split())
        vertices = np.loadtxt(lines[1:1 + nv])
        plates = np.loadtxt(lines[1 + nv:1 + nv + np_], dtype=np.int64)
    # ICQ-derived PLTs list duplicate cube-edge vertices that no plate references.
    if len(vertices) != nv or len(plates) != np_ or plates.min() != 0 or plates.max() >= nv:
        raise ValueError(f'{path} does not match its declared counts')
    return vertices, plates


def outward(vertices, plates):
    """Return plates wound outward (SPICE type 2 needs outward normals). Refuse mixed winding."""
    a, b, c = (vertices[plates[:, i]] for i in range(3))
    sign = np.einsum('ij,ij->i', np.cross(b - a, c - a), (a + b + c) / 3)
    if (sign > 0).all():
        return plates
    if (sign < 0).all():
        return plates[:, [0, 2, 1]]
    # A few plates on a concave, porous body can face inward relative to the centre.
    total = np.sum(sign)
    if abs(total) / np.sum(np.abs(sign)) < 0.9:
        raise ValueError('Plate winding is inconsistent')
    return plates if total > 0 else plates[:, [0, 2, 1]]


def write_dsk(path, vertices, plates, body, surface_id, frame, comment):
    import spiceypy as sp
    path.unlink(missing_ok=True)
    r = np.linalg.norm(vertices, axis=1)
    plates1 = (plates + 1).astype(np.int32)
    # Spatial index sizes as SPICE's own DSK examples choose them, scaled to the plate count.
    n = len(plates)
    spaixd, spaixi = sp.dskmi2(vertices, plates1, 5.0, 4, max(500000, 32 * n), max(100000, 16 * n),
                               max(100000, 16 * n), True, max(200000, 40 * n))
    handle = sp.dskopn(str(path), path.stem.upper()[:60], 0)
    sp.dskw02(handle, body, surface_id, 1, frame, 1, np.zeros(10), -np.pi, np.pi, -np.pi / 2, np.pi / 2,
              r.min(), r.max(), -1.0e15, 1.0e15, vertices, plates1, spaixd, spaixi)
    sp.dascls(handle)
    handle = sp.dasopw(str(path))
    lines = [line[:80] for line in comment.strip().split('\n')]
    sp.dasac(handle, lines)
    sp.dascls(handle)


def read_dsk(path):
    import spiceypy as sp
    handle = sp.dasopr(str(path))
    dla = sp.dlabfs(handle)
    descriptor = sp.dskgd(handle, dla)
    nv, np_ = sp.dskz02(handle, dla)
    vertices = np.array(sp.dskv02(handle, dla, 1, nv))
    plates = np.array(sp.dskp02(handle, dla, 1, np_), dtype=np.int64) - 1
    try:
        sp.dlafns(handle, dla)
        raise ValueError(f'{path} has more than one segment')
    except sp.utils.exceptions.NotFoundError:
        pass
    finally:
        sp.dascls(handle)
    return vertices, plates, descriptor


def write_glb(path, vertices, plates):
    """Raw body-fixed km positions and uint32 indices, the input pack-irregular-mesh.mjs reads."""
    positions = vertices.astype('<f4').tobytes()
    indices = plates.astype('<u4').tobytes()
    doc = {
        'asset': {'version': '2.0'}, 'scene': 0, 'scenes': [{'nodes': [0]}], 'nodes': [{'mesh': 0}],
        'buffers': [{'byteLength': len(positions) + len(indices)}],
        'bufferViews': [{'buffer': 0, 'byteOffset': 0, 'byteLength': len(positions)},
                        {'buffer': 0, 'byteOffset': len(positions), 'byteLength': len(indices)}],
        'accessors': [{'bufferView': 0, 'componentType': 5126, 'count': len(vertices), 'type': 'VEC3',
                       'min': vertices.min(0).tolist(), 'max': vertices.max(0).tolist()},
                      {'bufferView': 1, 'componentType': 5125, 'count': plates.size, 'type': 'SCALAR'}],
        'meshes': [{'primitives': [{'attributes': {'POSITION': 0}, 'indices': 1}]}],
    }
    text = json.dumps(doc).encode()
    text += b' ' * (-len(text) % 4)
    body = positions + indices
    with path.open('wb') as out:
        out.write(struct.pack('<4sII', b'glTF', 2, 28 + len(text) + len(body)))
        out.write(struct.pack('<I4s', len(text), b'JSON') + text)
        out.write(struct.pack('<I4s', len(body), b'BIN\0') + body)


def gzip_copy(source, destination):
    destination.write_bytes(gzip.compress(source.read_bytes(), 6, mtime=0))


def surface_product(directory, version, frame, mesh_source, digest, triangles, attribution, rasters=()):
    directory.mkdir(parents=True, exist_ok=True)
    (directory / 'surface-product.json').write_text(json.dumps({
        'version': version, 'frame': frame,
        'registration': 'Source body-fixed kilometres, unchanged, encoded on the tileset lattice.',
        'mesh': {'source': mesh_source, 'sha256': digest, 'sourceTriangleCount': triangles, 'attribution': attribution},
        **({'rasters': list(rasters)} if rasters else {}),
    }, indent=2) + '\n')


def enceladus_mosaic_pyramid(source, output, max_level=5):
    """Schenk mosaic, SSD frame, standard geographic XYZ (x = 0 at 180 W), alpha where unobserved."""
    grid = np.asarray(Image.open(source), dtype=np.float32)
    valid = grid > -1e30
    # The static base map's stretch (build-saturn-moon-textures.py), so streamed tiles match it.
    lo, hi = 7038.6855, 13917.5195
    data = np.where(valid, grid, 0).astype(np.float32)
    weight = valid.astype(np.float32)
    del grid, valid
    size = 256
    width, height = 2 ** (max_level + 1) * size, 2 ** max_level * size
    map_radius, spacing, origin = 256200, 100, (-804900, 402500)
    level = []
    for top in range(0, height, 512):
        v = (np.arange(top, min(top + 512, height)) + 0.5) / height
        u = (np.arange(width) + 0.5) / width
        lon = np.deg2rad(u * 360 - 180 + ENCELADUS_TIE_DEG)
        lat = np.pi * (0.5 - v)
        x = ((lon % (2 * np.pi) - np.pi) * map_radius - origin[0]) / spacing - 0.5
        y = (origin[1] - lat * map_radius) / spacing - 0.5
        xx, yy = np.meshgrid(x, y)
        w = map_coordinates(weight, [yy, xx], order=1, mode='grid-wrap')
        value = map_coordinates(data, [yy, xx], order=1, mode='grid-wrap')
        value = np.divide(value, w, out=np.zeros_like(value), where=w > 0)
        grey = np.rint(np.clip((value - lo) / (hi - lo), 0, 1) * 255).astype(np.uint8)
        alpha = np.where(w > 0.5, 255, 0).astype(np.uint8)
        level.append(np.stack([grey, alpha], -1))
    image = np.concatenate(level)
    for z in range(max_level, -1, -1):
        columns, rows = 2 ** (z + 1), 2 ** z
        for tx in range(columns):
            (output / str(z) / str(tx)).mkdir(parents=True, exist_ok=True)
            for ty in range(rows):
                tile = image[ty * size:(ty + 1) * size, tx * size:(tx + 1) * size]
                rgba = np.concatenate([np.repeat(tile[..., :1], 3, -1), tile[..., 1:]], -1)
                Image.fromarray(rgba, 'RGBA').save(output / str(z) / str(tx) / f'{ty}.webp', quality=85, method=4)
        if z:
            # Alpha-weighted 2x2 average for the next coarser level.
            g = image[..., 0].astype(np.float32) * (image[..., 1] > 0)
            a = (image[..., 1] > 0).astype(np.float32)
            g = g.reshape(rows * size // 2, 2, columns * size // 2, 2).sum((1, 3))
            a = a.reshape(rows * size // 2, 2, columns * size // 2, 2).sum((1, 3))
            image = np.stack([np.rint(np.divide(g, a, out=np.zeros_like(g), where=a > 0)).astype(np.uint8),
                              np.where(a > 0, 255, 0).astype(np.uint8)], -1)
    print(f'mosaic pyramid z0-{max_level}: stretched {lo:.4f} to {hi:.4f}')


def main():
    if len(sys.argv) < 2:
        raise SystemExit(__doc__)
    cache = Path(sys.argv[1])
    refinement = '--skip-refinement' not in sys.argv
    KERNELS.mkdir(parents=True, exist_ok=True)

    # Enceladus: the archive's own DSK, byte for byte.
    path, _ = checked(cache, 'cas_enceladus_ssd_spc_0128icq_v2.bds')
    gzip_copy(path, KERNELS / f'{path.name}.gz')

    # Rhea: Weirich et al. (2025) PLT shapes, IAU_RHEA (cpck31Oct2017 equals pck00010 for Rhea).
    path, digest = checked(cache, 'rhea_128_p.tab')
    vertices, plates = read_plt(path, True)
    plates = outward(vertices, plates)
    dsk = cache / 'rhea_weirich2025_spc_128_v1.bds'
    write_dsk(dsk, vertices, plates, 605, 605001, 'IAU_RHEA', f"""
Rhea global SPC shape, Weirich, J.R. and Gaskell, R. (2025), 8.57 km resolution.
Source: https://sbnarchive.psi.edu/pds4/cassini/satellite-rhea.cassini.shape-models-maps/data/rhea_128_p.tab
Source SHA-256: {digest}
PDS bundle urn:nasa:pds:satellite-rhea.cassini.shape-models-maps, DOI 10.26033/tqxb-q714.
Vertices and plates are the source's, unchanged, in IAU_RHEA (built with cpck31Oct2017.tpc,
whose Rhea rotation equals pck00010). Written for Cosmolabe by scripts/build-saturn-moon-surfaces.py.""")
    gzip_copy(dsk, KERNELS / f'{dsk.name}.gz')
    print(f'{dsk.name}: {len(vertices)} vertices, {len(plates)} plates')

    # Hyperion: Thomas (2018) PDS4 plate model. Its +Z is the spin axis observed on 2005 day 268 and
    # its prime meridian is arbitrary. No PCK orients it; the catalog draws it without a rotation.
    path, digest = checked(cache, 'hyperion_30k_plt.tab')
    vertices, plates = read_plt(path, False)
    plates = outward(vertices, plates)
    dsk = cache / 'hyperion_thomas2018_30k_v1.bds'
    write_dsk(dsk, vertices, plates, 607, 607001, 'IAU_HYPERION', f"""
Hyperion shape model, Thomas, P. (2018), Saturn Small Moon Shape Models V1.0 (Thomas, Joseph and Ansty).
Source: https://sbnarchive.psi.edu/pds4/cassini/saturn_satellite_shape_models_V1_0/data/hyperion_30k_plt.tab
Source SHA-256: {digest}
Body-fixed axes as published: +Z is the spin axis observed on 2005 day 268 (Thomas et al. 2007),
+X is an arbitrary crater-based prime meridian. Hyperion rotates chaotically and no SPICE PCK
orients it: the frame label IAU_HYPERION names the axes only. Do not use this kernel for
historical orientation. Written for Cosmolabe by scripts/build-saturn-moon-surfaces.py.""")
    gzip_copy(dsk, KERNELS / f'{dsk.name}.gz')
    print(f'{dsk.name}: {len(vertices)} vertices, {len(plates)} plates')

    if not refinement:
        return

    path, digest = checked(cache, 'cas_enceladus_ssd_spc_1024icq_v2.bds')
    vertices, plates, descriptor = read_dsk(path)
    if descriptor.center != 602:
        raise ValueError(f'{path} is not an Enceladus DSK')
    write_glb(cache / 'enceladus-refinement.glb', vertices, plates)
    surface_product(ENCELADUS_SURFACE, 'enceladus-ssd-spc-1024icq-v2-1', 'IAU_ENCELADUS',
                    'https://naif.jpl.nasa.gov/pub/naif/pds/data/co-s_j_e_v-spice-6-v1.0/cosp_1000/data/dsk/'
                    'cas_enceladus_ssd_spc_1024icq_v2.bds', digest, len(plates), 'R.S. Park, SSD/JPL',
                    [{'id': 'mosaic', 'maxLevel': 5, 'nativeSamplingMetres': 100, 'illumination': 'baked',
                      'tieDegrees': ENCELADUS_TIE_DEG,
                      'source': 'https://asc-astropedia.s3.us-west-2.amazonaws.com/Enceladus/Cassini/'
                                'Enceladus_Cassini_mosaic_global_100m_schenk2024.tif',
                      'sha256': SOURCES['Enceladus_Cassini_mosaic_global_100m_schenk2024.tif']}])
    print(f'enceladus-refinement.glb: {len(vertices)} vertices, {len(plates)} plates')
    mosaic, _ = checked(cache, 'Enceladus_Cassini_mosaic_global_100m_schenk2024.tif')
    enceladus_mosaic_pyramid(mosaic, ENCELADUS_SURFACE / 'mosaic')

    path, digest = checked(cache, 'rhea_512_p.tab')
    vertices, plates = read_plt(path, True)
    plates = outward(vertices, plates)
    write_glb(cache / 'rhea-refinement.glb', vertices, plates)
    surface_product(RHEA_SURFACE, 'rhea-weirich2025-spc-512-1', 'IAU_RHEA',
                    'https://sbnarchive.psi.edu/pds4/cassini/satellite-rhea.cassini.shape-models-maps/data/rhea_512_p.tab',
                    digest, len(plates), 'J.R. Weirich and R. Gaskell, PSI')
    print(f'rhea-refinement.glb: {len(vertices)} vertices, {len(plates)} plates')


if __name__ == '__main__':
    main()
