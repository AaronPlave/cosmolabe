#!/usr/bin/env python3
"""Source manifest for USGS's bundle-adjusted Cassini ISS pointing at Enceladus.

Usage: ./scripts/fetch-usgs-enceladus-kernels.sh
       python3 scripts/build-usgs-enceladus-pointing.py
Requires SpiceyPy, and the scene's LSK and SCLK in apps/viewer/.naif-cache (the
dev server fills it).

Writes apps/viewer/test-catalogs/kernels/usgs-enceladus/enceladus-2019-pointing.json:
every kernel's decoded size, SHA-256, upstream URL and, for the CK and SPKs, the
ET windows it covers. The viewer reads this list, fetches only the kernels an
acquisition needs, and solves the pose in its scoped geometry worker from the
original USGS files (apps/viewer/src/lib/observation-archives/cassini-iss.ts).
Nothing here computes a pose.

USGS's Enceladus_CISS_2019Shape_camera.bc holds bus attitude for 625 NAC/WAC
images. The bundle solved it with its own spacecraft SPKs (180628RU) and PCK
(cpck15Dec2017_2019Shape.tpc: W0 7.063, IAU rate, no libration), so those are
loaded together, in place of the scene's PCKs and over its other baseline
kernels, never mixed into the scene's own pointing.
"""

from gzip import decompress
from hashlib import sha256
import json
from pathlib import Path
import re
import tempfile

import spiceypy as sp

ROOT = Path(__file__).resolve().parents[1]
DIRECTORY = ROOT / 'apps/viewer/test-catalogs/kernels/usgs-enceladus'
OUTPUT = DIRECTORY / 'enceladus-2019-pointing.json'
FETCH = ROOT / 'scripts/fetch-usgs-enceladus-kernels.sh'
SCENE = ROOT / 'apps/viewer/test-catalogs/cassini-mission.kernels.json'
# One window per flyby: the CK's per-image segments are milliseconds long.
MERGE_GAP_S = 86400


def scene_kernel(kind):
    entry = next(k for k in json.loads(SCENE.read_text())['kernels'] if k['kind'] == kind)
    return str(ROOT / 'apps/viewer/.naif-cache' / entry['url'][len('../naif/'):])


def windows(cell, gap=0.0):
    out = []
    for i in range(sp.wncard(cell)):
        start, end = sp.wnfetd(cell, i)
        if out and start - out[-1][1] <= gap:
            out[-1][1] = max(out[-1][1], end)
        else:
            out.append([start, end])
    return [[round(a, 3), round(b, 3)] for a, b in out]


def main():
    script = FETCH.read_text()
    digests = {name: digest for digest, name in re.findall(r'^([0-9a-f]{64})  (\S+)$', script, re.M)}
    pinned = {path: digests[Path(path).name] for path in re.findall(r'^  "\$USGS/(\S+)"$', script, re.M)}
    sp.furnsh(scene_kernel('LSK'))
    sp.furnsh(scene_kernel('SCLK'))
    kernels = []
    with tempfile.TemporaryDirectory() as scratch:
        for path, digest in pinned.items():
            name = Path(path).name
            local = DIRECTORY / (name if name.endswith('.tpc') else name + '.gz')
            data = local.read_bytes()
            if not name.endswith('.tpc'):
                data = decompress(data)
            if sha256(data).hexdigest() != digest:
                raise ValueError(f'{local} differs from the pinned USGS kernel')
            entry = {'name': name, 'url': local.name, 'kind': {'bc': 'CK', 'bsp': 'SPK', 'tpc': 'PCK'}[name.rsplit('.', 1)[1]],
                     'bytes': len(data), 'sha256': digest,
                     'sourceUrl': 'https://asc-isisdata.s3.us-west-2.amazonaws.com/usgs_data/cassini/kernels/' + path}
            if entry['kind'] != 'PCK':
                decoded = Path(scratch) / name
                decoded.write_bytes(data)
                if entry['kind'] == 'CK':
                    entry['coverage'] = windows(sp.ckcov(str(decoded), -82000, False, 'INTERVAL', 0.0, 'TDB'), MERGE_GAP_S)
                else:
                    entry['coverage'] = windows(sp.spkcov(str(decoded), -82))
            kernels.append(entry)
    OUTPUT.write_text(json.dumps({
        'schema': 'cosmolabe.refined-pointing/1',
        'name': 'USGS 2019 Enceladus control network',
        'source': 'USGS Astrogeology ISIS jigsaw bundle adjustment of 625 Cassini ISS images (2019-09-05; '
                  'sigma0 0.216 px is a fit residual, not an accuracy).',
        'generator': 'scripts/build-usgs-enceladus-pointing.py',
        'target': 'ENCELADUS',
        'frame': 'IAU_ENCELADUS',
        'observer': 'CASSINI',
        'attitudeStructureId': -82000,
        'replacesSceneKinds': ['PCK'],
        'frameTie': 'The 2019 network body frame is taken as the scene body frame. Both are tied to observed '
                    'features; taken literally, their rotation models differ by 0.07-0.41 degrees.',
        'kernels': kernels,
    }, indent=1) + '\n')
    print(f'{OUTPUT.relative_to(ROOT)}: {len(kernels)} kernels')


if __name__ == '__main__':
    main()
