#!/usr/bin/env python3
"""Build the shared Enceladus and Rhea textures from pinned GeoTIFFs (#453, #456).

Usage: python3 scripts/build-saturn-moon-textures.py ENCELADUS_DEM.tif RHEA_RADIUS.tif ENCELADUS_MOSAIC.tif \
         RHEA_ALBEDO.tif [ENCELADUS_SPC.bds]
Requires NumPy, Pillow and SciPy. Source links and datum are in the texture inventory.
With the SSD SPC DSK (and SpiceyPy), also re-measures the Enceladus frame tie.

Globe maps (base catalogs, IAU rotation) use the Globe's parametric latitude, -180 deg at the left
edge, and no Enceladus tie. DSK maps (Full Mission) use planetocentric latitude, 0 deg E at the left
edge, and the Enceladus tie into the SSD frame the scene and the SSD SPC DSK share.
"""

from hashlib import sha256
from pathlib import Path
import sys

import numpy as np
from PIL import Image
from scipy.ndimage import gaussian_filter, map_coordinates

# The scene orients Enceladus with the SSD 2025 PCK. The Schenk and McKinnon
# grid uses IAU 2009 longitudes, 0.33-0.87 degrees from SSD over the mission.
# High-pass correlation of that grid with the SSD SPC shape, which shares the
# SSD frame, gives a fixed tie: Schenk longitude = SSD longitude + 0.72 degrees.
# Regional estimates span 0.46-0.86 degrees. No image or pointing enters it.
ENCELADUS_TIE_DEG = 0.72


def catalog_grid(source, digest, axes, origin, spacing, map_radius, width, height, tie_deg=0.0, dsk=False):
    """Source pixel coordinates for each texel of a Globe (parametric) or DSK (planetocentric) texture."""
    if sha256(source.read_bytes()).hexdigest() != digest:
        raise ValueError(f"{source} differs from the archived input")
    u, v = np.meshgrid((np.arange(width) + 0.5) / width, (np.arange(height) + 0.5) / height)
    lat = np.pi * (0.5 - v)
    a, b, c = axes
    if dsk:
        # DskBaseMap samples planetocentric latitude with 0 deg E at the left edge.
        lon = 2 * np.pi * u
        radius = 1 / np.sqrt((np.cos(lat) * np.cos(lon) / a) ** 2 + (np.cos(lat) * np.sin(lon) / b) ** 2
                             + (np.sin(lat) / c) ** 2)
    else:
        # Globe vertices use parametric coordinates, while the source grids use
        # planetocentric latitude and east longitude. Convert before sampling.
        lon = 2 * np.pi * (u - 0.5)
        ellipsoid = np.array([a * np.cos(lat) * np.cos(lon), b * np.cos(lat) * np.sin(lon), c * np.sin(lat)])
        radius = np.linalg.norm(ellipsoid, axis=0)
        lon = np.arctan2(ellipsoid[1], ellipsoid[0])
        lat = np.arctan2(ellipsoid[2], np.hypot(ellipsoid[0], ellipsoid[1]))
    lon = lon + np.deg2rad(tie_deg)
    # The source rasters are centred at 180° east. The origin in the TIFF is
    # the outside pixel corner, while interpolation uses pixel centres.
    x = ((lon % (2 * np.pi) - np.pi) * map_radius - origin[0]) / spacing - 0.5
    y = (origin[1] - lat * map_radius) / spacing - 0.5
    return np.asarray(Image.open(source)), x, y, radius


def build(source, output, digest, axes, origin, spacing, map_radius, bias, scale, absolute_radius, tie_deg=0.0):
    grid, x, y, radius = catalog_grid(source, digest, axes, origin, spacing, map_radius, 1024, 512, tie_deg)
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


def build_mosaic(source, output, digest, axes, origin, spacing, map_radius, tie_deg, dsk=False,
                 size=(4096, 2048), sigma=1.6):
    """Grey basemap: area-averaged to the texture's texel (~390 m for Enceladus), then stretched to 8 bits."""
    grid, x, y, _ = catalog_grid(source, digest, axes, origin, spacing, map_radius, *size, tie_deg, dsk)
    valid = grid > -1e30
    # Only the pole rows lack data (0.03% of the grid); fill them with the mean.
    if valid.mean() < 0.999:
        raise ValueError(f"{source} has gaps beyond the pole rows")
    smooth = np.where(valid, grid, grid[valid].mean()).astype(np.float32)
    if sigma:
        smooth = gaussian_filter(smooth, sigma, mode='wrap')
    value = map_coordinates(smooth, [y, x], order=1, mode='nearest')
    lo, hi = np.percentile(value, [0.1, 99.9])
    encoded = np.rint(np.clip((value - lo) / (hi - lo), 0, 1) * 255).astype(np.uint8)
    Image.fromarray(encoded).save(output, quality=85, optimize=True)
    print(f"{output.name}: stretched {lo:.4f} to {hi:.4f}")


def measure_enceladus_tie(dem_path, dsk_path):
    """Longitude shift that best aligns the SPC and Schenk relief at 0.25 degrees."""
    import spiceypy as sp
    from scipy.interpolate import griddata
    handle = sp.dasopr(str(dsk_path))
    dla = sp.dlabfs(handle)
    vertices = np.array(sp.dskv02(handle, dla, 1, sp.dskz02(handle, dla)[0]))
    sp.dascls(handle)
    axes = np.array([256.2, 251.4, 248.6])
    r = np.linalg.norm(vertices, axis=1)
    lat, lon = np.degrees(np.arcsin(vertices[:, 2] / r)), np.degrees(np.arctan2(vertices[:, 1], vertices[:, 0]))
    height = r - 1 / np.linalg.norm(vertices / r[:, None] / axes, axis=1)
    grid_lon, grid_lat = np.meshgrid(np.arange(-180, 180, .25) + .125, np.arange(-70, 70, .25) + .125)
    spc = griddata(np.r_[np.c_[lon, lat], np.c_[lon + 360, lat], np.c_[lon - 360, lat]], np.tile(height, 3),
                   (grid_lon, grid_lat), method='linear')
    dem = np.asarray(Image.open(dem_path)).astype(float)
    valid = dem > -100
    weight = gaussian_filter(valid.astype(float), 5)
    smooth = gaussian_filter(np.where(valid, dem, 0), 5) / np.maximum(weight, 1e-6)
    high = lambda a: a - gaussian_filter(a, 8, mode='wrap')
    a = high(spc)
    scores = []
    for tie in np.arange(0, 1.5, .02):
        x = ((grid_lon + tie) % 360 - 180) * np.pi / 180 * 256200 / 200 + 805000 / 200 - .5
        y = (402600 - np.radians(grid_lat) * 256200) / 200 - .5
        b = high(map_coordinates(smooth, [y, x], order=1, mode='nearest'))
        keep = np.isfinite(a) & (map_coordinates(weight, [y, x], order=1) > .9)
        scores.append((np.corrcoef(a[keep], b[keep])[0, 1], tie))
    return max(scores)[1]


if __name__ == '__main__':
    if len(sys.argv) not in (5, 6):
        raise SystemExit(__doc__)
    if len(sys.argv) == 6:
        tie = measure_enceladus_tie(Path(sys.argv[1]), Path(sys.argv[5]))
        print(f"Measured Enceladus tie {tie:.2f} degrees")
        if abs(tie - ENCELADUS_TIE_DEG) > .05:
            raise SystemExit('The measured tie differs from ENCELADUS_TIE_DEG')
    textures = Path(__file__).resolve().parents[1] / 'apps/viewer/test-catalogs/textures'
    enceladus = ((256.2, 251.4, 248.6), (-805000, 402600), 200, 256200)
    rhea = ((765.0, 763.1, 762.4), (-2398605.9910158, 1199302.9955079), 2153.874190046, 763500)
    mosaic = ((256.2, 251.4, 248.6), (-804900, 402500), 100, 256200)
    dem_digest = '7c08c46238cde6528c9143f0c667d42cd3bc6ac60c572595a7e6cad2d6775f91'
    mosaic_digest = '1738c5cf8e856c7ae262d858261af0fbb32503a68a524884d36194afb23afcc5'
    # Base catalogs: IAU rotation, so the Schenk products need no tie.
    build(Path(sys.argv[1]), textures / 'enceladus-relief-iau.png', dem_digest, *enceladus, -3, 6, False)
    build(Path(sys.argv[2]), textures / 'rhea-relief.png',
          'a4d49eb12bfe5c0d97513d3d4692c78c7b5dd7179f8c2097203a37a4834bb51d', *rhea, -9, 17, True)
    build_mosaic(Path(sys.argv[3]), textures / 'enceladus-schenk-iau.jpg', mosaic_digest, *mosaic, 0)
    # Full Mission DSK base maps. Both Schenk products share one control network, so the
    # mosaic takes the relief's SSD tie. The Rhea SPC albedo shares its shape's IAU_RHEA frame.
    build_mosaic(Path(sys.argv[3]), textures / 'enceladus-schenk-ssd.jpg', mosaic_digest, *mosaic,
                 ENCELADUS_TIE_DEG, True)
    build_mosaic(Path(sys.argv[4]), textures / 'rhea-spc-albedo.jpg',
                 'f28f37b666d7605a179ee82d8d138cc829bb57a46add484ed423c8fc9cded123', *rhea, 0, True,
                 (2048, 1024), 0)
