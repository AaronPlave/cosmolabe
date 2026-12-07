#!/usr/bin/env python3
"""Pack the two registered Bennu rasters as north-origin geographic XYZ tiles."""
import argparse
import hashlib
import json
import math
import subprocess
import sys
import tempfile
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


def pack_cube(cache: Path, output: Path, level: int, workers: int, tile_size: int):
    script = Path(__file__).parent / 'terrain/cube_imagery.py'
    inventory = json.loads((Path(__file__).parent / 'data-hosting/sources/bennu-surface.json').read_text())
    filenames = {
        'albedo': 'bennu-map.tif',
        'photo': 'Bennu_global_FB34_FB56_ShapeV28_GndControl_MinnaertPhase30_PAN_8bit.tif',
    }
    with tempfile.TemporaryDirectory(prefix='bennu-overviews-') as temp:
        for entry in inventory['rasters']:
            layer = entry['id']
            original = cache / filenames[layer]
            with original.open('rb') as stream:
                digest = hashlib.file_digest(stream, 'sha256').hexdigest()
            if digest != entry['sha256']:
                raise ValueError(f'{original}: SHA-256 does not match the pinned raster')
            prepared = Path(temp) / f'{layer}.tif'
            raster = gdal.Translate(str(prepared), str(original), creationOptions=['TILED=YES', 'COMPRESS=LZW'])
            raster.BuildOverviews('AVERAGE', [2, 4, 8, 16, 32, 64])
            raster = None
            destination = output / f'bennu-cube-{layer}'
            subprocess.run([sys.executable, str(script), 'raster', '--source', str(prepared), '--out', str(destination),
                            '--radius-km', '0.25', '--body', 'Bennu', '--frame', inventory['frame'],
                            '--webp', '--keep-empty', '--tile-size', str(tile_size), '--gutter', '4', '--supersample', '1',
                            '--workers', str(workers), '--global-level', str(level)], check=True)
            manifest_path = destination / 'imagery.json'
            manifest = json.loads(manifest_path.read_text())
            manifest['source'].update(id=f'bennu-{layer}', url=entry['source'], sha256=digest,
                                      attribution='NASA / OSIRIS-REx OCAMS team')
            manifest['generator']['command'] = f'pack-bennu-imagery.py CACHE OUTPUT --cube --max-level {level} --tile-size {tile_size}'
            manifest_path.write_text(json.dumps(manifest, separators=(',', ':')) + '\n')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cache", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--max-level", type=int, choices=range(7))
    parser.add_argument("--cube", action="store_true", help="Build guttered cube pages directly from the source rasters")
    parser.add_argument("--tile-size", type=int, choices=(256, 512), default=256, help="Cube page width before gutters")
    parser.add_argument("--workers", type=int, default=4, help="Parallel cube page builders")
    args = parser.parse_args()
    gdal.UseExceptions()
    gdal.SetConfigOption("GDAL_PAM_ENABLED", "NO")
    gdal.SetCacheMax(128 * 1024 * 1024)
    if args.cube:
        pack_cube(args.cache, args.output, 5 if args.max_level is None else args.max_level, args.workers, args.tile_size)
        return
    for filename, layer in (
        ("bennu-map.tif", "albedo"),
        ("Bennu_global_FB34_FB56_ShapeV28_GndControl_MinnaertPhase30_PAN_8bit.tif", "photo"),
    ):
        pack(args.cache / filename, args.output / layer, 6 if args.max_level is None else args.max_level)


if __name__ == "__main__":
    main()
