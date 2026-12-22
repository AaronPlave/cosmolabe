#!/usr/bin/env bash
# Downloads Europa Clipper SPICE kernels.
#
# Most files in the Europa Clipper kernel set are small enough to commit
# directly. The reference trajectory (`ref_trj_scpse.bsp`, ~46 MB) and the
# navigation solutions flown so far are gitignored and fetched here. The list is
# written by `node scripts/build-europa-clipper-mission.mjs select`.
#
# Usage: ./scripts/fetch-europa-clipper-kernels.sh
# Output: apps/viewer/test-catalogs/kernels/europa-clipper/

set -euo pipefail

DEST="$(dirname "$0")/../apps/viewer/test-catalogs/kernels/europa-clipper"
mkdir -p "$DEST"

NAIF_CLIPPER="https://naif.jpl.nasa.gov/pub/naif/EUROPACLIPPER/kernels"

# (local_filename, remote_path) — local name kept short for the catalog reference;
# remote name encodes the launch / arrival date in NAIF's canonical scheme.
KERNELS=(
# BEGIN selected trajectories (lowest precedence first)
  "ref_trj_scpse.bsp|spk/ref_trj_241014_340903_21F31_MEGA_L241014_A300411_LP05_V7_scpse.bsp"
  "trj_241014-241103-dco2410142047-postLaunch-OD001-v1.bsp|spk/trj_241014-241103-dco2410142047-postLaunch-OD001-v1.bsp"
  "trj_241018-250130-dco2411082133-cruise002-final-OD018-v1.bsp|spk/trj_241018-250130-dco2411082133-cruise002-final-OD018-v1.bsp"
  "trj_241123-250315-dco2412031638-cruise003-final-OD020-v1.bsp|spk/trj_241123-250315-dco2412031638-cruise003-final-OD020-v1.bsp"
  "trj_241204-250503-dco2501151244-cruise004-final-OD032-v1.bsp|spk/trj_241204-250503-dco2501151244-cruise004-final-OD032-v1.bsp"
  "trj_250104-250614-dco2502250958-cruise005-final-OD042-v1.bsp|spk/trj_250104-250614-dco2502250958-cruise005-final-OD042-v1.bsp"
  "trj_250215-250726-dco2504160749-cruise006-final-OD055-v1.bsp|spk/trj_250215-250726-dco2504160749-cruise006-final-OD055-v1.bsp"
  "trj_260808-270306-dco2611042330-cruise020-predict-OD095-v1.bsp|spk/trj_260808-270306-dco2611042330-cruise020-predict-OD095-v1.bsp"
  "trj_260808-261231-dco2611170629-EGAAPR1-FINAL-OD097-v1.bsp|spk/trj_260808-261231-dco2611170629-EGAAPR1-FINAL-OD097-v1.bsp"
  "trj_250318-250611-dco2506112124-OVRO-all-tests-reconstruction-OD063-v1.bsp|spk/trj_250318-250611-dco2506112124-OVRO-all-tests-reconstruction-OD063-v1.bsp"
  "trj_250515-250626-dco2507090443-cruise006-reconstruct-OD067-v1.bsp|spk/trj_250515-250626-dco2507090443-cruise006-reconstruct-OD067-v1.bsp"
  "trj_250626-250807-dco2508190634-cruise007-reconstruct-OD071-v1.bsp|spk/trj_250626-250807-dco2508190634-cruise007-reconstruct-OD071-v1.bsp"
  "trj_250807-250918-dco2509300424-cruise008-reconstruct-OD073-v1.bsp|spk/trj_250807-250918-dco2509300424-cruise008-reconstruct-OD073-v1.bsp"
  "trj_250918-251030-dco2511110259-cruise009-reconstruct-OD075-v1.bsp|spk/trj_250918-251030-dco2511110259-cruise009-reconstruct-OD075-v1.bsp"
  "trj_251030-251211-dco2512180748-cruise010-reconstruct-OD077-v1.bsp|spk/trj_251030-251211-dco2512180748-cruise010-reconstruct-OD077-v1.bsp"
  "trj_251211-260122-dco2602031544-cruise011-reconstruct-OD079-v1.bsp|spk/trj_251211-260122-dco2602031544-cruise011-reconstruct-OD079-v1.bsp"
  "trj_260122-260305-dco2603192035-cruise012-reconstruct-OD081-v1.bsp|spk/trj_260122-260305-dco2603192035-cruise012-reconstruct-OD081-v1.bsp"
  "trj_260305-260416-dco2604280459-cruise013-reconstruct-OD083-v1.bsp|spk/trj_260305-260416-dco2604280459-cruise013-reconstruct-OD083-v1.bsp"
  "trj_260416-260528-dco2606090943-cruise014-reconstruct-OD085-v1.bsp|spk/trj_260416-260528-dco2606090943-cruise014-reconstruct-OD085-v1.bsp"
  "trj_260528-260709-dco2607211149-cruise015-reconstruct-OD087-v1.bsp|spk/trj_260528-260709-dco2607211149-cruise015-reconstruct-OD087-v1.bsp"
  "trj_260709-260820-dco2609030539-cruise016-reconstruct-OD091-v1.bsp|spk/trj_260709-260820-dco2609030539-cruise016-reconstruct-OD091-v1.bsp"
  "trj_260820-261001-dco2610150529-cruise017-reconstruct-OD094-v1.bsp|spk/trj_260820-261001-dco2610150529-cruise017-reconstruct-OD094-v1.bsp"
  "trj_261001-261112-dco2611191008-cruise018-reconstruct-OD098-v1.bsp|spk/trj_261001-261112-dco2611191008-cruise018-reconstruct-OD098-v1.bsp"
# END selected trajectories
)

for pair in "${KERNELS[@]}"; do
  IFS='|' read -r local_name remote_path <<< "$pair"
  dest_file="$DEST/$local_name"
  if [ -f "$dest_file" ]; then
    echo "  [skip] $local_name (already exists)"
    continue
  fi
  echo "  [fetch] $local_name ..."
  # Through a temporary name, so an interrupted download is not mistaken for a kernel.
  curl -fSL --progress-bar "$NAIF_CLIPPER/$remote_path" -o "$dest_file.part"
  mv "$dest_file.part" "$dest_file"
done

echo ""
echo "Done! Europa Clipper kernels saved to $DEST"
du -sh "$DEST"
