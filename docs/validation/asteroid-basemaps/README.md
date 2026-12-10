# Bennu and Ryugu surfaces

The Solar System catalog loads the mission DSK as each asteroid comes into view.
Both asteroids retain their catalog Keplerian trajectories and use mission
kernels for body orientation. In **Surface layers** → **Bennu imagery**,
choose **Original photography** (default), **Normal albedo**, or **Neutral
relief**. The choice is saved in the viewer. Each raster uses its own
coarse cube pages on the streamed surface and fallback DSK. Unmapped pixels
show neutral relief. Geographic overlays remain independent. In Original
imagery lighting, photographs retain their acquisition shading. Simulated
photographic lighting is approximate.

## Sources and registration

| Body | Physical shape and frame | Basemap and coverage |
| --- | --- | --- |
| Bennu | OSIRIS-REx Altimetry Working Group OLA ALT v020, 196,608 plates at nominal 3.25 m spacing. NAIF 2101955, surface 303250020, `IAU_BENNU`, `bennu_v16.tpc`. [PDS label](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/dsk/bennu_g_03250mm_alt_obj_0000n00000_v020.xml) | OCAMS PolyCam normal albedo v6, orthorectified with OLA v20 and normalized with ROLO phase and Lommel-Seeliger disk functions. Source grid spacing 6.25 cm. The 3072 × 1536 display grid is about 0.51 m/texel at a 250 m reference radius. Valid alpha covers 60.1% of the image, or 80.8% of directions from the center weighted by solid angle. Coverage drops sharply near both poles. [USGS product](https://astrogeology.usgs.gov/search/map/bennu_osiris_rex_ocams_global_albedo_mosaic_6_25cm), [map paper](https://doi.org/10.1016/j.icarus.2020.114133) |
| Ryugu | Hayabusa2 Shape Model Team SfM `v20200815`, aligned to the mission's SPC `v20200323` shape, 200,000 plates. NAIF 2162173, surface 300200045, `RYUGU_FIXED`, `hyb2_ryugu_v01.tf` plus `ryugu_v10.tpc`. [PDS label](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/hyb2/hyb2_spice/spice_kernels/dsk/ryugu_shape_sfm_200k_v20200815.xml), [mission frame description](https://sbnarchive.psi.edu/pds4/hayabusa2/hyb2/document/Ryugu_Coordinate_System_Description.pdf) | Hayabusa2 ONC-T v-band normal albedo at 550 nm, distributed by ISAS/JAXA through JLPEDA and DARTS. The display retains the 3600 × 1800 grid at 0.1°/texel, about 0.78 m at the GeoTIFF's 448 m reference radius. Valid alpha covers 97.9% of the image and 99.4% of directions. Zero-reflectance fill is masked. The NoData sentinel does not occur in this raster. [JLPEDA product, section 3](https://jlpeda.jaxa.jp/en/product/archive/detail_02/), [map paper](https://doi.org/10.3847/PSJ/ac14ba) |

The source TIFF transforms place 0°E at the left edge and 90°N at the top.
The renderer uses `atan2(y, x)` and `atan2(z, hypot(x, y))` on each visible
point of the original plate. The DSK geometry therefore preserves concavities,
and the texture wraps horizontally with continuous mip gradients at the
longitude discontinuity. The map is photometrically normalized in both cases.
It uses the viewer's normal scene lighting. The Ryugu display values are
contrast-scaled from 0.025–0.055 and both maps are WebP display derivatives.
Texel spacing describes sampling. The shape comparison below measures only
differences between published meshes and does not establish absolute accuracy.

NAIF permits redistribution of its unmodified kernels. The compressed DSK
files inflate to the original bytes. The Bennu map is listed by USGS as public
domain. Under the ISAS open data policy, the Ryugu display derivative credits
ISAS/JAXA and discloses the alpha mask, display scaling and compression. The
checked source SHA-256 hashes are in the fetch script. [NAIF rules](https://naif.jpl.nasa.gov/naif/rules.html), [ISAS data policy](https://www.isas.jaxa.jp/en/researchers/data-policy/)

## Geometry comparison

For 16,384 equal-area Fibonacci directions, the verifier compares the first
outward intersection on the baseline and a finer DSK in the same frame. It
also checks the nearest point on the other mesh from each hit. These sample
maxima are empirical and can miss local extremes. Measurements use the pinned
DSK's original indexed triangles, with Float32 positions in kilometres and a
separate coordinate-rounding error bound. On Bennu, the visual offset reported
by the probe compares the camera-ray intercept of the displayed mesh with the
DSK intercept. A ray with a finite range also gives clearance along that ray.

| Body | Finer DSK | Radial median / p95 / max | Nearest surface median / p95 / max |
| --- | --- | --- | --- |
| Bennu | OLA v020 0.88 m, 3,145,728 plates | 0.15 / 0.85 / 4.76 m | 0.14 / 0.71 / 2.25 m |
| Ryugu | SfM v20200815 800k, 799,998 plates | 0.06 / 0.22 / 1.44 m | 0.06 / 0.20 / 0.62 m |

The raw NASA SVS Cartesian meshes use body-fixed kilometres. Against the finer
Bennu DSK, 16,384 sampled vertices gave nearest-surface deviations of
0.065 / 0.280 / 4.294 m for the OLA v20 PTM (3,366,134 triangles) and
0.081 / 0.301 / 3.265 m for the v21 PTM (17,866,836 triangles). Rotating either
mesh by 90° substantially worsened the fit. This test establishes approximate registration to the same body-fixed
frame. It compares both sources with the v20 reference and does not
rank their absolute accuracy. The mesh audit checks matching edges
across all tiles and every replacement boundary. The nearest triangle to the center in the entire hierarchy is over
214 m away. The renderer uses a 210 m interior sphere to skip tile bounds that
are fully behind the body. [NASA SVS products](https://svs.gsfc.nasa.gov/5069)

The PDS OLAv21 5 cm and 20 cm collections provide overlapping local DTMs
intended for global coverage, with FITS and OBJ products. A representative
20 cm OBJ is 36 MB before conversion. The mission's LIDAR cross-calibration
reports global DTM accuracy better than ±20 cm. The sampling intervals do
not establish independent accuracy for any local tile. The pilot uses a
single closed global mesh so its replacement boundaries can be checked directly.
The 20 cm tiles are suitable as a first regional integration. Read each
tile's center-of-mass Cartesian registration and validity from its product
label and FITS metadata, then audit overlap residuals against neighboring
tiles and the global v21 mesh at boulder and terminator sites. Assign shared
boundaries in the overlap to the better-supported reconstruction, preserve
overhangs in the OBJ geometry, and stitch identical boundary edges before
adding a 5 cm child. Keep the closed v21 surface across gaps. Include
registration residuals, simplification displacement and quantization in
geometric and visibility bounds. A regional pilot must validate watertight
mixed cuts and measured coverage before selecting a global replacement.
[PDS product directories](https://sbnarchive.psi.edu/pds4/orex/orex.altimetry/data_derived_altimetry_lidar_tileset_models/global_tileset_models/)
[Mission LIDAR cross-calibration](https://ntrs.nasa.gov/api/citations/20220000390/downloads/20220000390%20OSIRIS_REx_GNC_OLA_LiDAR_Cross_Calibration_final.pdf)

Bennu's streamed imagery uses guttered 256-pixel cube pages baked from the
two source rasters, with a WebP pyramid through level 5. The largest level-5
texels are about 6.1 cm across at the face center on the 250 m reference
sphere. The input samples are 6.25 cm normal albedo and 5 cm photography.
Their masks cover 79.4% and 99.81% of center directions weighted by solid
angle, respectively, on the registered geographic reference grid. These
are display samples. USGS describes a mean photo spatial accuracy near
30 cm and a source orthorectification mesh with roughly 80 cm mean facet
spacing. [USGS photographic mosaic](https://astrogeology.usgs.gov/search/map/bennu_osiris_rex_ocams_global_pan_mosaic_5cm)

Both mosaics use the same planetocentric axes. A local gradient cross-correlation
near Roc Saxum and Nightingale peaked within a few pixels on a 19 cm comparison
grid, but the peaks were weak (0.08 and 0.22). The difference in illumination
limits that check. The captures and shader fixtures verify recognizable feature
placement and coordinate handling at their respective scales.

Browser acceptance centers [Roc Saxum](https://planetarynames.wr.usgs.gov/Feature/15881)
at 25.36°E, 23.46°S and [Urashima crater](https://pmc.ncbi.nlm.nih.gov/articles/PMC7370239/)
at 92.5°E, 8.3°S, then checks that the DSK probe returns those body-fixed
coordinates and that the neutral view still hits the body. The captures show
the boulder and crater morphology at the corresponding sites. This verifies
recognizable feature placement at the baseline scale. The viewer probes give
Cartesian and planetocentric coordinates. There is no defined vertical datum.

![Orbital views centered on Roc Saxum on Bennu and Urashima crater on Ryugu](orbital-views.webp)

Both panels below show the same terrain at about 25 m radial clearance from the
DSK. Normal albedo is on the left. The right panel shows PolyCam photography
with its original shading.

![Same close view with normal albedo on the left and PolyCam photography on the right](bennu-close.webp)

## Streaming and coverage

The shared cube page scheduler uses the actual body-fixed position of each
drawn triangle fragment to address imagery. A page upload can sharpen
unchanged geometry. Mesh replacement can reuse the same pages. The loaded
root mesh gives the imagery selector a static distance estimate. The
conservative 210–300 m shell still controls culling, so the estimate can
only affect detail and priority. Radial mapping uses one direction per
fragment. Deeply concave surfaces with overlapping directions may need a
different chart.

Geometry streaming establishes the closed root before requesting children.
When the upstream 3D Tiles traversal proposes a replacement, the viewer
checks every relevant branch and draws the nearest available ancestor if a
branch would leave a gap. It commits parent or child surfaces as a cut,
with the same boundary vertices on either side. The root remains resident.
Imagery retains the selected basemap's roots and protects displayed
ancestors. A sibling replacement reserves its complete group before
evicting anything. Image selection coarsens until the visible working set,
fallback ancestors and replacement pages fit the available slots. Source
alpha and page residency are distinct. A resident transparent albedo page
can replace a coarser mixed page and expose neutral relief.

Interactive orbit uses the greater of the pinned DSK and currently drawn
mesh radial surfaces as an eye-height floor. The renderer rechecks the
camera after a cut changes. The guard leaves frame-owned instrument poses
and mission state alone. It limits visual penetration during navigation.
The physical probe continues to report rounding, source uncertainty when
known, and the actual rendered-to-physical intercept difference on the
query ray. It reports unavailable while the pinned DSK is loading or
retrying. The visual root and page requests can start independently. Both
meshes share the selected basemap's registered pages during refinement.
When every page for that source is unavailable the two meshes draw relief.

The detailed mesh query is asynchronous. It walks the published v21 bounds
without camera input, reads only the necessary finest tiles, and builds
worker BVHs. The worker uses a 32 MiB estimated BVH budget and allows
four concurrent queries. Rendering and queries share pending downloads
and a 12 MiB compressed byte cache keyed by immutable asset URL.
Cancellation abandons the query and leaves shared reads available to other
consumers. Finite nearest-hit and sorted multi-hit queries distinguish a
miss from an asset error, an unachievable mesh tolerance, or a budget limit.
Representation error is about 8.8 mm relative to the source triangles.
A nearly tangent ray can incur a larger intercept-distance change. The
bound says nothing about the scientific uncertainty of OLA or registration.

Point Probe offers the v21 radial-intercept query and the exact pinned
196k-plate mission DSK. The reported intercept is measured from Bennu's
center. Bennu has no altitude datum for the probed mesh. A negative
camera reference height means the camera lies inside the selected
reference figure. Existing synchronous picks, measurements, instrument
intersections, and frame-owned navigation continue to use their existing
native or rendered geometry contracts. In particular, the radial camera
guard is an interactive constraint and the published instrument poses
keep their archived geometry and time semantics.

The browser test reads geometry coverage and shader residency separately
over interior silhouette pixels on rapid turns and when all non-root GLBs
fail. It also reads six synthetic fragment colors for longitude sign,
latitude orientation, both sides of 180°, and photographic fallback through
an albedo hole. The cold root outage uses the original DSK. One bounded
visual cache can remain dormant after the physical shape leaves the view.

## Basemap and solar visibility review

The USGS 25 cm MapCam science archive provides four separate Float32 I/F
products with unit scale and zero offset. The ISIS3 label for the measured
550 nm band gives a 250 m reference sphere, planetocentric latitude,
east-positive longitude, and a 180° central meridian, matching the
equirectangular convention of the PolyCam albedo grid. It has a 0.25 m
sample step and an explicit Float32 NoData sentinel. Its valid data spans
only ±64.945° latitude and covers 90.54% of directions by solid angle.
Resampling v6 onto the same grid found 10.07 percentage points of additional
coverage, all short of the poles. The shared projection establishes the
sampling convention. It does not verify point-by-point control between the
two reconstructions. MapCam's narrow 550 nm band measures a different
spectral response from PolyCam panchromatic (approximately 300 nm wide,
centered at 646 nm). Matching over an overlap would require the calibrated
PolyCam data and a color correction. The Clark et al. 1064 nm OLA result
is an infrared reflectance product scaled using MapCam x-band and an OVIRS
spectral correction. Its nominal grid is 16 pixels/degree with 60 cm
smoothing. The paper offers data on request, so we did not verify its
raster coverage or registration. These products are not mixed into the
viewer. [USGS MapCam archive](https://astrogeology.usgs.gov/search/map/bennu-osiris-rex-ocams-photometric-mosaics-25cm)
[USGS Float32 source](https://planetarymaps.usgs.gov/mosaic/Bennu/Bennu_OSIRIS-REx_OCAMS_Photometric_Mosaics_25cm_v2.zip)
[Clark et al., including PolyCam spectral response](https://doi.org/10.1016/j.icarus.2023.115563)

### Interactive paging and solar visibility

The December 8 recording showed cached WebP requests increasing during a
visually steady hold. Chromium reproduced the cycle after lowering the
texture target on a warm view and scrolling and dragging at DPR 2. During
a ten-second body-fixed playback hold, the reviewed build requested two
URLs 597 times and evicted 598 pages. The body-fixed eye remained fixed to
floating-point precision. The complete imagery target also remained
identical. Each frame loaded one missing sibling and evicted the ready
sibling from the other group. The evictor ranked both pages oldest because
neither was directly sampled in the drawn cut. Ready siblings now stay
resident while an active replacement depends on them. The radial pager
selects for a reduced budget immediately and retires its larger GPU
allocation when the active cover fits.

On the fixed DPR 2 run, the GPU pool returned to its 12 MiB target plus
the existing transition headroom. The oblique drag requested 33 photo
pages across 31 URLs and displayed level 5 on every sampled terrain pixel.
The reviewed build requested 337 across 32 URLs and displayed level 3
at its equivalent checkpoint. The body-fixed playback and surface-pivot
holds recorded zero requests, evictions, decode or upload changes. The
zoom reversal returned to level 5 with seven photo requests, each for a
different URL. The default-budget DPR 1 run also reached level 5 and
settled without additional imagery work on the same holds.

The targeted browser harness records full URLs and cache status, per-page
requests and releases, geometry loads and releases, GPU residency,
reservations, wanted and displayed levels, and the camera in body-fixed
coordinates. It drives real wheel events and drags, including slow
movement, a zoom reversal and an optional surface pivot. The painted
detail readback classifies screen pixels by displayed and desired level.
The exact original December 7 permalink has a separate browser replay.
The later recording supplies a range and visual landmarks but no exact
shareable pose.

Bennu uses a whole-body Sun-aligned orthographic shadow map with a coherent
cut from the registered OLA v21 hierarchy. The root covers missing
branches until every sibling in a replacement is resident. The traversal
also requests coarse Sun-facing off-screen casters. The depth map stores the caster tile
and its simplification estimate so a different LOD has to clear that
uncertainty before it can shadow a receiver. Same-tile samples use the
receiver-plane bias. Medium spans 600 m with 2,048 texels, for 29 cm map
sampling. With terrain shadows Off or a map unavailable, Natural still
blocks direct rays intersecting the verified 210 m solid interior.
Ambient and Flood retain their existing meanings.

Original photography follows the shared acquisition imagery display
rules. It keeps acquisition shading on the day side, with the existing
night-side gate. Simulated (approximate) applies current lighting over
that baked shading and can darken already shaded regions. Albedo and
neutral relief show the simulated shadows directly. The catalog's
surface basemap choices share the viewer's normal imagery source
details and are selectable before lazy geometry or imagery requests.

The browser test casts body-fixed rays against all 17,866,836 triangles
of the digest-verified v21 source at day, grazing, terminator and night
poses, at 950 m and 300 m from the center. It compares rendered v21
receivers with the v21 caster, the earlier v20 caster, and terrain
shadows Off. At night, the interior sphere covered every deep-night
sample, including all 784 sampled pixels in the close view. The synthetic
detached caster still agreed on all 14,400 samples. Close relief below
the map resolution and near the limb can still differ from source rays.
Among 3,720 sampled pixels, the reviewed renderer reduced false shadows
from 321 with v20 casters to 12 with v21. Missed shadows fell from 30
to 14. The Medium global depth and metadata targets use about 32 MiB.

### Close shadows and pixel interpolation

The close shadow pass adds a body-fixed, texel-aligned light-space window
over the global map. The surface pivot or the camera's center ray
against the closed root positions the window. The width changes in
discrete steps. Each caster cut covers a padded light-space volume that
extends upstream to the edge of the body. While a replacement loads, the
last complete cut continues drawing for its original window as the Sun
moves. If the Sun outruns the padding, the covered region recedes from
the edges and the downstream floor. Camera screen error selects the
receiver cut. The local map filters nine depth comparisons with
quadratic weights. The global map uses the same filter and integrates
over the projected pixel for footprints from one to two shadow texels.
Each comparison uses the caster ID and error from the same depth texel.

For close views, the shader blends local visibility from three overlapping
samples, four simulated seconds apart. The quadratic weights maintain
a continuous blend slope as the window advances. Sample directions
use the catalog's ephemeris and body orientation. Main lighting uses
the displayed epoch. The two overlapping maps are reused at the next
interval. If sample data is missing or a direction differs from the
current Sun direction by more than 3 milliradians, the local map uses
the current direction. The single global map uses the current Sun direction
at every distance and is reused when its inputs are unchanged. Global
map sizes are 1024, 2048 and 3072 for Low, Medium and High. Global-only
allocations are 8, 32 and 72 MiB, and peak close-view allocations are
14, 56 and 168 MiB, excluding geometry. Broad local windows reduce both
raster and caster detail. A new window can use its coherent parent cut
while finer tiles arrive. The extra targets are released away from the
close view. With a 48 m local window, Medium
samples at 4.7 cm. Acquisition-lit photography uses the global approximation
for uncovered relief. Simulated photography, albedo and neutral relief
can use the close map. Off releases the targets and retains the interior
occlusion test.

The recording-based test uses a repeatable oblique pose, in
`IAU_BENNU` kilometres. At 2000-01-01 12:48:43 UTC its eye is
`[0.110790512, 0.178481858, -0.129918008]` and it looks at
`[0.086372898, 0.182475928, -0.125662636]` with up
`[0.226082397, 0.477633566, 0.848971688]`. The recording gives
location and range. These coordinates reconstruct a nearby pose.
The comparison varies the clock to find a mixture of illuminated and
shadowed samples around the probe direction, then evaluates the same
784 source surface positions during camera motion and Sun motion.

With the settled 48 m Medium window and fixed Sun, small camera moves
changed zero classifications and did not redraw the local map. Over
the two-minute Sun sweep, local visibility had 221 unexpected flips
against 497 for the separate global-only output. The p95 distance to
a reference position on the matching side was 0.40 m for local
disagreements and 0.54 m for global-only. Direct jumps across the
local-window range and quality changes still switched some classifications.
This replay isolates body-fixed samples under controlled motion. It is
an approximation of the supplied recording.

The 06:58 recording used High shadows and changed the playback rate
from 1 to 3,600 simulated seconds per second. In a separate High-shadow
flyby at the reconstructed site, advancing the clock by one second per
frame, the original local window dropped out in 20 of 75 frames as the
replacement cut loaded. The guarded window stayed active in all 75. In
the fixed-camera shadow mask, single-frame reversals of more than 24
gray levels with neighboring frames within 16 levels fell from 7,906 to
2,570 pixel events across the sampled crop. Sustained changes in light
direction still move the shadows. The browser regression also withholds
a replacement cut and checks the local map inside and outside its
coverage guard.

The 07:07 recording used Medium shadows and kept its camera in the
Bennu-fixed frame. Replaying the supplied permalink reproduced the
same terrain. With the receiver geometry fixed, the 2× replay had 11
local shadow redraws over 120 frames on the previous renderer. The
shadow mask stayed nearly constant between redraws and changed sharply
at each redraw. With two-sample epoch interpolation, the largest frame-to-frame
change in a 1,360 × 850 shadow-mask crop dropped by 99% at 2× and 85%
at 60× (two simulated seconds per render at 30 fps). The 60×
replay used the local window in every frame, including 11 frames
awaiting a caster cut. Fast playback still changes the visible cast
shadows as the light direction advances. At 1,728 × 996 on an M4 Max,
median GPU time to draw the settled scene rose from 1.65 ms with one
shadow sample to 2.41 ms with interpolation, excluding shadow map redraws.

The 08:25 recording held the camera fixed with High shadows at 30×.
A 60 fps replay at that rate on the earlier permalink isolated a
pulse at the four-second sample boundaries. It persisted with a
fixed receiver cut and between caster-cut changes. Across 284 frame
intervals, a 650 × 387 shadow-mask crop had 4,293 short reversals of
more than 16 gray levels in both adjacent frames with the two-sample
blend and eight with the overlapping three-sample filter. The local map
was active throughout both replays. A shorter two-second interval
increased total mask variation in this comparison. The benchmark uses
the earlier permalink with the newer recording's speed and quality.

The 08:39 recording shows stepped shadow motion at 2× before switching
to faster playback. The comparison uses a separate fixed pose at the
recording's epoch (2000-01-01 14:49:32 UTC) and a radius of about 494 m.
The video shows the on-screen effect. Its exact camera pose could not be
recovered. At DPR 2 on the previous High path, the global map redrew only
three times in 120 changed-time frames at 2×. Those three redraws accounted
for all the observed large mask changes. Keeping the same caster cut and
rendering the current Sun direction on all 120 frames cut the largest
mask change from 464,414 to 20,494 summed gray levels. The three-sample
experiment reduced raster reversals further, but used 96 MiB and took
4.03 ms median per rendered frame versus 2.37 ms for one current-time map
at the same 2048 resolution on an Apple M4 Max. The test used the rendered
scene at 3,456 × 1,992 and measured redraws as part of each frame.
With the final High filter and caster cut, the same replay peaked at
25,864 summed gray levels, 94% below the threshold-based renderer.
The revised renderer changed on all 120 frames and the caster cut
remained fixed. Full-frame GPU timing went from 2.30 ms median and
2.74 ms p95 to 4.13 ms median and 5.87 ms p95, including redraws.
The settled caster count went from 50 to 138. Geometry transferred on
initial arrival went from 10.64 to 11.95 MB across 197 and 223 GLB
requests respectively. The subsequent warm replay made no additional
geometry requests in either version.

The whole-body caster traversal uses the larger of three shadow texels
or the projected receiver footprint, with hysteresis between footprint
bands. The whole-body cut includes offscreen occluders and steady Sun
motion cannot move tiles in and out of it. The linked basemap shader on
this run used 10 fragment samplers, down from 14, on a context with 16
fragment texture units. The orbital regression checks paused and moving
playback at the same epoch in global, blend and local views. It compares
fixed body-space samples to the v21 source rays, zooms across the local
limit in both directions, and checks the three quality allocations.

The warmed local Medium pass had a 0.21 ms median GPU timer result on
Apple M4 Max at the oblique test pose. The Low, Medium and High
allocation checks reached their stated budgets. Simulating a 512
texture-size ceiling capped close-view allocations at 8 MiB. The DPR 2
photo route also passed its 12 MiB page-pressure checks with zero
geometry and imagery requests during each hold, including 60× playback.
The imagery pager's measured update time at the route checkpoints was
0.2–0.7 ms, so no GPU feedback path was added.

Smooth and Nearest are selectable for each basemap before the pager
exists. The preference survives source switches, pager recreation and
scene reload, and viewer snapshots replay it. The Chromium stripe test
measured 6,391 interpolated pixels with Smooth and zero with Nearest in
the 80×80 crop for each source. Switching the control issued zero raster
requests.

Bennu's Normal albedo and Neutral relief use the published panchromatic
ROLO coefficients and normalized Lommel–Seeliger disk response in Natural
lighting. The source fit excluded incidence and emission angles above
82° and the 130° phase data. The display bounds the response outside
the fitted ranges. The 8-bit display stretch supports relative angular
photometry. It does not preserve absolute rendered I/F.
Simulated acquisition photography keeps its separate approximate
relighting. [Golish et al., Table 3](https://doi.org/10.1016/j.icarus.2020.113724)
[USGS 8-bit source and stretch](https://astrogeology.usgs.gov/search/map/bennu_osiris_rex_ocams_global_albedo_mosaic_6_25cm)

The Chromium worker matched intersection counts for 96 finite rays
against the original v21 triangles, including misses, grazing rays and
multi-hit rays. In the sampled radial, oblique and grazing classes the
p95 intercept differences were 2.6, 4.3 and 7.1 mm, with a 20.2 mm
maximum in the grazing class.

### Native product and compact texture audit

The PDS archive lists 800 native 5 cm DTMs and 200 native 20 cm DTMs.
The OBJ labels give center-of-mass Cartesian kilometres. Four inspected
FITS products contained finite Cartesian coordinates and over 99.98%
of grid cells recorded contributing shots. On three source OBJs near
the recording site, 8,192 radial samples per tile produced 0.28–0.33 m
p95 difference from the closed global v21 mesh and up to 5.69 m.
One 20 cm/5 cm pair agreed to 5.6 cm p95 in the sampled overlap, with
a 3.16 m maximum. The two 20 cm OBJs disagreed by 13.3 cm p95 and
6.18 m maximum. Radial discrepancies can grow at overhangs when the
first intersection switches facets. A clipped replacement would need
explicit boundary ownership, transition geometry and a watertightness
check before it could safely replace a closed renderer or query branch.
Run `node scripts/audit-bennu-dtm.mjs ORIGINAL_V21.glb LOCAL_DTM.obj …`
with the files in the PDS collection.
[PDS tilesets](https://sbnarchive.psi.edu/pds4/orex/orex.altimetry/data_derived_altimetry_lidar_tileset_models/global_tileset_models/)

A six-site overlap check used 24 m windows resampled to 25 cm. Undoing
the documented PolyCam display stretch for unclipped samples and
searching offsets within two metres per axis found best sample correlations of
0.22–0.72 and shifts that varied by site, from 0.5 to 2.7 m in magnitude.
MapCam was roughly 9.5× the inverse-stretched values in those windows.
This comparison does not identify the gain as a spectral conversion or
validate a common control net. The calibrated Float32 PolyCam product
was listed, but this endpoint returned HTTP 200 to the range probe for
the 1.26 GB object, so the overlap check used the documented quantized
stretch instead. OLA FITS plane 11 is a relative average of facet
returns, and OLA L2A requires pulse range and angle screening before
use as 1064 nm reflectance. Neither substitutes for calibrated
panchromatic polar data. The albedo holes continue to draw neutral
relief. [Calibrated PolyCam archive](https://sbnarchive.psi.edu/pds4/orex/orex.image_processing_v1.0/data_albedo/)
[OLA SIS](https://sbnarchive.psi.edu/pds4/orex/orex.ola/document/ola_sis_7.0.pdf)
[Altimetry SIS](https://sbnarchive.psi.edu/pds4/orex/orex.altimetry/document/altimetry_sis.pdf)

Direct typed-array RG8 uploads avoided the staging framebuffer error
in a detached 48-page trial on Apple M4 Max. The array used 8.5 MiB
versus 17 MiB for RGBA8. Uploading the same pages took 71 ms cold
and 25 ms warm for RG8, compared with 27 ms cold and 26 ms warm for
RGBA8, excluding image decode and canvas readback. The tested source
pages also included 31,374 non-gray valid pixels with up to 18 levels
of channel difference. A luminance-plus-coverage format would discard
those differences, so the renderer keeps RGBA8.

```sh
ASTEROID_INTERACTIVE=1 ASTEROID_DPR=2 ASTEROID_BUDGET_MB=12 ASTEROID_PIVOT=1 ASTEROID_VALIDATE_TRACE=1 ASTEROID_TRACE=/tmp/bennu-interactive.json CL_VIEWER_URL=http://localhost:5174 node scripts/test-asteroid-basemaps.mjs
ASTEROID_REPORTED_VIEW=1 CL_VIEWER_URL=http://localhost:5174 node scripts/test-asteroid-basemaps.mjs
ASTEROID_STATIONARY=1 CL_VIEWER_URL=http://localhost:5174 node scripts/test-asteroid-basemaps.mjs
ASTEROID_SHADOW=1 ASTEROID_V21_QUERY=1 ASTEROID_SHADOW_TEMPORAL=1 CL_VIEWER_URL=http://localhost:5174 node scripts/test-asteroid-basemaps.mjs
ASTEROID_SHADOW=1 ASTEROID_SHADOW_TEMPORAL=orbital ASTEROID_DPR=2 CL_VIEWER_URL=http://localhost:5174 node scripts/test-asteroid-basemaps.mjs
ASTEROID_INTERPOLATION=1 CL_VIEWER_URL=http://localhost:5174 node scripts/test-asteroid-basemaps.mjs
```

## Reproduction

```sh
bash scripts/fetch-near-earth-surfaces.sh
bash scripts/fetch-near-earth-surfaces.sh --maps
bash scripts/fetch-near-earth-surfaces.sh --references
bash scripts/fetch-near-earth-surfaces.sh --refinement
node scripts/compare-asteroid-shapes.mjs
node scripts/validate-irregular-mesh.mjs
CL_VIEWER_URL=http://localhost:5174 node scripts/test-asteroid-basemaps.mjs
CL_VIEWER_URL=http://localhost:5174 ASTEROID_PROFILE=1 ASTEROID_TRACE=/tmp/bennu-network.json node scripts/test-asteroid-basemaps.mjs
CL_VIEWER_URL=http://localhost:5174 ASTEROID_REPORTED_VIEW=1 node scripts/test-asteroid-basemaps.mjs
```

Use `ASTEROID_MODEST=1 ASTEROID_THROTTLE=1 ASTEROID_PRESSURE=1` for the
800 × 600 viewport, 20 Mbit/s down, 80 ms delay and reduced texture budget.
The profile runs both a cold and warm full orbit at two radii, zoom
reversals, oblique flight and site jumps. It records all request attempts
and bytes observed by Chrome DevTools, including worker requests.
Reported draw calls and triangles cover the entire viewer. Add
`ASTEROID_QUALITY=1` for 320 × 200 readbacks at 250 ms intervals. The
shader reports the displayed level, a desired level derived from the
least sampled direction at the actual viewport size, and page residency.
The target is 1.5 pixels per texel, limited by the source pyramid. The
trace reports 50% and 90% of the reference silhouette reaching target
and a center-weighted fraction. Geometry differences, missing pages,
the coarse map and transparent resident texels are reported separately.
The readback run omits frame-time statistics. `ASTEROID_REPORTED_VIEW=1`
opens the supplied Bennu permalink and applies two rounds of scroll and
drag input.

The two cube products are pinned under `cube-imagery/bennu-cube-photo/`
and `cube-imagery/bennu-cube-albedo/`, both at build `ocams-registered-v1`.
Their combined stored size is about 325 MB. The shipped viewer requests
pages proportional to the view. Geometry uses the pinned
`irregular-surface/bennu/ola-v21-ptm-cm-dense-v1/` tileset. Both asteroid DSKs use
the `kernels/near-earth-surfaces-423-baseline-v1/` products. The shared
catalog and source inventory preserve the paths and frames for mission
catalogs with separate trajectories.
[Shared asteroid catalog](../../../apps/viewer/test-catalogs/base/near-earth-asteroids.json),
[Source URLs and digests](../../../scripts/data-hosting/sources/bennu-surface.json)

## Performance measurements

Chromium with ANGLE Metal on Apple M4 Max, 1280 × 800 at DPR 1.
A fresh browser context ran the same camera path against the reviewed
renderer and the shared pager. Asteroid assets are broken out from the
rest of the Solar System startup. Wire totals include response overhead
where Chrome reports it. Browser cache hits and duplicate paths are
still counted as requests.

| Phase | Reviewed requests | Shared pager requests | Reviewed wire | Shared pager wire |
| --- | ---: | ---: | ---: | ---: |
| First orbital arrival | 335 | 119 | 13.70 MB | 8.94 MB |
| Second orbital revolution | 0 | 0 | 0 MB | 0 MB |
| First close revolution | 1,023 | 981 | 46.86 MB | 46.65 MB |
| Second close revolution | 1,026 | 532 | 3.73 MB | 0.17 MB |
| Full route | 4,015 | 2,856 | 101.10 MB | 63.79 MB |

The shared pager started 364 fewer mesh requests over the route and made
no further GLB requests after the first close revolution. The warm close run still started 532
page requests. Chrome served 527 from disk, so rebuilding evicted GPU
pages still costs decode and uploads. The first orbital photo cover
appeared at about 0.30 s and the first finer page at 0.38 s. The moving
close orbit reached level 4 after 2.76 s. The 800 × 600 test at 80 ms latency
and 20 Mbit/s reached the orbital cover after 2.07 s, and the six-second
cold close revolution did not reach level 4. This misses the proposed
one-to-two-second target in those conditions.

Frame times on the desktop were about 16.7 ms at p50 and 16.8 ms at p95
and p99 on most legs. The reviewed cold arrival reached 100 ms at p99.
The shared path still registered occasional long tasks on cold loads.
It peaked at 167 draws and 2.72 million submitted triangles for the
whole scene. The texture pool allocated about 97.1 MiB including the page
table, with about 72.9 MiB of decoded retained pixels. Mesh buffers in
the geometry cache peaked at 55.6 MiB. These counters exclude browser
process overhead, CPU BVHs and transient decoder or driver allocations.
The full path summed about 5.6 s of asynchronous image-decode elapsed
time and 2.4 s of upload calls over all pages. These are cumulative work,
including concurrent decode waits, so they cannot be added to frame time.

The coverage check found zero streaming holes across 1,182,624 interior
silhouette samples from the two rapid turns and forced child outage. At
Nightingale the measured 3 m radial camera clearance reached level 5,
with a 6 cm physical-to-rendered ray offset at the sampled location. The
25 m reference direction drew level 4 after level 1 in orbit.

An offline 512-pixel stack (global level 2) and 256-pixel stack (global
level 3) have the same maximum angular resolution. Sample builds of the
two rasters occupied 30.3 and 32.3 MB respectively. At the same GPU
budget the 512 layout holds roughly one quarter as many independently
evictable pages. The pilot uses 256. A compact RG8 experiment passed one
rendered run but intermittently failed staging framebuffer completeness
in the same browser, so the shipped array uses RGBA8. KTX2 would require
an array-compatible compressed upload path and per-device fallback.

### Quantized mesh and source bounds

The packer uses a common 1 cm lattice, signed-byte normals, glTF
`KHR_mesh_quantization` and the existing Meshopt compression. Mesh tiles
include quantization error in their geometric error and widen their
bounds. The validator decodes every tile, checks its bounds and every
mixed-LOD boundary, and optionally compares positions and normals to
the corresponding Float32 pack.

| Product | Tiles | GLB bytes | Decoded attribute and index bytes | Max position / normal change |
| --- | ---: | ---: | ---: | ---: |
| v20 Float32 | 421 | 37.2 MB | 67.2 MB | Reference |
| v20 quantized | 421 | 16.7 MB | 44.4 MB | 8.62 mm / 0.388° |
| v21 quantized control | 3,072 | 92.0 MB | 243.3 MB | 8.41 mm / 0.390° |

The original quantized v21 control requested
33.8 MB of GLBs on the first close revolution and 30.1 MB on the second.
Playwright's route override disables the browser HTTP cache for that
control. Quantized v20 requested 13.1 MB and reused the meshes on the
second revolution. The registration comparison above covers the two
authored mesh sources.

The tuned v21 hierarchy targets 32,000 triangles in the root,
16,000 through level two, and 8,000 at deeper parent levels. The root's
declared geometric error fell from 8.81 to 3.60 m, so it opens fewer
branches at orbital arrival. Quantization and mixed-seam validation
cover all 3,072 GLBs and 5,164,004 sampled points in the radial bounds.
The selected v21 product has 17,866,836 source triangles and
102.36 MB of GLBs. Both candidates below used native Chromium HTTP cache,
identical immutable response headers, photo only, a 1280 × 800 viewport
and the same camera route. Geometry wire transfer is shown in MB.

| Geometry phase | Quantized v20 | Tuned v21 |
| --- | ---: | ---: |
| Orbital arrival | 1.28 MB | 0.88 MB |
| First orbital revolution | 0.14 MB | 1.59 MB |
| Second orbital revolution | 0 | 0 |
| First close revolution | 13.06 MB | 14.34 MB |
| Second close revolution | 0 | 0.21 MB |
| Oblique leg | 0 | 2.79 MB |

Close-orbit p95 frame intervals were 16.7–16.8 ms for both, while the
geometry cache reached 33.6 MB with v20 and 44.2 MB with v21. Coarse orbital
imagery appeared in 194 ms and 205 ms. A separate run with GPU readbacks
measured displayed imagery against the 1.5-pixel target. On the final
frame of the 3 m hold, v21 met the target on 92.8% of pixels, compared
with 79.8% for v20, with no absent pages in either sample. At the end of
the warm moving close orbit, v21 reached 77.2% and v20 reached 82.9%.
The lowest held-view declared geometry errors represent quantization
and mesh simplification estimates, not absolute accuracy. V21 lowers
the largest error in the 3 m cut from 3.74 m to 2.03 m. The v20 DSK
continues to own scientific geometry queries and spacecraft trajectories
are independent of which mesh is displayed.

Cube-page radial bounds union the contributions of every triangle across
the source leaves and all simplification cuts. A conservative face
projection includes page crossings and all radial intersections. The
result includes quantization and rounding margins. Page-distance and
visibility tests use the resulting Cartesian box independently of the
resident geometry. The validator checked 851,208 decoded v20 points
and 4,634,676 v21 points against the page hierarchies.

Using the local bounds with the full stationary detail target throughout
motion pulled more high-resolution imagery into view. The final pager
temporarily requests broader cover during fast turns and resumes the
stationary target after the camera settles. An exact WebP alpha audit of
the earlier run found five fully empty albedo pages totaling 2.2 kB on
the wire. Every other requested albedo page had some partial coverage.
Offline page-level opacity would therefore save little for this route.
The pager retains exact alpha checks and a 96 MiB texture target.

| Desktop phase | Shared pager before tuning | Quantized mesh and motion-aware paging |
| --- | ---: | ---: |
| First orbital arrival | 8.94 MB | 7.51 MB |
| First close revolution | 46.65 MB | 25.60 MB |
| Second close revolution | 0.17 MB | 0.13 MB |
| Full route | 63.79 MB | 44.58 MB |

The warm orbital revolution still made zero asteroid requests. The warm
close run started 534 page requests and evicted 534 entries. Cumulative
decode and upload elapsed time in that leg was 1.09 s and 0.49 s.
The texture pool still allocated 97.1 MiB and retained up to about
72.9 MiB of decoded imagery. The geometry cache peaked at 32.1 MiB.
Close-orbit frames measured 16.7 ms at p50 and 16.8 ms at p95/p99,
with pager updates at about 3.4 ms p50 and 4.4 ms p95 during the cold
close revolution. Cold-start long tasks remain. The initial coarse
orbital view appeared at 0.62 s in this desktop run.

The 20 Mbit/s, 80 ms run reached the 1.5-pixel target on 50% of visible
pixels at 1.06 s into the cold close revolution. It did not reach 90%
within six seconds. The warm close revolution reached 90% at 5.14 s.
No sampled pixels lacked a resident virtual page after orbital arrival.
The root-silhouette test recorded 176 depth-coverage disagreements
across the close, zoom and oblique phases out of about 4.51 million
interior samples in those phases. A coarse root silhouette can differ
from a mixed-LOD surface, so those samples do not certify continuous
hole-free coverage. The supplied permalink and two rounds of mouse
input produced five root-silhouette differences on the cold run and
zero on the warm run, with resident imagery at every rendered sample.
At three sites selected by a 16,384-ray source comparison, the browser
test approached the coarse DSK from outside and checked the air gap
against the actual committed triangles. The largest observed
rendered-to-physical difference was 7.90 m. All approaches cleared the
drawn surface by at least 2 m.

Nine sampled level-5 directions per source, including both sides of
180°, a normal-albedo gap, Nightingale and Roc Saxum, agreed with the
original raster coverage at those points. Median absolute DN differences
were 6 for albedo and 2 for photography. The check compares nearest
stored pixels and includes resampling and WebP differences.

### Native replay of the 13:52 Bennu report

The portable pose is replayed at ET 13872.593600014807 with Bennu selected
and tracked in body-fixed navigation, 59° FOV, Natural lighting, Simulated
imagery, Original photography, and High terrain shadows. The browser
viewport is 984 × 540 CSS pixels at DPR 2, giving a native 1968 × 1080
framebuffer. The review supplied the exact pose, speed, framebuffer size
and shadow quality. The local recording was unavailable for independent
confirmation of the remaining appearance settings.

At this pose the camera is 328.19 m from the center. The global map is
3072² and the local window is 192 m wide with three 1024² time samples.
The maximum local contribution is 0.7842. With the actual streamed
receiver meshes and caster cuts held fixed, neither a paused Sun nor
shadows-off material lighting produced any brief reversals above 12
grayscale levels. Advancing the Sun in the same fixed camera and terrain
produced reversals in global-only and blended output. Disabling the
cross-tile geometric error made them worse. A 6144² exact-current-time
global raster improved spatial agreement with the source rays but did not
remove the reversals. Raising the local window to 2048² improved the
blended mask in an experiment, with 168 MiB of shadow textures versus
96 MiB at the reported view. The experiment did not justify that
allocation.

Both paths integrate over the projected receiver footprint. The global
map adds support along the depth gradient at grazing angles, fading the
extra support out where a shadow texel already covers many display pixels.
For footprints wider than two texels, the normalized taper keeps the
filter continuous within four taps per axis. Bias, temporal sample count,
caster cuts, and atlas sizes are unchanged.
Tests use unscaled mask and color pixels from the viewer, and project a
grid of body-fixed points into the actual image and local windows. The
source reference uses the original OLA v21 mesh BVH and the diagnostic
raster uses the same rendered geometry with a 6144² global map.

```sh
ASTEROID_SHADOW=1 ASTEROID_SHADOW_TEMPORAL=native ASTEROID_DPR=2 \
  CL_VIEWER_URL=http://localhost:5174 node scripts/test-asteroid-basemaps.mjs
```

Set `ASTEROID_CAPTURE_DIR` to an existing directory to save native color,
blended visibility, and reference visibility frames. An uncompressed
two-second comparison at 60 simulated seconds per real second counted
243 → 58 short color reversals on the same native crop and fixed cuts.
Over 388 frames, the color count fell from 2,453 to 798 and the
blended visibility count from 1,162,925 to 728,523.
The mixed visibility mask still shows residual short reversals. The
metric counts opposing pixel changes and includes some real edge motion,
so it is used alongside comparisons with the source rays, the reference
raster and fixed-Sun controls.

At this view, independent GPU queries on an Apple M4 Max measured
24.2 → 30.6 ms median and 43.7 → 64.6 ms p95 for the complete frame with
shadow redraws. There were 10 fragment samplers, 96 MiB of shadow
textures, and no additional warm geometry requests in either replay.
The six-tap experiment cost about 43 ms at the median and was dropped.

Across 17,864 source comparisons in the updated native replay, blended
visibility disagreed with the source ray in 3.44% of samples. The 6144²
current-time diagnostic disagreed in 3.36%. A fixed-Sun dolly crossed the
local cutoff in both directions and changed at most 2.4% of the sampled
body-fixed receiver classifications on any leg.

#### Native performance and temporal reference

The follow-up to e6fd29d keeps the current-time whole-body raster and
the bounded local time samples. Window selection considers the expected
gain in texel spacing or caster error. At the reported view those
spacings are 19.53 cm global and 18.75 cm local. The local caster
tolerance is about three times finer, and the temporal window made a
substantial difference in the matched color output. Give the local
window full weight on its covered interior and sample the global map
through the feather and outside it. The broad window uses four
bilinearly weighted depth comparisons per local sample when its
estimated receiver pixel footprint fits in a shadow texel. Close
windows and broad windows with larger receiver footprints retain the
footprint filter. Separate thresholds keep a small dolly from switching
filters repeatedly.

On the Apple M4 Max at 1968 × 1080, independent GPU queries measured the
following frame costs over 121 frames with current-time redraws and
identical fixed cuts. The caster cut contained 1,306,760 triangles.

| Renderer | Median (ms) | p95 (ms) | p99 (ms) | Shadow textures |
| --- | ---: | ---: | ---: | ---: |
| Previous mixed renderer, e6fd29d | 31.6 | 61.6 | 62.7 | 96 MiB |
| Updated mixed renderer | 12.8 | 23.0 | 23.3 | 96 MiB |
| Global-only control, 3072² | 12.1 | 22.4 | 23.0 | 72 MiB |
| Shadows off | 1.3 | 5.1 | 7.2 | 0 MiB |

Separate queries put the global draw at 0.34 ms median and 0.53 ms p95.
The local depth draws together cost 0.40 ms at p95 across all frames,
including frames reusing their local textures. The receiver pass
accounted for most of the cost and the long tail. The median is within
the 16.7 ms frame budget. The p95 remains over that budget. The renderer
links ten fragment samplers and allocates the same shadow memory as the
previous implementation. A second hardware GPU was unavailable.

Over 388 unscaled color frames this run counted 802 → 763 short
reversals. At the same pose over 121 frames, the previous mixed color
render had 58 reversals and the 3072² global-only control had about
1,200. Raising the global raster to 4096² or refining its coherent caster
cut to 2.55 million triangles increased this count. Replacing the three
time samples with one current-time 2048² local raster also increased it.
A WebGL directional BVH prototype for the same complete global cut
substantially reduced reversals but took 149 ms median at full
resolution, roughly 66 MiB of texture data, and 550 ms for the
synchronous build and packing. The production path uses the raster
representations. The prototype measured a fixed geometry cut and a
single offset ray per fragment. Screen-space reconstruction from a
lower-resolution ray pass would need separate edge and residency
validation.

For the new temporal comparison, trace nine subpixel rays per receiver
at every displayed epoch on both full OLA v21 and the committed render
cuts. Use the same unscaled visibility readbacks and a separate
normalized local visibility and weight view. Linear half visibility is
188 in the native sRGB capture. The spatial grid disagreed with the
source on 2.50% of 17,864 samples. The targeted trace included 28
receiver pixels, 22 joint source/geometry boundary motion observations,
and 2,042 frame samples where both references agreed throughout the
pixel footprint. The updated blend had 42 false short reversals on
these stable samples versus 317 in the global-only control. Through the
fixed-Sun zoom reversals, no leg reclassified more than 3.2% of the
sampled receiver pixels.

For example, at displayed pixel (132, 493), both references occluded all
nine rays over three successive epochs. Receiver tile 38 stayed behind
caster tile 37, about 1.24 m along the center ray. The global mask still
read 69, 104, then 79 in a separate tap capture. At shadow texel
(2068, 2491), the middle caster depth was 193.852 m along the light camera
depth range. The receiver comparison depth was 194.366 m after slope
and 0.146 m base bias. The 0.56 m cross-tile allowance changed this tap
to lit. A frame later, the margin exceeded the allowance and the
comparison returned to occluded despite the tap then carrying more
weight. The plane slopes stayed near −0.73 and −0.68. The blocker edge
shifted across the light grid as the Sun moved, with slope and tile
error affecting the comparison near that edge. The measured tap depths,
weights and classifications reconstruct those three sRGB values.

The native command above checks source agreement, stable-footprint
false reversals, native color reversals, normalized local coverage, and
allocation and zoom bounds. Set `ASTEROID_SHADOW_CLIP=1` with
`ASTEROID_CAPTURE_DIR` to write the complete two-second color, paused
and shadows-off sequences. On a matching hardware configuration,
`ASTEROID_SHADOW_GPU_BUDGET=16.7,25` also asserts median and p95 GPU frame
budgets in milliseconds. Timing uses separate frames without
synchronized diagnostic readbacks.

#### Overlapping LOD depth comparisons

Tile 37 is the ancestor of tile 38 in the captured cut. A neighboring
rock can cast a real shadow even when both tiles cover the same part of
the source mesh. The comparison now uses the original depth test across
separate branches of the hierarchy. For overlapping LODs it preserves
the allowance near coincident surfaces, then fades it across the outer
half of the caster's declared error range. The range comes from the
packer’s simplification and position errors. It is a rendering
tolerance and does not establish a light-space error bound at grazing
angles. Depth, coverage path, and error are sampled at the same texel.

At (132, 493) the middle tap at (2068, 2491) now has 7.4% visibility
instead of 100%. Its depth, slope, bias and 9.5% filter weight are
unchanged. The global sRGB sequence changes from 69, 104, 79 to
69, 64, 79. The production blend has full local coverage there and
still reads 42, 59, 74. The synthetic WebGL fixture also separates a
genuine neighboring blocker from a raised overlapping parent and
checks partial visibility within the transition.

The native replay now traces regions independently selected from both
renderers, a regular grid, and advancing and receding edges. For
covered receivers it compares local rays at the displayed epoch and at
the actual three raster epochs. In one run, 41 short production-mask
reversals remained over 3,910 triplets whose source, committed geometry
and temporal coverage agreed. The blended spatial disagreement was
2.46% over 17,875 samples. The most difficult blend-selected triplets
still include sustained classification errors and a peak reversal of
28 sRGB codes. Two examples persist in the matched tap captures:

- At (225, 214), all local maps indicate shadow over frames 109–111.
  Global raster visibility varies from 5.4% to 8.5% to 2.8%. Local
  weight also drops from 60% to 51% as the frozen coverage ages, giving
  the erroneous global result more influence. The frozen-cut replay
  isolates raster behavior and does not measure the live cut refresh
  at this point.
- At (628, 896), all nine current-time local and source rays see
  sunlight. The local rasters at ET 13952, 13956 and 13960 give 62%,
  0%, and 88% visibility. At ET 13956 the highest-weight local tap
  (80.5%) compares 273.910 m against 274.011 m and remains occluded
  without LOD allowance. The changing time weights over those
  different grid results reproduce the pulse in the fully covered
  region. Removing cross-tile bias would leave that tap occluded.

The receiver shader computes body-fixed derivatives before branching,
then projects them only for contributing shadow maps. It bypasses
filtering when the fragment has zero direct lighting or the interior
sphere already establishes night occlusion. The diagnostic modes
retain their full visibility output. At the exact native pose the
matched M4 Max measurement went from 12.69/23.14/23.80 ms to
10.38/18.43/18.79 ms median/p95/p99, including redraws and using the
same committed cuts. Attachment residency stayed at 96 MiB. The p95
remains above 16.7 ms. No second hardware GPU was available.

Over 388 matched color frames at 60×, short reversals fell from 760
to 446. The 181-frame 2× replay went from three to zero. The 91-frame
wider 365 m view, with global shadows only, went from 2,006 to 1,459.
The 91-frame close permalink at ET 667.6588 and 2× went from two to
zero. These captures used High terrain shadows, Natural lighting,
Simulated imagery lighting, and Original photography. The pose and
epoch came from the permalink. Appearance was reconstructed from the
review because the permalink does not store those settings. The
before/after captures hold the same committed geometry to isolate
shading. A separate 388-frame replay with live tile updates counted
132 → 76 short color reversals with zero committed cut changes in
either run. The native test also runs a fixed-Sun dolly through the
coverage transition and checks visibility from each camera before
counting source classifications. Low, Medium, and High playback are
tested separately. On the 346 → 365 m leg the local window retired,
and 16 of 542 sample classifications changed. Of the source-qualified
changes, 11 became incorrect and five became correct. The reverse leg
reproduced the opposite counts. The broad filter stayed stable up to
the coverage cutoff on this dolly.
