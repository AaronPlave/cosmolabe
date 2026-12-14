#!/usr/bin/env python3
"""Build Cassini Full Mission displacement PNGs from the pinned elevation GeoTIFFs.

Usage: python3 scripts/build-cassini-moon-relief.py ENCELADUS.tif RHEA.tif
Requires NumPy, Pillow and SciPy. Source links and datum are in the texture inventory.
"""

from hashlib import sha256
from pathlib import Path
import sys

import numpy as np
from PIL import Image
from scipy.ndimage import map_coordinates


def build(source, output, digest, axes, origin, spacing, map_radius, bias, scale, absolute_radius):
    if sha256(source.read_bytes()).hexdigest() != digest:
        raise ValueError(f"{source} differs from the archived input")
    grid = np.asarray(Image.open(source))
    # Globe vertices use parametric coordinates, while both source grids use
    # planetocentric latitude and east longitude. Convert before sampling.
    width, height = 1024, 512
    u, v = np.meshgrid((np.arange(width) + 0.5) / width, (np.arange(height) + 0.5) / height)
    lon = 2 * np.pi * (u - 0.5)
    lat = np.pi * (0.5 - v)
    a, b, c = axes
    ellipsoid = np.array([a * np.cos(lat) * np.cos(lon), b * np.cos(lat) * np.sin(lon), c * np.sin(lat)])
    radius = np.linalg.norm(ellipsoid, axis=0)
    lon = np.arctan2(ellipsoid[1], ellipsoid[0])
    lat = np.arctan2(ellipsoid[2], np.hypot(ellipsoid[0], ellipsoid[1]))
    # The source rasters are centred at 180° east. The origin in the TIFF is
    # the outside pixel corner, while interpolation uses pixel centres.
    x = ((lon % (2 * np.pi) - np.pi) * map_radius - origin[0]) / spacing - 0.5
    y = (origin[1] - lat * map_radius) / spacing - 0.5
    valid = grid > -1e30
    weight = map_coordinates(valid.astype(np.float32), [y, x], order=1, mode='nearest')
    value = map_coordinates(np.where(valid, grid, 0), [y, x], order=1, mode='nearest')
    value = np.divide(value, weight, out=np.zeros_like(value), where=weight > 0)
    height_km = np.where(weight > 0, value / 1000 - radius if absolute_radius else value, 0)
    # The renderer displaces along sphere normals before applying the axes.
    local_km = height_km * max(axes) / radius
    if local_km.min() < bias or local_km.max() > bias + scale:
        raise ValueError(f"{source} exceeds the catalog displacement encoding")
    encoded = np.rint(255 * (local_km - bias) / scale).astype(np.uint8)
    Image.fromarray(encoded).save(output, optimize=True)
    print(f"{output.name}: {local_km.min():.3f} to {local_km.max():.3f} km before encoding")


if __name__ == '__main__':
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    textures = Path(__file__).resolve().parents[1] / 'apps/viewer/test-catalogs/textures'
    build(Path(sys.argv[1]), textures / 'cassini-enceladus-relief.png',
          '7c08c46238cde6528c9143f0c667d42cd3bc6ac60c572595a7e6cad2d6775f91',
          (256.2, 251.4, 248.6), (-805000, 402600), 200, 256200, -3, 6, False)
    build(Path(sys.argv[2]), textures / 'cassini-rhea-relief.png',
          'a4d49eb12bfe5c0d97513d3d4692c78c7b5dd7179f8c2097203a37a4834bb51d',
          (765.0, 763.1, 762.4), (-2398605.9910158, 1199302.9955079), 2153.874190046, 763500, -9, 17, True)
