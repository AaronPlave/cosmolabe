#!/usr/bin/env bash
# Fetch the pinned Bennu and Ryugu surface kernels and Bennu ephemeris.
# --maps rebuilds display textures (GDAL with WebP support).
# --references downloads finer models for the geometry comparison.
# --refinement builds Bennu's Cartesian 3D Tiles and both imagery pyramids.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST="$ROOT/apps/viewer/test-catalogs/kernels/near-earth-surfaces"
CACHE="${NEAR_EARTH_SURFACE_CACHE:-$ROOT/.cache/near-earth-surfaces}"
BASE="https://naif.jpl.nasa.gov/pub/naif/pds/pds4"
mkdir -p "$DEST" "$CACHE"

fetch_checked() {
  local url="$1" hash="$2" file="$3"
  if [[ ! -f "$file" ]]; then
    curl -fsSL --retry 3 "$url" -o "$file.part"
    echo "$hash  $file.part" | shasum -a 256 --check --status
    mv "$file.part" "$file"
  fi
  echo "$hash  $file" | shasum -a 256 --check --status
}

kernels=(
  "orex/orex_spice/spice_kernels/dsk/bennu_g_03250mm_alt_obj_0000n00000_v020.bds"
  "orex/orex_spice/spice_kernels/pck/bennu_v16.tpc"
  "orex/orex_spice/spice_kernels/spk/bennu_refdrmc_v1.bsp"
  "hyb2/hyb2_spice/spice_kernels/dsk/ryugu_shape_sfm_200k_v20200815.bds"
  "hyb2/hyb2_spice/spice_kernels/pck/ryugu_v10.tpc"
  "hyb2/hyb2_spice/spice_kernels/fk/hyb2_ryugu_v01.tf"
)
hashes=(
  977934cadc959675a9b58e55d6c46e37bce240d2ec13d6cf6c951a427c40be83
  9fe4e1eb2b4bb1336f468909597f31dfd6e00bf5e4887ce47e338f91fd14d0de
  0d7696d9f6623d1aefb9f9fd1eef4a1151bb4c7e03f3e2181ed293a2895cedb2
  560c41c4c6122b26f3d642aaac83895a1ba211834c3cb444a014ba59fe7bcfde
  5c06e668bbc96fdd1c7a5e027543a5b8f8b70d75bc2dbb5e171b24389d0db10c
  b8ee12d7a1c4f90893a37ce264b5e1e7870b05f23e77fc26efe97bf2275f4662
)
for i in "${!kernels[@]}"; do
  kernel="${kernels[i]}"
  name="${kernel##*/}"
  fetch_checked "$BASE/$kernel" "${hashes[i]}" "$CACHE/$name"
  if [[ "$name" == *.bds || "$name" == *.bsp ]]; then
    gzip -n -6 -c "$CACHE/$name" > "$DEST/$name.gz.part"
    mv "$DEST/$name.gz.part" "$DEST/$name.gz"
  else
    cp "$CACHE/$name" "$DEST/$name"
  fi
done

if [[ "${1:-}" == --references || "${1:-}" == --refinement ]]; then
  fetch_checked "$BASE/orex/orex_spice/spice_kernels/dsk/bennu_g_00880mm_alt_obj_0000n00000_v020.bds" \
    44c61fc119fe547c03cb05f8cf9cd1e274b0f1824fb40827433870dc62170fc3 "$CACHE/bennu-reference.bds"
  fetch_checked "$BASE/hyb2/hyb2_spice/spice_kernels/dsk/ryugu_shape_sfm_800k_v20200815.bds" \
    e69cf767e54a71e3d7c32b4926de345b3d57ade8d0e9d72ca6e71ee3d6c61ff8 "$CACHE/ryugu-reference.bds"
fi
SVS='https://svs.gsfc.nasa.gov/vis/a000000/a005000/a005069'
PTM='g_00880mm_alt_ptm_0000n00000_v020.glb'
if [[ "${1:-}" == --references ]]; then
  fetch_checked "$SVS/$PTM" bd580d0d01ee7e93b25e0262b5c986cacb21ff240a8600158fa570c7d085b95f "$CACHE/$PTM"
fi
HIGH='bennu_OLA_v21_PTM_very-high.glb'
if [[ "${1:-}" == --references || "${1:-}" == --refinement ]]; then
  fetch_checked "$SVS/$HIGH" 3fb1ab134535ccba6aba92dc33331d6fd6f6a2785ca9f87e89c04f223cca92bb "$CACHE/$HIGH"
fi
if [[ "${1:-}" != --maps && "${1:-}" != --refinement ]]; then exit 0; fi

fetch_checked 'https://svs.gsfc.nasa.gov/vis/a000000/a005000/a005069/Bennu_global_ShapeV20_GndControl_ROLOphase_ALBEDO_8bit_v6.tif' \
  71bfeecce5615a5602d16d176c4cc17cc2550b2dc8c7cdac1332dea8d9f3da36 "$CACHE/bennu-map.tif"
fetch_checked 'https://data.darts.isas.jaxa.jp/pub/hayabusa2/map_product/05_ONC_Normal_Albedo_v-band/v-band_Normal_albedo_map.tif' \
  6ef3be520c09466c03e8bcb489eae0670b6a0615f35b3734d318f5b6a75eefa7 "$CACHE/ryugu-map.tif"

if [[ "${1:-}" == --refinement ]]; then
  PHOTO='Bennu_global_FB34_FB56_ShapeV28_GndControl_MinnaertPhase30_PAN_8bit.tif'
  fetch_checked "$SVS/$PHOTO" 7bab2d349967ea0b31021f93c37411e4be48147cb8ad4c1612b9e7e1371445bd "$CACHE/$PHOTO"
  OUTPUT="$ROOT/apps/viewer/test-catalogs/data/bennu-surface-v21"
  VERSION='ola-v21-ptm-cm-dense-v1'
  node "$ROOT/scripts/pack-irregular-mesh.mjs" "$CACHE/$HIGH" "$OUTPUT" "$VERSION" dense-parents
  python3 "$ROOT/scripts/pack-bennu-imagery.py" "$CACHE" "$ROOT/apps/viewer/test-catalogs/data" --cube
  python3 - "$ROOT/scripts/data-hosting/sources/bennu-surface.json" "$OUTPUT/surface-product.json" "$VERSION" <<'PY'
import json
import sys
from pathlib import Path

source, destination, version = sys.argv[1:]
inventory = json.loads(Path(source).read_text())
metadata = {key: inventory[key] for key in ('frame', 'mesh')}
metadata['version'] = version
metadata['registration'] = 'Raw SVS Cartesian coordinates compared in IAU_BENNU with the NAIF OLA v20 DSK and encoded on a common 1 cm lattice.'
Path(destination).write_text(json.dumps(metadata, indent=2) + '\n')
PY
  exit 0
fi

# Bennu's native map extends slightly past the poles and wrap longitude.
# Crop to ±pi*250 metres and ±pi*250/2 in the source projection. Both outputs
# start at 0°E, 90°N. Keep unobserved pixels in the alpha channel.
gdalwarp -q -overwrite -r average -te -785.3981633974483 -392.6990816987241 785.3981633974483 392.6990816987241 \
  -ts 3072 1536 -dstalpha "$CACHE/bennu-map.tif" "$CACHE/bennu-display.tif"
gdalwarp -q -overwrite -r near -srcnodata 0 -dstalpha \
  "$CACHE/ryugu-map.tif" "$CACHE/ryugu-display.tif"

MAPS="$ROOT/apps/viewer/test-catalogs/textures"
# Expand grayscale + alpha to RGBA for WebP. Ryugu's Float32 reflectance
# is display-scaled from 0.025–0.055; the source GeoTIFF holds the science values.
gdal_translate --config GDAL_PAM_ENABLED NO -q -of WEBP -co QUALITY=83 -b 1 -b 1 -b 1 -b 2 -colorinterp red,green,blue,alpha \
  "$CACHE/bennu-display.tif" "$MAPS/bennu-normal-albedo.webp"
gdal_translate --config GDAL_PAM_ENABLED NO -q -of WEBP -co QUALITY=83 -ot Byte -b 1 -b 1 -b 1 -b 2 -colorinterp red,green,blue,alpha \
  -scale_1 0.025 0.055 0 255 -scale_2 0.025 0.055 0 255 -scale_3 0.025 0.055 0 255 \
  -scale_4 0 255 0 255 -exponent_1 1 -exponent_2 1 -exponent_3 1 \
  "$CACHE/ryugu-display.tif" "$MAPS/ryugu-normal-albedo.webp"
