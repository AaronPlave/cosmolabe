#!/usr/bin/env bash
# Downloads USGS Astrogeology's bundle-adjusted Cassini ISS pointing for Enceladus
# and the kernels it was solved with, unmodified, for the kernels/usgs-enceladus
# dataset. The viewer fetches them on demand for an acquisition the CK covers
# (refined pointing in the Cassini ISS archive provider).
#
#   CK   Enceladus_CISS_2019Shape_camera.bc   jigsaw solution, 625 NAC/WAC images, 2005-2016
#   PCK  cpck15Dec2017_2019Shape.tpc           rotation the bundle used (W0 7.063, no libration)
#   SPK  180628RU_SCPSE_*.bsp                  spacecraft and satellite ephemerides the bundle used
#
# Every file is checked against a pinned SHA-256. Binary kernels are gzipped for
# delivery; the viewer gunzips and checks the decoded hash in
# enceladus-2019-pointing.json (written by scripts/build-usgs-enceladus-pointing.py).
#
# Usage: ./scripts/fetch-usgs-enceladus-kernels.sh
# Output: apps/viewer/test-catalogs/kernels/usgs-enceladus/

set -euo pipefail

DEST="$(dirname "$0")/../apps/viewer/test-catalogs/kernels/usgs-enceladus"
mkdir -p "$DEST"

USGS="https://asc-isisdata.s3.us-west-2.amazonaws.com/usgs_data/cassini/kernels"

KERNELS=(
  "$USGS/ck/Enceladus_CISS_2019Shape_camera.bc"
  "$USGS/pck/cpck15Dec2017_2019Shape.tpc"
  "$USGS/spk/180628RU_SCPSE_05034_05060.bsp"
  "$USGS/spk/180628RU_SCPSE_05060_05081.bsp"
  "$USGS/spk/180628RU_SCPSE_05186_05205.bsp"
  "$USGS/spk/180628RU_SCPSE_06240_06260.bsp"
  "$USGS/spk/180628RU_SCPSE_08067_08078.bsp"
  "$USGS/spk/180628RU_SCPSE_08220_08272.bsp"
  "$USGS/spk/180628RU_SCPSE_08272_08294.bsp"
  "$USGS/spk/180628RU_SCPSE_08294_08319.bsp"
  "$USGS/spk/180628RU_SCPSE_09317_09339.bsp"
  "$USGS/spk/180628RU_SCPSE_10132_10146.bsp"
  "$USGS/spk/180628RU_SCPSE_10216_10256.bsp"
  "$USGS/spk/180628RU_SCPSE_10326_10344.bsp"
  "$USGS/spk/180628RU_SCPSE_10344_11003.bsp"
  "$USGS/spk/180628RU_SCPSE_11003_11041.bsp"
  "$USGS/spk/180628RU_SCPSE_11246_11267.bsp"
  "$USGS/spk/180628RU_SCPSE_11267_11303.bsp"
  "$USGS/spk/180628RU_SCPSE_11303_11337.bsp"
  "$USGS/spk/180628RU_SCPSE_11337_11357.bsp"
  "$USGS/spk/180628RU_SCPSE_12077_12098.bsp"
  "$USGS/spk/180628RU_SCPSE_12116_12136.bsp"
  "$USGS/spk/180628RU_SCPSE_15295_15310.bsp"
  "$USGS/spk/180628RU_SCPSE_16329_16363.bsp"
)

# SHA-256 of each file as published.
PINNED="
13cf7c12160383338395a804f0da3677f8f1db53ab0e7604d5846cdf1a429f06  Enceladus_CISS_2019Shape_camera.bc
aabc2b07183ce9d18f25e5d89519e45a865da64f3b1f1a1d6807c0410c971bd7  cpck15Dec2017_2019Shape.tpc
2d44fb630712ce4cc92f0ab6c2763a3c37ac9a61f24a456487dbf291b097a90d  180628RU_SCPSE_05034_05060.bsp
b18130b107c3f8f77902b55eb4b4cc58dc737d751299cf86f4179d1894e5bf0c  180628RU_SCPSE_05060_05081.bsp
f4e9a5e9dcd2bc44a280a4fb9df3e3104610e113e6fb7534b4b5f2fe8f0bf448  180628RU_SCPSE_05186_05205.bsp
7bda5832d71e6548e0819e0e0e41025da0f799993c9f752c1a6975d915ae1cb7  180628RU_SCPSE_06240_06260.bsp
065d253b37f7528bd1296f5e0241017ed4959dc39a238d711f5765338f7967aa  180628RU_SCPSE_08067_08078.bsp
db90b3ae8665eced2a929cfb9e276d9205a42d915d4a95551e84337549c2500b  180628RU_SCPSE_08220_08272.bsp
360d649ad6a557862b6b2e95a06b8fb9c97a9c723c20537ba6b30da21ea70552  180628RU_SCPSE_08272_08294.bsp
b59a6b922f28192d1367f8f7eb52f612779c562cb7738f7ba52b446c6efe290d  180628RU_SCPSE_08294_08319.bsp
8aad8c040082fd47153766f18b45c4999d536b4cd34f9167a2b74865a734bf23  180628RU_SCPSE_09317_09339.bsp
c9c5c3fee309de88efb45eead5bc13e9966c85e765d433cf751d74fd16707888  180628RU_SCPSE_10132_10146.bsp
b8196a5b0fd1f745986f255df5291244920a65db3f4ba1b1aeddc7b1c1bde48f  180628RU_SCPSE_10216_10256.bsp
2c2ea698c906b8d0a3aea73f340c941a36528e67ee1aa2458109c56580ed9b3b  180628RU_SCPSE_10326_10344.bsp
2480f2ee954b6ba16b118b93510523623f938678ec0757be48a804e1598b3fe6  180628RU_SCPSE_10344_11003.bsp
e0e36a3ac63f6dbc775400ac6f6e4cc6018825d81b33c614a08722816a16144e  180628RU_SCPSE_11003_11041.bsp
681f7872c96c4b8d6a1bf34ae2f8fb5f0cb30c59da5d9722b40bc06892333652  180628RU_SCPSE_11246_11267.bsp
e930a84a1e78e5c82f8b0e850aa832a6102b8ce298d466fd0204cd0f6fa321b4  180628RU_SCPSE_11267_11303.bsp
3e56f0a50a078e564de9a930132efd2a7ebac9be6c42cb8156f3812786104992  180628RU_SCPSE_11303_11337.bsp
18bf261244db8237a8c14a9f6907c814b92966cfe7e5375c39f8eb082b6b22c1  180628RU_SCPSE_11337_11357.bsp
491c472854711b0701b9ad10816fda2ee9122b24462588c6acb9d734932fbd24  180628RU_SCPSE_12077_12098.bsp
50d1d439a54bd7555c720ecdaf3ab739bd9251ae1afd43d30d695dcfae987422  180628RU_SCPSE_12116_12136.bsp
e7ab40bd13863b8f376ac62863494078613b66396c1973feca54407cbfa01a90  180628RU_SCPSE_15295_15310.bsp
259c8ae046d6aacfd03f5bfdc86e6cd85b4c57dc5cf504e882881c5885382cd2  180628RU_SCPSE_16329_16363.bsp
"

for url in "${KERNELS[@]}"; do
  name="$(basename "$url")"
  sha="$(printf '%s' "$PINNED" | awk -v n="$name" '$2 == n { print $1 }')"
  final="$DEST/$name"
  [[ "$name" == *.tpc ]] || final="$final.gz"
  if [[ -f "$final" ]]; then
    echo "  have $(basename "$final")"
    continue
  fi
  tmp="$DEST/.$name.part"
  echo "  fetch $name"
  curl -fSL --progress-bar "$url" -o "$tmp"
  got="$(shasum -a 256 "$tmp" | cut -d' ' -f1)"
  if [[ -z "$sha" || "$got" != "$sha" ]]; then
    rm -f "$tmp"
    echo "error: $name sha256 $got differs from the pinned ${sha:-(none)}" >&2
    exit 1
  fi
  if [[ "$name" == *.tpc ]]; then mv "$tmp" "$final"; else gzip -n -6 -c "$tmp" > "$final.part" && mv "$final.part" "$final" && rm "$tmp"; fi
done
echo "USGS Enceladus kernels in $DEST"
