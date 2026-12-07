#!/usr/bin/env python3
"""Pack the two registered Bennu rasters as north-origin geographic XYZ tiles."""
import argparse
import math
from pathlib import Path

from osgeo import gdal
import numpy as np

SIZE = 256
RADIUS_METRES = 250
PROJECTION_HALF_WIDTH = math.pi * RADIUS_METRES
TIFF_WEBP = gdal.GetDriverByName("WEBP")
MEMORY = gdal.GetDriverByName("MEM")


def pack(source: Path, output: Path, max_level: int):
    print(source.name, flush=True)
    for level in range(max_level + 1):
        columns, rows = 2 ** (level + 1), 2 ** level
        # Both products use positive-east, north-up equirectangular coordinates
        # centred at 180°E. Use the source projection and crop its extra rows.
        # Shift the two 180° halves when writing to standard geographic XYZ.
        image = gdal.Warp(
            "", str(source), format="VRT",
            outputBounds=(-PROJECTION_HALF_WIDTH, -PROJECTION_HALF_WIDTH / 2,
                          PROJECTION_HALF_WIDTH, PROJECTION_HALF_WIDTH / 2),
            width=columns * SIZE, height=rows * SIZE,
            resampleAlg="near" if level == max_level else "average", dstAlpha=True,
        )
        tile = MEMORY.Create("", SIZE, SIZE, 4, gdal.GDT_Byte)
        for band, meaning in enumerate((gdal.GCI_RedBand, gdal.GCI_GreenBand, gdal.GCI_BlueBand, gdal.GCI_AlphaBand), 1):
            tile.GetRasterBand(band).SetColorInterpretation(meaning)
        covered = weight = 0
        for x in range(columns):
            (output / str(level) / str(x)).mkdir(parents=True, exist_ok=True)
            input_x = ((x + columns // 2) % columns) * SIZE
            for y in range(rows):
                gray, alpha = image.ReadAsArray(input_x, y * SIZE, SIZE, SIZE)
                for band in range(1, 4):
                    tile.GetRasterBand(band).WriteArray(gray)
                tile.GetRasterBand(4).WriteArray(alpha)
                TIFF_WEBP.CreateCopy(str(output / str(level) / str(x) / f"{y}.webp"),
                                     tile, options=["QUALITY=85", "METHOD=3"])
                if level == max_level:
                    latitude = math.pi * (0.5 - (y * SIZE + np.arange(SIZE) + 0.5) / (rows * SIZE))
                    row_weights = np.cos(latitude)
                    covered += np.dot(np.count_nonzero(alpha, axis=1), row_weights)
                    weight += SIZE * np.sum(row_weights)
        print(f"  z={level}, {columns * rows} tiles, {2 * PROJECTION_HALF_WIDTH / (columns * SIZE):.4f} m/px",
              f", area coverage={covered / weight:.4%}" if weight else "", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cache", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--max-level", type=int, choices=range(7), default=6)
    args = parser.parse_args()
    gdal.UseExceptions()
    gdal.SetConfigOption("GDAL_PAM_ENABLED", "NO")
    gdal.SetCacheMax(128 * 1024 * 1024)
    for filename, layer in (
        ("bennu-map.tif", "albedo"),
        ("Bennu_global_FB34_FB56_ShapeV28_GndControl_MinnaertPhase30_PAN_8bit.tif", "photo"),
    ):
        pack(args.cache / filename, args.output / layer, args.max_level)


if __name__ == "__main__":
    main()
