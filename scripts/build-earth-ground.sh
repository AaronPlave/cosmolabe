#!/usr/bin/env bash
# Real ground to stand on east of Dante's View, Death Valley, for scripts/capture-exposure-scenes.mjs earth-ground (#212).
#
#   scripts/build-earth-ground.sh DIR     (needs GDAL with its Python module; about 600 MB and 30 minutes on 4 cores)
#
# No catalog here ships Earth relief, so this is a local product and is never published. Elevation: Copernicus GLO-30
# within 400 km, finest within 5 km, over the AWS Terrain Tiles for the rest of the globe. Its EGM2008 heights are used
# as heights over WGS84, some 30 m off there. Imagery: the Sentinel-2 true-colour pictures of 14 October 2024, 10 m.
# They are contrast-stretched for display, so bright ground is brighter than its reflectance, and hold that morning's shadows.
set -euo pipefail
out=$(mkdir -p "$1" && cd "$1" && pwd); here=$(cd "$(dirname "$0")" && pwd); py=${PYTHON:-/usr/bin/python3}
mkdir -p "$out/src" "$out/work"; cd "$out"
get() { [ -s "$1" ] || curl -sSf --retry 4 -o "$1" "$2"; }
for n in N35 N36 N37; do for w in W116 W117 W118; do t=Copernicus_DSM_COG_10_${n}_00_${w}_00_DEM; get "src/$t.tif" "https://copernicus-dem-30m.s3.amazonaws.com/$t/$t.tif" & done; done; wait
for t in MA NA; do get "src/tci_$t.tif" "https://sentinel-cogs.s3.us-west-2.amazonaws.com/sentinel-s2-l2a-cogs/11/S/$t/2024/10/S2A_11S${t}_20241014_0_L2A/TCI.tif" & done; wait
if [ ! -d s2tiles ]; then
  gdalbuildvrt -q work/s2.vrt src/tci_MA.tif src/tci_NA.tif
  gdalwarp -q -overwrite -t_srs EPSG:3857 -r bilinear -srcnodata 0 -dstalpha -co TILED=YES work/s2.vrt work/s2_3857.tif
  "$py" "$(command -v gdal2tiles.py)" --profile=mercator -z 8-14 --xyz -w none -r average --processes=4 -q work/s2_3857.tif s2tiles
fi
[ -f cube/tileset-measured.json ] && exit 0
"$py" - <<'PY'
import numpy as np, concurrent.futures as cf, urllib.request
from osgeo import gdal, osr
gdal.UseExceptions(); n = 16
def tile(t):
    data = urllib.request.urlopen(f'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/4/{t[0]}/{t[1]}.png', timeout=60).read()
    gdal.FileFromMemBuffer(f'/vsimem/{t}.png', data); a = gdal.Open(f'/vsimem/{t}.png').ReadAsArray().astype(float)
    return *t, a[0] * 256 + a[1] + a[2] / 256 - 32768
m = np.empty((n * 256, n * 256), np.float32)
with cf.ThreadPoolExecutor(16) as pool:
    for x, y, a in pool.map(tile, [(x, y) for x in range(n) for y in range(n)]): m[y * 256:y * 256 + 256, x * 256:x * 256 + 256] = a
# The sea's surface, not its floor: air would fill the kilometres of water. This also fills the dry basins beyond the detail.
m[m < -10] = 0
H, W = 2160, 4320  # 5 arc minutes; Mercator's last row covers the caps
lat = np.clip(np.radians(90 - (np.arange(H) + .5) / 12), -1.4835, 1.4835)
v, u = (1 - np.log(np.tan(lat) + 1 / np.cos(lat)) / np.pi) / 2 * len(m) - .5, (np.arange(W) + .5) / W * len(m) - .5
r = np.clip(np.floor(v).astype(int), 0, len(m) - 2); fr = (v - r)[:, None]; c = np.floor(u).astype(int); fc = u - c
row = lambda k: m[k][:, c % len(m)] * (1 - fc) + m[k][:, (c + 1) % len(m)] * fc
srs = osr.SpatialReference(); srs.ImportFromEPSG(4326)
ds = gdal.GetDriverByName('GTiff').Create('work/base.tif', W, H, 1, gdal.GDT_Float32, options=['BLOCKYSIZE=1'])
ds.SetGeoTransform((-180, 1 / 12, 0, 90, 0, -1 / 12)); ds.SetProjection(srs.ExportToWkt()); ds.GetRasterBand(1).WriteArray((row(r) * (1 - fr) + row(r + 1) * fr).astype(np.float32))
PY
gdalbuildvrt -q work/cop.vrt src/Copernicus*.tif
gdal_translate -q -projwin -118 38 -115 35 -ot Float32 -co BLOCKYSIZE=1 work/cop.vrt work/detail.tif
"$py" "$here/terrain/dem.py" fuse --base work/base.tif --detail work/detail.tif --out work/fused --bias none --blend-m 8000 --vertical-datum 'EGM2008 heights used as heights over WGS84'
"$py" "$here/terrain/dem.py" cube-tile --base work/base.tif --fusion work/fused --out cube --ellipsoid 6378137 6356752.314245 --body Earth --frame IAU_EARTH \
  --source-convention ellipsoid-normal --global-level 3 --region 'dante@36.2206,-116.7265:4=400,5=300,6=200,7=140,8=110,9=90,10=60,11=36,12=12,13=5' --workers 4
"$py" "$here/terrain/dem.py" cube-error cube --workers 4
