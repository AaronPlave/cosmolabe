#!/usr/bin/env python3
"""Build the shared Saturnian moon shape kernels, refinement inputs and Enceladus imagery pyramid (#456).

Usage: python3 scripts/build-saturn-moon-surfaces.py CACHE [--skip-refinement]

CACHE holds the pinned sources below (scripts/fetch-saturn-moon-surfaces.sh downloads them).
Requires NumPy, SciPy, Pillow and SpiceyPy. Outputs:

  kernels/saturn-moon-shapes/   the annual-meta-kernel Enceladus DSK (gzipped) and SSD PCK, unmodified,
                                and DSKs written from the Rhea and Hyperion plate models
  textures/hyperion-itzimcool.jpg
                                the CelestiaContent Hyperion map carried onto the Thomas plates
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
    'enceladus_ssd_250728_v2.tpc': '21577baf51ef428b77eeda488c03ca6df90fa764da8c6ba7d3ca7a4d879e6c04',
    'cas_enceladus_ssd_spc_0128icq_v2.bds': 'e6c828757ecdc364ee267e4ff07c08ede8caed6d2257fe614107d4a5c43f85ba',
    'cas_enceladus_ssd_spc_1024icq_v2.bds': '3f7972b000d21fa272ebaf3a7949709e312c191adc4051852b1285aee33b875b',
    'rhea_128_p.tab': 'c01aaab5c85124e0c7e9a6c59163f9c4b644dbc4deb009fedfeea8799e1cbc52',
    'rhea_512_p.tab': 'd53f113ba53696ca12193f586fa57daf847eb4cf7f1ff44cd227fa00cb6b8227',
    'hyperion_30k_plt.tab': 'cf90156a297d3078375583a99c2367bfe265bc5175710772e173544a25c37002',
    'Enceladus_Cassini_mosaic_global_100m_schenk2024.tif': '1738c5cf8e856c7ae262d858261af0fbb32503a68a524884d36194afb23afcc5',
    # CelestiaContent 85134337: the Thomas (2018) plates with texture coordinates (CC0), and
    # ItzImcool's Hyperion map from Cassini images (CC BY 4.0).
    'hyperion.cmod': '60265117c78f3880f4054a3b9a44f56983bc54120c567a9ed36cef48feeaa2c8',
    'hyperion.jpg': 'b32fa8f4f98a1989f55ab3971d153adf2e3eb25d459969f550aefa310143c207',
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


def read_cmod(path):
    """Positions, texture coordinates and triangles of a single-mesh binary Celestia cmod."""
    data = path.read_bytes()
    if not data.startswith(b'#celmodel_binary'):
        raise ValueError(f'{path} is not a binary cmod')
    at = 16
    u16 = lambda: struct.unpack_from('<H', data, at)[0]
    value_sizes = {1: 4, 2: 8, 3: 12, 4: 16, 6: 4, 7: 12}

    def skip_value():
        nonlocal at
        kind = u16()
        at += 2
        at += 2 + u16() if kind == 5 else value_sizes.get(kind, 0)

    while u16() == 1001:  # materials
        at += 2
        while (token := u16()) != 1002:
            at += 2
            if token == 1007:
                at += 2  # texture semantic
            skip_value()
        at += 2
    if u16() != 1009 or struct.unpack_from('<H', data, at + 2)[0] != 1011:
        raise ValueError(f'{path} has no mesh')
    at += 4
    layout, stride = {}, 0
    while (semantic := u16()) != 1012:
        fmt = struct.unpack_from('<H', data, at + 2)[0]
        layout[semantic] = (stride, fmt)
        stride += (4, 8, 12, 16, 4)[fmt]
        at += 4
    at += 2
    if u16() != 1013:
        raise ValueError(f'{path} has no vertices')
    count = struct.unpack_from('<I', data, at + 2)[0]
    at += 6
    raw = np.frombuffer(data, np.uint8, count * stride, at).reshape(count, stride)
    at += count * stride
    field = lambda semantic, width: raw[:, layout[semantic][0]:layout[semantic][0] + 4 * width].copy().view('<f4')
    positions, uv = field(0, 3).astype(float), field(5, 2).astype(float)
    triangles = []
    while (kind := u16()) != 1010:
        n = struct.unpack_from('<I', data, at + 6)[0]
        index = np.frombuffer(data, '<u4', n, at + 10).astype(np.int64)
        at += 10 + 4 * n
        if kind != 0:
            raise ValueError(f'{path}: only triangle lists are supported')
        triangles.append(index.reshape(-1, 3))
    return positions, uv, np.concatenate(triangles)


def hyperion_map(cache, dsk, output, width=2048):
    """Carry the Celestia Hyperion map onto a DSK base map through the shared Thomas plates.

    The cmod's vertices are the Thomas vertices (axis order differs). Each base map texel takes
    the texture coordinate of the outermost plate along its planetocentric direction. The
    artist's map is not a controlled mosaic; this only moves it onto the plates it was painted on.
    """
    import spiceypy as sp
    from scipy.spatial import cKDTree
    model, _ = checked(cache, 'hyperion.cmod')
    texture, _ = checked(cache, 'hyperion.jpg')
    positions, uv, triangles = read_cmod(model)
    vertices, plates = read_plt(cache / 'hyperion_30k_plt.tab', False)
    tree = cKDTree(vertices)
    best = None
    for perm in ((0, 1, 2), (0, 2, 1), (1, 0, 2), (1, 2, 0), (2, 0, 1), (2, 1, 0)):
        for sign in np.array(np.meshgrid([1, -1], [1, -1], [1, -1])).T.reshape(-1, 3):
            distance, match = tree.query(positions[:, perm] * sign)
            if best is None or distance.max() < best[0]:
                best = distance.max(), match, perm, sign
    if best[0] > 1e-3:
        raise ValueError(f'The cmod vertices are not the Thomas vertices ({best[0]:.4f} km)')
    match = best[1]
    print(f'hyperion.cmod: axes {best[2]} signs {best[3]} match the Thomas vertices within {best[0] * 1e6:.0f} mm')
    corner_uv = {}
    for tri in triangles:
        corner_uv[tuple(sorted(match[tri]))] = {match[v]: uv[v] for v in tri}
    missing = sum(tuple(sorted(p)) not in corner_uv for p in plates)
    if missing:
        raise ValueError(f'{missing} Thomas plates have no cmod triangle')
    image = np.asarray(Image.open(texture).convert('RGB'), dtype=np.float32)
    th, tw = image.shape[:2]
    height = width // 2
    lon = 2 * np.pi * (np.arange(width) + 0.5) / width
    lat = np.pi * (0.5 - (np.arange(height) + 0.5) / height)
    lon, lat = np.meshgrid(lon, lat)
    direction = np.stack([np.cos(lat) * np.cos(lon), np.cos(lat) * np.sin(lon), np.sin(lat)], -1).reshape(-1, 3)
    handle = sp.dasopr(str(dsk))
    dla = sp.dlabfs(handle)
    # Outermost intercept: a ray from outside toward the centre.
    hits = [sp.dskx02(handle, dla, 400 * d, -d) for d in direction]
    sp.dascls(handle)
    plate = np.array([h[0] for h in hits]) - 1
    point = np.array([h[1] for h in hits])
    corners = plates[plate]
    a, b, c = (vertices[corners[:, k]] for k in range(3))
    v0, v1, v2 = b - a, c - a, point - a
    dot = lambda x, y: (x * y).sum(1)
    d00, d01, d11, d20, d21 = dot(v0, v0), dot(v0, v1), dot(v1, v1), dot(v2, v0), dot(v2, v1)
    denominator = d00 * d11 - d01 * d01
    wb = (d11 * d20 - d01 * d21) / denominator
    wc = (d00 * d21 - d01 * d20) / denominator
    lookup = [corner_uv[tuple(sorted(p))] for p in corners]
    texel = np.array([(1 - u - v) * k[p[0]] + u * k[p[1]] + v * k[p[2]] for u, v, k, p in zip(wb, wc, lookup, corners)])
    x, y = (texel[:, 0] % 1) * tw - 0.5, (1 - texel[:, 1] % 1) * th - 0.5
    out = np.stack([map_coordinates(image[..., k], [y, x], order=1, mode='grid-wrap') for k in range(3)], -1)
    Image.fromarray(np.rint(out.reshape(height, width, 3)).clip(0, 255).astype(np.uint8)).save(
        output, quality=88, optimize=True)
    print(f'{output.name}: {width}x{height} from the Celestia map')


def main():
    if len(sys.argv) < 2:
        raise SystemExit(__doc__)
    cache = Path(sys.argv[1])
    refinement = '--skip-refinement' not in sys.argv
    KERNELS.mkdir(parents=True, exist_ok=True)

    # Enceladus: the archive's own DSK, byte for byte.
    path, _ = checked(cache, 'cas_enceladus_ssd_spc_0128icq_v2.bds')
    gzip_copy(path, KERNELS / f'{path.name}.gz')
    # and the SSD PCK whose IAU_ENCELADUS the DSK, tiles and mosaic are in; every catalog loads it
    # after pck00010 or pck00011, as its comments require.
    path, _ = checked(cache, 'enceladus_ssd_250728_v2.tpc')
    (KERNELS / path.name).write_bytes(path.read_bytes())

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
    hyperion_map(cache, dsk, CATALOGS / 'textures/hyperion-itzimcool.jpg')

    if not refinement:
        return

    path, digest = checked(cache, 'cas_enceladus_ssd_spc_1024icq_v2.bds')
    vertices, plates, descriptor = read_dsk(path)
    if descriptor.center != 602:
        raise ValueError(f'{path} is not an Enceladus DSK')
    write_glb(cache / 'enceladus-refinement.glb', vertices, plates)
    surface_product(ENCELADUS_SURFACE, 'enceladus-ssd-spc-1024icq-v2-2', 'IAU_ENCELADUS',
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
    surface_product(RHEA_SURFACE, 'rhea-weirich2025-spc-512-2', 'IAU_RHEA',
                    'https://sbnarchive.psi.edu/pds4/cassini/satellite-rhea.cassini.shape-models-maps/data/rhea_512_p.tab',
                    digest, len(plates), 'J.R. Weirich and R. Gaskell, PSI')
    print(f'rhea-refinement.glb: {len(vertices)} vertices, {len(plates)} plates')


if __name__ == '__main__':
    main()
