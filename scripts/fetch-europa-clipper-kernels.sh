#!/usr/bin/env bash
# Downloads Europa Clipper SPICE kernels.
#
# The clock, frame and instrument kernels are committed. The trajectories, up to
# 46 MB each, are gitignored and fetched here under NAIF's own names, each checked
# against its SHA-256. The list is written by
# `node scripts/build-europa-clipper-mission.mjs`.
#
# The two reduced pointing kernels (8 MB) are made from gigabytes of NAIF files by
# scripts/build-europa-clipper-attitude.mjs. They come from the hosted build pinned
# in scripts/data-hosting/datasets.json, checked against the hashes in
# docs/validation/europa-clipper/attitude.json, so nobody needs the originals.
# DATA_BASE_URL names another data host.
#
# Usage: ./scripts/fetch-europa-clipper-kernels.sh
# Output: apps/viewer/test-catalogs/kernels/europa-clipper/

set -euo pipefail

DEST="$(dirname "$0")/../apps/viewer/test-catalogs/kernels/europa-clipper"
mkdir -p "$DEST"

NAIF_CLIPPER="https://naif.jpl.nasa.gov/pub/naif/EUROPACLIPPER/kernels"

# local name | path on NAIF | SHA-256 (empty until `build --pin` records it)
KERNELS=(
# BEGIN selected trajectories (lowest precedence first)
  "ref_trj_241014_340903_21F31_MEGA_L241014_A300411_LP05_V7_scpse.bsp|spk/ref_trj_241014_340903_21F31_MEGA_L241014_A300411_LP05_V7_scpse.bsp|7532ad18f7f675114d98312fb4585c386b8db041efd271e89cc701043fcd480a"
  "trj_241014-241103-dco2410142047-postLaunch-OD001-v1.bsp|spk/trj_241014-241103-dco2410142047-postLaunch-OD001-v1.bsp|48cf26ef1ee9ef05f3989952897ad449f2d36f17bda560246aa6e27243584bfb"
  "trj_241018-250130-dco2411082133-cruise002-final-OD018-v1.bsp|spk/trj_241018-250130-dco2411082133-cruise002-final-OD018-v1.bsp|66038c815c429fc8f8b5094aa6e0ee9616a89caac74252b2d900d243fb3a0faa"
  "trj_241123-250315-dco2412031638-cruise003-final-OD020-v1.bsp|spk/trj_241123-250315-dco2412031638-cruise003-final-OD020-v1.bsp|fc11eefa799e7c2021bcb087cb86337a262e92ea4e0bdf9275888f858864deb6"
  "trj_241204-250503-dco2501151244-cruise004-final-OD032-v1.bsp|spk/trj_241204-250503-dco2501151244-cruise004-final-OD032-v1.bsp|91d07ec3ec5b9c45f73baf1f794514dc113cb42663d75a70bc8cc1d95fdedb36"
  "trj_250104-250614-dco2502250958-cruise005-final-OD042-v1.bsp|spk/trj_250104-250614-dco2502250958-cruise005-final-OD042-v1.bsp|95844687f441ba914b994249af81a57231a659b2dfeef4d69c7113e1f52964be"
  "trj_250215-250726-dco2504160749-cruise006-final-OD055-v1.bsp|spk/trj_250215-250726-dco2504160749-cruise006-final-OD055-v1.bsp|82623eba39db5685ceec94a8b4000487837138566543894bf2872b4491ccc9e5"
  "trj_260808-270417-dco2612090712-cruise021-predict-OD100-v1.bsp|spk/trj_260808-270417-dco2612090712-cruise021-predict-OD100-v1.bsp|e02ea6ff4b202a9349a6bb5c02b40b46ab1ce0c3d9c317422db16162acf14c33"
  "trj_250318-250611-dco2506112124-OVRO-all-tests-reconstruction-OD063-v1.bsp|spk/trj_250318-250611-dco2506112124-OVRO-all-tests-reconstruction-OD063-v1.bsp|9928d788497ff3df25c4138b4b9fc0da560d035df47a30e24a0697c8713219b7"
  "trj_250515-250626-dco2507090443-cruise006-reconstruct-OD067-v1.bsp|spk/trj_250515-250626-dco2507090443-cruise006-reconstruct-OD067-v1.bsp|280264d8049bfeb37d892fca8b7827bf63ef08a9c1c3e09b5ba3bd4589a71c66"
  "trj_250626-250807-dco2508190634-cruise007-reconstruct-OD071-v1.bsp|spk/trj_250626-250807-dco2508190634-cruise007-reconstruct-OD071-v1.bsp|ad8b970fce3adacc31ede801882fdf160c58fd82d936feef92c1fc101e7ac709"
  "trj_250807-250918-dco2509300424-cruise008-reconstruct-OD073-v1.bsp|spk/trj_250807-250918-dco2509300424-cruise008-reconstruct-OD073-v1.bsp|d9a7909982a0625843076866f54e505ffcde276b433fe3e2ef802ced6392b156"
  "trj_250918-251030-dco2511110259-cruise009-reconstruct-OD075-v1.bsp|spk/trj_250918-251030-dco2511110259-cruise009-reconstruct-OD075-v1.bsp|03239f05954f2f5b26e3c5f2008e02686b8fbbe0b80444fa9036960cde9139db"
  "trj_251030-251211-dco2512180748-cruise010-reconstruct-OD077-v1.bsp|spk/trj_251030-251211-dco2512180748-cruise010-reconstruct-OD077-v1.bsp|75719a96f2a67cbac4479a7ccc0cec0fe28a35d7672ffee6812d21cef3c67160"
  "trj_251211-260122-dco2602031544-cruise011-reconstruct-OD079-v1.bsp|spk/trj_251211-260122-dco2602031544-cruise011-reconstruct-OD079-v1.bsp|2d5f1969200efb02857bbf3ba8f6852abe2b43d4c5619d3f3f54294b6d5d31b1"
  "trj_260122-260305-dco2603192035-cruise012-reconstruct-OD081-v1.bsp|spk/trj_260122-260305-dco2603192035-cruise012-reconstruct-OD081-v1.bsp|78a74ae38ccf0f5eb5accb26af7f1174d3115b9d2a47b44bad449853417d9034"
  "trj_260305-260416-dco2604280459-cruise013-reconstruct-OD083-v1.bsp|spk/trj_260305-260416-dco2604280459-cruise013-reconstruct-OD083-v1.bsp|7712e9daa63c3d6a99840632f0772ddf9f36e1481332af45f706fb2e813646f2"
  "trj_260416-260528-dco2606090943-cruise014-reconstruct-OD085-v1.bsp|spk/trj_260416-260528-dco2606090943-cruise014-reconstruct-OD085-v1.bsp|15164f7e57f09b4d16e046e1b883762ebb1dc87a6b163d6d5777bcf359352585"
  "trj_260528-260709-dco2607211149-cruise015-reconstruct-OD087-v1.bsp|spk/trj_260528-260709-dco2607211149-cruise015-reconstruct-OD087-v1.bsp|42b52e27b2efdeb83c2305ef316408400ec0a527a77a01ec74e04bf0743a4499"
  "trj_260709-260820-dco2609030539-cruise016-reconstruct-OD091-v1.bsp|spk/trj_260709-260820-dco2609030539-cruise016-reconstruct-OD091-v1.bsp|350869f71a5d89a4e4be7878eaa318be2daf0e070e72b053eebee9112d84962c"
  "trj_260820-261001-dco2610150529-cruise017-reconstruct-OD094-v1.bsp|spk/trj_260820-261001-dco2610150529-cruise017-reconstruct-OD094-v1.bsp|00a7f03d82011007717a59e507abfb67b02bbfbcb0335147374ef34aedd68cf8"
  "trj_261001-261112-dco2611191008-cruise018-reconstruct-OD098-v1.bsp|spk/trj_261001-261112-dco2611191008-cruise018-reconstruct-OD098-v1.bsp|fa6dc85bc2e67058f64d30f120f182a769077c3ec468a73026921988ac172fd8"
# END selected trajectories
)

sha256_of() {
  if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1
}

# A binary kernel of the given kind (SPK by default) with the expected contents, if they are known.
check() {
  [ "$(head -c 8 "$1" | tr -d '\0 ')" = "${3:-DAF/SPK}" ] || { echo "$1 is not a ${3:-DAF/SPK} file" >&2; return 1; }
  [ -z "$2" ] || [ "$(sha256_of "$1")" = "$2" ] || { echo "$1 does not match its pinned SHA-256" >&2; return 1; }
}

for entry in "${KERNELS[@]}"; do
  IFS='|' read -r local_name remote_path sha256 <<< "$entry"
  dest_file="$DEST/$local_name"
  if [ -f "$dest_file" ]; then
    check "$dest_file" "$sha256" || { echo "Delete it and run this script again." >&2; exit 1; }
    echo "  [skip] $local_name (already exists)"
    continue
  fi
  echo "  [fetch] $local_name ..."
  # Through a temporary name, so an interrupted or wrong download is not mistaken for a kernel.
  curl -fSL --progress-bar "$NAIF_CLIPPER/$remote_path" -o "$dest_file.part"
  check "$dest_file.part" "$sha256" || { rm -f "$dest_file.part"; exit 1; }
  mv "$dest_file.part" "$dest_file"
done

# name | SHA-256 | URL
pointing_kernels() {
  node -e '
    const { readFileSync } = require("node:fs"), [root, base] = process.argv.slice(1);
    const read = p => JSON.parse(readFileSync(`${root}/${p}`, "utf8"));
    const { build } = read("scripts/data-hosting/datasets.json").datasets["streamed-kernels/europa-clipper"];
    for (const k of Object.values(read("docs/validation/europa-clipper/attitude.json").outputs))
      console.log(`${k.name}|${k.sha256}|${build ? `${base.replace(/\/$/, "")}/streamed-kernels/europa-clipper/${build}/objects/${k.name}.gz` : ""}`);
  ' "$(dirname "$0")/.." "${DATA_BASE_URL:-https://data.aaronplave.com}"
}

pointing="$(pointing_kernels)"
while IFS='|' read -r local_name sha256 url; do
  dest_file="$DEST/$local_name"
  if [ -f "$dest_file" ]; then
    # One built here and not yet published is as good as a download, if the report describes it.
    check "$dest_file" "$sha256" DAF/CK || { echo "Delete it and run this script again, or rebuild it." >&2; exit 1; }
    echo "  [skip] $local_name (already exists)"
    continue
  fi
  status=404
  if [ -n "$url" ]; then
    echo "  [fetch] $local_name ..."
    status="$(curl -sSL -w '%{http_code}' "$url" -o "$dest_file.gz")" || { rm -f "$dest_file.gz"; exit 1; }
  fi
  if [ "$status" = 404 ]; then
    # A pointing build that has not been published yet. Positions still work without it.
    rm -f "$dest_file.gz"
    echo "  [missing] $local_name is not in the pinned hosted build: ${url:-no build is pinned}" >&2
    continue
  fi
  [ "$status" = 200 ] || { rm -f "$dest_file.gz"; echo "$url: HTTP $status" >&2; exit 1; }
  gunzip -c "$dest_file.gz" > "$dest_file.part" || { rm -f "$dest_file.gz" "$dest_file.part"; echo "$url is not a gzip file" >&2; exit 1; }
  rm -f "$dest_file.gz"
  check "$dest_file.part" "$sha256" DAF/CK || { rm -f "$dest_file.part"; exit 1; }
  mv "$dest_file.part" "$dest_file"
done <<< "$pointing"

echo ""
echo "Done! Europa Clipper kernels saved to $DEST"
du -sh "$DEST"
