#!/usr/bin/env bash
# Fetch the pinned Saturnian moon shape and map sources and build the shared assets (#456).
#   (default)    kernels/saturn-moon-shapes: the annual-meta-kernel Enceladus DSK, Rhea and Hyperion DSKs
#   --textures   also rebuild the committed Enceladus and Rhea textures (needs the Schenk and Rhea rasters)
#   --surfaces   also build the Enceladus and Rhea refinement tilesets and the Enceladus mosaic pyramid
# Requires curl, Node, and Python with NumPy, SciPy, Pillow and SpiceyPy.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CACHE="${SATURN_MOON_SURFACE_CACHE:-$ROOT/.cache/saturn-moon-surfaces}"
PYTHON="${PYTHON:-python3}"
mkdir -p "$CACHE"

fetch_checked() {
  local url="$1" hash="$2" file="$CACHE/${1##*/}"
  if [[ ! -f "$file" ]]; then
    curl -fsSL --retry 3 "$url" -o "$file.part"
    echo "$hash  $file.part" | shasum -a 256 --check --status
    mv "$file.part" "$file"
  fi
  echo "$hash  $file" | shasum -a 256 --check --status
}

DSK="https://naif.jpl.nasa.gov/pub/naif/pds/data/co-s_j_e_v-spice-6-v1.0/cosp_1000/data/dsk"
RHEA="https://sbnarchive.psi.edu/pds4/cassini/satellite-rhea.cassini.shape-models-maps/data"
SMALL="https://sbnarchive.psi.edu/pds4/cassini/saturn_satellite_shape_models_V1_0/data"
USGS="https://asc-astropedia.s3.us-west-2.amazonaws.com/Enceladus/Cassini"

fetch_checked "$DSK/cas_enceladus_ssd_spc_0128icq_v2.bds" e6c828757ecdc364ee267e4ff07c08ede8caed6d2257fe614107d4a5c43f85ba
fetch_checked "$RHEA/rhea_128_p.tab" c01aaab5c85124e0c7e9a6c59163f9c4b644dbc4deb009fedfeea8799e1cbc52
fetch_checked "$SMALL/hyperion_30k_plt.tab" cf90156a297d3078375583a99c2367bfe265bc5175710772e173544a25c37002

if [[ "${1:-}" == --textures || "${1:-}" == --surfaces ]]; then
  fetch_checked "$USGS/Enceladus_Cassini_DEM_global_200m_schenk2024.tif" 7c08c46238cde6528c9143f0c667d42cd3bc6ac60c572595a7e6cad2d6775f91
  fetch_checked "$USGS/Enceladus_Cassini_mosaic_global_100m_schenk2024.tif" 1738c5cf8e856c7ae262d858261af0fbb32503a68a524884d36194afb23afcc5
  fetch_checked "$RHEA/rhea_radius_g.tif" a4d49eb12bfe5c0d97513d3d4692c78c7b5dd7179f8c2097203a37a4834bb51d
  fetch_checked "$RHEA/rhea_albedo_g.tif" f28f37b666d7605a179ee82d8d138cc829bb57a46add484ed423c8fc9cded123
fi
if [[ "${1:-}" == --surfaces ]]; then
  fetch_checked "$DSK/cas_enceladus_ssd_spc_1024icq_v2.bds" 3f7972b000d21fa272ebaf3a7949709e312c191adc4051852b1285aee33b875b
  fetch_checked "$RHEA/rhea_512_p.tab" d53f113ba53696ca12193f586fa57daf847eb4cf7f1ff44cd227fa00cb6b8227
fi

if [[ "${1:-}" == --surfaces ]]; then
  "$PYTHON" "$ROOT/scripts/build-saturn-moon-surfaces.py" "$CACHE"
else
  "$PYTHON" "$ROOT/scripts/build-saturn-moon-surfaces.py" "$CACHE" --skip-refinement
fi
if [[ -z "${1:-}" ]]; then exit 0; fi

"$PYTHON" "$ROOT/scripts/build-saturn-moon-textures.py" \
  "$CACHE/Enceladus_Cassini_DEM_global_200m_schenk2024.tif" "$CACHE/rhea_radius_g.tif" \
  "$CACHE/Enceladus_Cassini_mosaic_global_100m_schenk2024.tif" "$CACHE/rhea_albedo_g.tif" \
  "$CACHE/cas_enceladus_ssd_spc_0128icq_v2.bds"

if [[ "${1:-}" == --surfaces ]]; then
  DATA="$ROOT/apps/viewer/test-catalogs/data"
  # Int16 lattice: 8 m spans Enceladus (257.7 km), 25 m spans Rhea (770.7 km).
  node --max-old-space-size=12000 "$ROOT/scripts/pack-irregular-mesh.mjs" "$CACHE/enceladus-refinement.glb" \
    "$DATA/enceladus-surface-v1" enceladus-ssd-spc-1024icq-v2-1 dense-parents lattice=8
  node "$ROOT/scripts/pack-irregular-mesh.mjs" "$CACHE/rhea-refinement.glb" \
    "$DATA/rhea-surface-v1" rhea-weirich2025-spc-512-1 dense-parents lattice=25
fi
