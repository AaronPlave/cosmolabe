#!/bin/sh
# Rebuild the 67P base map (issue #423) from archived OSIRIS NAC products.
#
#   scripts/small-body-basemap/build-67p-basemap.sh WORK_DIR
#
# Needs python3 and ~10 GB in WORK_DIR (68 x 144 MB downloads, kept for reruns).
# Inputs: the catalog's own DSK (DLR SPG SHAP4S, 200k plates), ROS_V38.TF, and
# the NASA PDS SBN OSIRIS level-5 GEO products in 67p-images.txt, each checked
# against its dataset's index/checksum.tab. Writes basemap.jpg, uv-atlas.bin.gz
# and build-stats.json into apps/viewer/test-catalogs/models/67p/.
# To re-choose images: survey.py then select_images.py (see docs/validation/issue-423).
set -eu
W=${1:?usage: build-67p-basemap.sh WORK_DIR}
H=$(cd "$(dirname "$0")" && pwd)
R=$(cd "$H/../.." && pwd)
K="$R/apps/viewer/test-catalogs/kernels/rosetta"
mkdir -p "$W/dl" "$W/img"
[ -x "$W/venv/bin/python" ] || { python3 -m venv "$W/venv" && "$W/venv/bin/pip" install -q -r "$H/requirements.txt"; }
PY="$W/venv/bin/python -I"
gzip -dc "$K/ROS_CG_K200_OSPGDLR_N_V1.BDS.gz" > "$W/cg.bds"
[ -f "$W/atlas.npz" ] || $PY "$H/atlas.py" "$W/cg.bds" "$W" 4096
while read -r u; do
  n=$(basename "$u"); o="$W/img/${n%.img}.npz"
  [ -f "$o" ] && continue
  if [ ! -s "$W/dl/$n" ]; then
    curl -sS --retry 3 -m 900 -o "$W/dl/$n.part" "$u" && mv "$W/dl/$n.part" "$W/dl/$n"
  fi
  want=$(curl -sS -m 60 "${u%/data/img/*}/index/checksum.tab" | awk -v f="data/img/$n" '$2 == f { print $1 }')
  got=$( (md5sum "$W/dl/$n" 2>/dev/null || md5 -r "$W/dl/$n") | cut -d' ' -f1)
  [ -n "$want" ] && [ "$want" = "$got" ] || { echo "checksum mismatch for $n ($got, archive $want)" >&2; exit 1; }
  $PY "$H/project.py" "$W/atlas.npz" "$W/dl/$n" "$o" "$K/ROS_V38.TF" "$W/cg.bds"
done < "$H/67p-images.txt"
$PY "$H/composite.py" "$W/atlas.npz" "$W/img" "$R/apps/viewer/test-catalogs/models/67p"
