#!/usr/bin/env python3
"""Per-image Cassini ISS pointing corrections from the USGS Enceladus bundle adjustment.

Usage: python3 scripts/build-cassini-enceladus-pointing.py [USGS_KERNEL_DIR]
Requires SpiceyPy and NumPy, and the scene kernels in apps/viewer/.naif-cache
(the dev server fills it). USGS kernels are downloaded to USGS_KERNEL_DIR.

USGS's Enceladus_CISS_2019Shape_camera.bc holds bus attitude for 625 NAC/WAC
images. The bundle solved it with its own spacecraft SPKs (180628RU) and PCK
(cpck15Dec2017_2019Shape.tpc: W0 7.063, IAU rate, no libration). The scene uses
the 200128RU SPKs and the SSD 2025 PCK. To keep both models out of each other:

  1. In the USGS model, cast the boresight onto the reference ellipsoid: the
     bundle places that surface point at X in its body-fixed frame.
  2. Take X to be the same body-fixed point in the SSD frame. Both frames are
     tied to observed features; they differ by 0.07-0.13 deg at the 2008-2009
     flybys if both rotation models are taken literally.
  3. In the scene model, turn the bundle's camera attitude about its own
     position so the boresight reaches X from the scene's spacecraft position.
     The twist is the bundle's.

The output is a camera-frame rotation Q per product: the refined camera-to-
target rotation is the scene's nominal one times Q. Parallax across the frame
from the position difference is below 0.1 pixel. No image or reference map
enters the correction; the bundle's sigma0 is a fit residual, not accuracy.
"""

from hashlib import sha256
import json
from pathlib import Path
import re
import sys
import urllib.request

import numpy as np
import spiceypy as sp

ROOT = Path(__file__).resolve().parents[1]
CATALOGS = ROOT / 'apps/viewer/test-catalogs'
OUTPUT = ROOT / 'apps/viewer/src/lib/observation-archives/cassini-iss-enceladus-pointing.json'
USGS = 'https://asc-isisdata.s3.us-west-2.amazonaws.com/usgs_data/cassini/kernels/'
CK = ('ck/Enceladus_CISS_2019Shape_camera.bc', '13cf7c12160383338395a804f0da3677f8f1db53ab0e7604d5846cdf1a429f06')
PCK = ('pck/cpck15Dec2017_2019Shape.tpc', 'aabc2b07183ce9d18f25e5d89519e45a865da64f3b1f1a1d6807c0410c971bd7')
AXES = np.array([256.2, 251.4, 248.6])
# The viewer's camera frame is the NAIF instrument frame turned 180 deg about +Z.
MOUNT = np.diag([-1.0, -1.0, 1.0])


def fetch(directory, path, digest=None):
    local = directory / Path(path).name
    if not local.exists():
        urllib.request.urlretrieve(USGS + path, local)
    if digest and sha256(local.read_bytes()).hexdigest() != digest:
        raise ValueError(f'{local} differs from the pinned USGS kernel')
    return str(local)


def scene_kernel(entry):
    url = entry['url']
    return ROOT / 'apps/viewer/.naif-cache' / url[len('../naif/'):] if url.startswith('../naif/') else CATALOGS / url


def segments(ck):
    """(product id, mid-exposure ET, instrument frame) for each CK segment."""
    out = []
    handle = sp.dafopr(ck)
    sp.dafbfs(handle)
    while sp.daffna():
        dc, _ = sp.dafus(sp.dafgs(), 2, 6)
        name = sp.dafgn().strip()
        match = re.match(r'1_([NW])(\d{10})\.\d+$', name)
        if not match:
            raise ValueError(f'Unexpected segment name {name}')
        et = (sp.sct2e(-82, dc[0]) + sp.sct2e(-82, dc[1])) / 2
        out.append((f'co-iss-{match[1].lower()}{match[2]}', et, 'CASSINI_ISS_' + ('NAC' if match[1] == 'N' else 'WAC')))
    sp.dafcls(handle)
    # Later segments take precedence in SPICE; keep the last one per product.
    return list({product: (product, et, frame) for product, et, frame in out}.values())


def geometry(et, frame):
    """Instrument-to-body rotation and spacecraft position in IAU_ENCELADUS (LT+S)."""
    lt_dir, lt = sp.spkpos('ENCELADUS', et, 'J2000', 'LT', 'CASSINI')
    apparent, _ = sp.spkpos('ENCELADUS', et, 'J2000', 'LT+S', 'CASSINI')
    aberration = sp.axisar(np.cross(apparent, lt_dir), sp.vsep(apparent, lt_dir))
    body = sp.pxform('J2000', 'IAU_ENCELADUS', et - lt)
    return body @ aberration @ sp.pxform(frame, 'J2000', et), body @ -np.asarray(lt_dir)


def boresight_point(origin, attitude):
    d = attitude[:, 2]
    a, b, c = np.sum((d / AXES) ** 2), np.sum(d * origin / AXES ** 2), np.sum((origin / AXES) ** 2) - 1
    disc = b * b - a * c
    # Off-limb boresights aim at the ray's closest approach to the centre.
    t = (-b - np.sqrt(disc)) / a if disc > 0 else -np.dot(origin, d)
    return origin + t * d


def align(a, b):
    a, b = a / np.linalg.norm(a), b / np.linalg.norm(b)
    axis = np.cross(a, b)
    return sp.axisar(axis, sp.vsep(a, b)) if np.linalg.norm(axis) > 1e-15 else np.eye(3)


def quaternion(m):
    """[w, x, y, z] of an active rotation matrix, as @cosmolabe/core's mat3ToQuat."""
    w = np.sqrt(max(0.0, 1 + np.trace(m))) / 2
    x = np.copysign(np.sqrt(max(0.0, 1 + m[0, 0] - m[1, 1] - m[2, 2])) / 2, m[2, 1] - m[1, 2])
    y = np.copysign(np.sqrt(max(0.0, 1 - m[0, 0] + m[1, 1] - m[2, 2])) / 2, m[0, 2] - m[2, 0])
    z = np.copysign(np.sqrt(max(0.0, 1 - m[0, 0] - m[1, 1] + m[2, 2])) / 2, m[1, 0] - m[0, 1])
    q = np.array([w, x, y, z])
    return q / np.linalg.norm(q)


def main():
    directory = Path(sys.argv[1] if len(sys.argv) > 1 else ROOT / '.cache/usgs-cassini')
    directory.mkdir(parents=True, exist_ok=True)
    manifest = json.loads((CATALOGS / 'cassini-mission.kernels.json').read_text())['kernels']
    baseline = [str(scene_kernel(k)) for k in sorted(manifest, key=lambda k: k['order']) if k['residency'] == 'baseline']
    ck = fetch(directory, *CK)
    pck = fetch(directory, *PCK)
    for k in baseline:
        if k.endswith(('.tls', '.tsc')): sp.furnsh(k)
    products = segments(ck)
    sp.kclear()

    # Scene model: the manifest's kernels, in its order.
    ets = [et for _, et, _ in products]
    for k in sorted(manifest, key=lambda k: k['order']):
        if k['kind'] == 'CK' and not any(a <= et <= b for a, b in k.get('coverage', []) for et in ets):
            continue
        sp.furnsh(str(scene_kernel(k)))
    nominal = {p: geometry(et, frame) for p, et, frame in products}
    sp.kclear()

    # USGS model: the bundle's SPKs, PCK and CK over the scene's LSK, SCLK, FKs and planets.
    names = sorted(set(re.findall(rb'180628RU_SCPSE_\d+_\d+\.bsp', Path(ck).read_bytes())))
    for k in baseline:
        if not k.endswith('enceladus_ssd_250728_v2.tpc'): sp.furnsh(k)
    for name in names: sp.furnsh(fetch(directory, 'spk/' + name.decode()))
    sp.furnsh(pck)
    sp.furnsh(ck)
    coverage = sp.ckcov(ck, -82000, False, 'INTERVAL', 0.0, 'TDB')
    windows = [sp.wnfetd(coverage, i) for i in range(sp.wncard(coverage))]
    corrections, angles = {}, []
    for product, et, frame in products:
        if not any(a <= et <= b for a, b in windows):
            raise ValueError(f'{product}: the USGS CK does not cover its mid-exposure time')
        attitude, origin = geometry(et, frame)
        target = boresight_point(origin, attitude)
        attitude_nominal, origin_nominal = nominal[product]
        refined = align(target - origin, target - origin_nominal) @ attitude
        q = MOUNT.T @ attitude_nominal.T @ refined @ MOUNT
        angles.append(np.degrees(np.arccos(np.clip((np.trace(q) - 1) / 2, -1, 1))))
        corrections[product] = [round(float(v), 10) for v in quaternion(q)]
    sp.kclear()

    OUTPUT.write_text(json.dumps({
        'source': 'USGS Astrogeology Enceladus_CISS_2019Shape_camera.bc (jigsaw, 625 images, sigma0 0.216 px, 2019-09-05)',
        'url': USGS + CK[0],
        'pck': USGS + PCK[0],
        'generator': 'scripts/build-cassini-enceladus-pointing.py',
        'convention': 'Camera-frame rotation [w, x, y, z]: refined cameraToTarget = nominal cameraToTarget * q',
        'corrections': dict(sorted(corrections.items())),
    }, separators=(',', ':')) + '\n')
    print(f'{len(corrections)} products; correction median {np.median(angles):.4f} deg, max {np.max(angles):.4f} deg')


if __name__ == '__main__':
    main()
