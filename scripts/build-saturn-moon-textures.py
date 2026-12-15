#!/usr/bin/env python3
"""Build the shared Enceladus and Rhea DSK base maps from pinned GeoTIFFs (#453, #456).

Usage: python3 scripts/build-saturn-moon-textures.py ENCELADUS_MOSAIC.tif RHEA_ALBEDO.tif \
         [ENCELADUS_DEM.tif ENCELADUS_SPC.bds]
Requires NumPy, Pillow and SciPy. Source links are in the texture inventory.
With the Schenk DEM and the SSD SPC DSK (and SpiceyPy), also re-measures the Enceladus frame tie.

Maps use planetocentric latitude, 0 deg E at the left edge (DskBaseMap). Enceladus is tied into
the SSD frame every catalog orients it with; Rhea's SPC albedo shares its shape's IAU_RHEA frame.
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


def catalog_grid(source, digest, origin, spacing, map_radius, width, height, tie_deg=0.0):
    """Source pixel coordinates for each texel of a planetocentric DSK base map."""
    if sha256(source.read_bytes()).hexdigest() != digest:
        raise ValueError(f"{source} differs from the archived input")
    u, v = np.meshgrid((np.arange(width) + 0.5) / width, (np.arange(height) + 0.5) / height)
    lat = np.pi * (0.5 - v)
    lon = 2 * np.pi * u + np.deg2rad(tie_deg)
    # The source rasters are centred at 180° east. The origin in the TIFF is
    # the outside pixel corner, while interpolation uses pixel centres.
    x = ((lon % (2 * np.pi) - np.pi) * map_radius - origin[0]) / spacing - 0.5
    y = (origin[1] - lat * map_radius) / spacing - 0.5
    return np.asarray(Image.open(source)), x, y


def build_mosaic(source, output, digest, origin, spacing, map_radius, tie_deg, size=(4096, 2048), sigma=1.6):
    """Grey basemap: area-averaged to the texture's texel (~390 m for Enceladus), then stretched to 8 bits."""
    grid, x, y = catalog_grid(source, digest, origin, spacing, map_radius, *size, tie_deg)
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
    if len(sys.argv) not in (3, 5):
        raise SystemExit(__doc__)
    if len(sys.argv) == 5:
        tie = measure_enceladus_tie(Path(sys.argv[3]), Path(sys.argv[4]))
        print(f"Measured Enceladus tie {tie:.2f} degrees")
        if abs(tie - ENCELADUS_TIE_DEG) > .05:
            raise SystemExit('The measured tie differs from ENCELADUS_TIE_DEG')
    textures = Path(__file__).resolve().parents[1] / 'apps/viewer/test-catalogs/textures'
    # Both Schenk products share one control network, so the mosaic takes the DEM's SSD tie.
    build_mosaic(Path(sys.argv[1]), textures / 'enceladus-schenk-ssd.jpg',
                 '1738c5cf8e856c7ae262d858261af0fbb32503a68a524884d36194afb23afcc5',
                 (-804900, 402500), 100, 256200, ENCELADUS_TIE_DEG)
    build_mosaic(Path(sys.argv[2]), textures / 'rhea-spc-albedo.jpg',
                 'f28f37b666d7605a179ee82d8d138cc829bb57a46add484ed423c8fc9cded123',
                 (-2398605.9910158, 1199302.9955079), 2153.874190046, 763500, 0, (2048, 1024), 0)
