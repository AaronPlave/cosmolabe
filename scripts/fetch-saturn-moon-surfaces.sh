#!/usr/bin/env bash
# Fetch the pinned Saturnian moon shape and map sources and build the shared assets (#456).
#   (default)    kernels/saturn-moon-shapes: the annual-meta-kernel Enceladus DSK and SSD PCK, Rhea and
#                Hyperion DSKs, and the Hyperion map
#   --textures   also rebuild the committed Enceladus and Rhea base maps (needs the Schenk and Rhea rasters)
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

PCK="https://naif.jpl.nasa.gov/pub/naif/pds/data/co-s_j_e_v-spice-6-v1.0/cosp_1000/data/pck"
DSK="https://naif.jpl.nasa.gov/pub/naif/pds/data/co-s_j_e_v-spice-6-v1.0/cosp_1000/data/dsk"
RHEA="https://sbnarchive.psi.edu/pds4/cassini/satellite-rhea.cassini.shape-models-maps/data"
SMALL="https://sbnarchive.psi.edu/pds4/cassini/saturn_satellite_shape_models_V1_0/data"
USGS="https://asc-astropedia.s3.us-west-2.amazonaws.com/Enceladus/Cassini"

fetch_checked "$PCK/enceladus_ssd_250728_v2.tpc" 21577baf51ef428b77eeda488c03ca6df90fa764da8c6ba7d3ca7a4d879e6c04
fetch_checked "$DSK/cas_enceladus_ssd_spc_0128icq_v2.bds" e6c828757ecdc364ee267e4ff07c08ede8caed6d2257fe614107d4a5c43f85ba
fetch_checked "$RHEA/rhea_128_p.tab" c01aaab5c85124e0c7e9a6c59163f9c4b644dbc4deb009fedfeea8799e1cbc52
fetch_checked "$SMALL/hyperion_30k_plt.tab" cf90156a297d3078375583a99c2367bfe265bc5175710772e173544a25c37002
# Hyperion map: ItzImcool (CC BY 4.0) on the same Thomas plates (CC0), CelestiaContent at a pinned commit.
CELESTIA="https://raw.githubusercontent.com/CelestiaProject/CelestiaContent/85134337e37480251055615bc1a3ead763c64312"
fetch_checked "$CELESTIA/models/hyperion.cmod" 60265117c78f3880f4054a3b9a44f56983bc54120c567a9ed36cef48feeaa2c8
fetch_checked "$CELESTIA/textures/medres/hyperion.jpg" b32fa8f4f98a1989f55ab3971d153adf2e3eb25d459969f550aefa310143c207

if [[ "${1:-}" == --textures || "${1:-}" == --surfaces ]]; then
  fetch_checked "$USGS/Enceladus_Cassini_DEM_global_200m_schenk2024.tif" 7c08c46238cde6528c9143f0c667d42cd3bc6ac60c572595a7e6cad2d6775f91
  fetch_checked "$USGS/Enceladus_Cassini_mosaic_global_100m_schenk2024.tif" 1738c5cf8e856c7ae262d858261af0fbb32503a68a524884d36194afb23afcc5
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
  "$CACHE/Enceladus_Cassini_mosaic_global_100m_schenk2024.tif" "$CACHE/rhea_albedo_g.tif" \
  "$CACHE/Enceladus_Cassini_DEM_global_200m_schenk2024.tif" "$CACHE/cas_enceladus_ssd_spc_0128icq_v2.bds"

if [[ "${1:-}" == --surfaces ]]; then
  DATA="$ROOT/apps/viewer/test-catalogs/data"
  # Int16 lattice: 8 m spans Enceladus (257.7 km), 25 m spans Rhea (770.7 km).
  node --max-old-space-size=12000 "$ROOT/scripts/pack-irregular-mesh.mjs" "$CACHE/enceladus-refinement.glb" \
    "$DATA/enceladus-surface-v1" enceladus-ssd-spc-1024icq-v2-2 dense-parents lattice=8
  node "$ROOT/scripts/pack-irregular-mesh.mjs" "$CACHE/rhea-refinement.glb" \
    "$DATA/rhea-surface-v1" rhea-weirich2025-spc-512-2 dense-parents lattice=25
fi
