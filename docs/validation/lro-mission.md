# LRO full-mission performance and validation

## Full-mission reduction

All 2,548 source kernels (716.8 GB) were processed with zero invalid outputs.
Sizes are decimal GB. Reduced sizes are before packaging, and compressed
sizes cover kernel objects. Retention percentiles use each input
file as one observation. The pointing p99 is the percentile of the per-file
CSPICE maxima. Each file uses deterministic probes at boundaries, in gaps
and between original knots.

| Family | Inputs | Source GB | Reduced GB | Compressed GB | Median / p95 retained | p99 / max CSPICE error |
| --- | --- | --- | --- | --- | --- | --- |
| LRO SPK | 68 | 0.530 | 0.530 | 0.450 | — | — |
| DE421 SPK | 1 | 0.017 | 0.017 | 0.016 | — | — |
| Bus | 683 | 322.724 | 9.237 | 8.228 | 1.82% / 10.46% | 8.9969″ / 8.9999″ |
| LROC | 208 | 3.171 | 3.171 | 1.787 | — | — |
| Diviner | 208 | 42.323 | 0.412 | 0.036 | 0.87% / 1.06% | 0.0000″ / 0.0000″ |
| Solar array | 683 | 173.987 | 0.259 | 0.158 | 0.05% / 0.33% | 53.9960″ / 53.9981″ |
| High-gain antenna | 683 | 174.034 | 0.603 | 0.421 | 0.33% / 0.45% | 53.9986″ / 53.9991″ |
| Supporting kernels | 14 | 0.005 | 0.005 | 0.002 | — | — |

The bus file with the highest retained fraction is
`lrosc_2009170_2009172_v01.bc` from commissioning.
It retains 71.8% of its knots and shrinks from
55.4 MB to 39.8 MB before gzip.
The lossless Diviner merge retained identical angle solutions in the CSPICE
probes. The thinned type-3 files retain the archive interpolation type and
angular velocity records at the retained knots. The angular tolerance applies
to orientation. Use archive-native kernels when the original angular
velocity values are needed.

## Prepared full-mission product

The complete package contains 7,353 files totaling 11.223 GB. Its coverage
manifest is 6.96 MB raw and 764 kB gzipped. Packaging used an 8 MB split
threshold and a 4 MB target for whole segments. Bus CK chunks compressed
to a median of 3.27 MB, a p95 of 5.54 MB and a maximum of 5.57 MB.
The larger chunks preserve individual segments. LROC chunks were at most
2.96 MB compressed.

Build `lro-v1` passed public verification, including SHA-256 checks of
coverage, kernel objects and native segment indexes. [Public coverage manifest](https://data.aaronplave.com/streamed-kernels/lro-mission/lro-v1/coverage.json)

## Native NAC acquisition

The test product is `nac.m110636472lc`, from 2009-10-20 00:06:45.108 to
00:07:07.295 UTC. The archive CK SHA-256 starts with `1feea73a19fe`. The
native path made two Range requests for 6,409,040 bytes (one DAF record and
one segment), and took 4.52 s in the measured run. The repacked segment
produced bit-identical orientation at all 400 checked epochs relative to
the whole archive CK. Maximum published-to-native orientation difference
was 5.79″ and position difference was 0 m. The browser inspector samples
five epochs and reported a maximum of 2.00″ for those samples. That figure
came from a matrix-norm formula applied to quaternions, which under-reports
the angle by a factor of about 2.8. The inspector now measures the quaternion
angle and reports the largest sampled difference. The browser figure needs a
rerun.

## Mission activity provenance

The reconstructed `lrorg_2009169_2010001_v01.bsp` and
`lrorg_2011348_2012077_v01.bsp` provide the orbit-change estimates.
The insertion periapsis minimizes distance to the Moon's center on a
30 s grid. The maneuver intervals use the Moon-relative velocity
difference across each 30 s step, with the two-body lunar acceleration
removed (GM 4902.8 km³/s²). Steps above 0.03 m/s² mark the large orbit
changes. These are approximate timing markers from the reconstructed
trajectory. NASA's orbit history gives the mapping orbit entry date as
September 15, 2009 and the frozen orbit transition as December 11, 2011.
[NASA LRO long-term orbit history](https://ntrs.nasa.gov/api/citations/20230010952/downloads/Mesarch_LROLongTermOrbit_Preprint_20230727.pdf#page=2)

The 2026 meta-kernel chooses `lro_clkcor_2026259_v00.tsc`. Its 34,175
correlations include every epoch from the 2025351 and 2026077 kernels.
Each earlier table differs only at its terminal record's extrapolation
rate, which the newer table replaces with a fitted rate.

## Browser acceptance

The full-mission product passed in Chromium with ANGLE Metal on an Apple
M4 Max. Live LRO states agreed with eager CSPICE to the reported
precision in 2009, 2014, 2025 and 2026 and on both sides of a 2009 bus CK seam. At
epochs with attitude, the five checked transforms for the bus, solar array,
antenna, left NAC and Diviner were identical in the two pools. Diviner's
rendered boresight followed the eager transform while its gimbal moved
relative to the bus.

A held bus request left the new position available and attitude pending.
A second seek canceled it and moved to a real attitude gap near launch,
where the bus rendered as a marker and the articulated models were hidden.
Turning off both articulated parts removed their CKs from the paused
playback plan after 30 seconds. Playback crossed the bus seam in both
directions at 100×. Discovery reported the archived NAC exposure start
and end and left the clock parked while resolving native geometry.
Replay then opened the live left NAC view at the acquisition epoch.

At a parked October 2009 epoch, the streamed timeline plotted a four-hour
range profile from March 2010 with 452 samples and no missing points.
Event Finder reported two closest approaches in that window, both matching
eager CSPICE at the reported precision. The clock stayed parked.

| Measurement | Full-mission local run |
| --- | --- |
| Cold scene / five frames ready | 6.24 s / 6.83 s, 61.55 MB transferred |
| Warm-process navigation, five frames ready | 5.20 s, 65.00 MB transferred |
| Position ready during held bus request | 0.56 s |
| Startup residency | 28 kernels, 66.05 MB decoded with 44.60 MB windowed |
| Chromium JavaScript heap at startup | 545.47 MB |
| Incremental articulation at the NAC epoch | 2.54 MB of compressed array and antenna working-set CKs |
| Native NAC inspection | 11.35 s including published and native poses, 6.41 MB over the archive route |
| Bus seam playback | 0.62 s each way for at least 60 seconds of simulated time |

A return seek to the NAC epoch after the held request took 0.61 s
and transferred 16.92 MB. The subsequent nearby and seam seeks transferred
0.00 MB in total. Seeks to 2014 and 2026 transferred 16.10 MB and 43.88 MB.
Browser transfer numbers use Resource Timing. JavaScript heap is a
point measurement and excludes GPU allocation.

The production viewer build also loaded the verified R2 assets in Chromium
under the production origin. Position and all five attitude frames became
ready at the 2009, 2014, 2025 and 2026 test epochs. The four seeks took
0.93–3.41 s from the time each seek was requested.

## Instrument view and main view independence

`node scripts/test-instrument-views.mjs http://localhost:5240 OUTPUT` reads
the rendered pixels of both views. Results below are from Chromium with
software rendering (SwiftShader) at 960 × 640 against the public `lro-v1`
kernels. They have not been repeated on GPU hardware. "Changed" is the share
of image pixels that differ by more than 16 of 255.

At a fixed time the main camera moved beside the instrument's ground track, far
away, to the opposite side, close to the surface elsewhere, and to a view with
the Moon behind it.

| Feed | Before: changed, worst pose | After |
| --- | --- | --- |
| WAC, 2025-01-15 00:00 UTC, shadows off | 95.8% (black) | 0% |
| WAC, 2018-04-07 05:26 UTC, shadows high | 20.5% | 0% |
| NAC Left, NAC Right, 2025-01-15 00:00 UTC | No image drawn | 0% |
| Bennu PolyCam, 2019-03-21 19:27:34 UTC | 0% | 0% |

![WAC feed at one time with the main camera in three places, before and after](lro-mission/instrument-views-wac.webp)

Opening the instrument used to stamp a black quadrilateral on the lit Moon in
the main view, because both views shared one shadow map placed for the
instrument.

![Main view with the instrument open, before and after](lro-mission/instrument-views-main.webp)

The image of a line sensor shows its surroundings with the line outlined.

![NAC feed, before and after](lro-mission/instrument-views-nac.webp)

| Seek (UTC) | Sun at image center | Feed |
| --- | --- | --- |
| 2025-01-15 00:00 | 23° above horizon | Lit terrain |
| 2012-09-16 00:00 | 40° below horizon | Black. This is lunar night, and the panel says so |
| 2018-04-07 05:26 | On the terminator | Lit and shadowed terrain |

Every one of 121 rays through each image met a drawn terrain tile, and the warm
repeat of a seek matched the cold one exactly. Playing at 10× for 30 s of
wall time while the main camera jumped between the five positions, the feed's
mean brightness never moved by more than 3.2 of 255 between samples.

The second view shares the terrain, imagery and request limits of the first. The
WAC runs ended with 45–75 MB of imagery and 15–17 MB of terrain resident, against
537 MB limits for each. With terrain shadows on, the instrument adds one more
shadow set of the same fixed size, released a few seconds after it closes. With
no instrument open, images, draw calls, triangles and requests were identical to
the previous version, with shadows on and off.

The surface tile set of a mission site (`surfaceTiles`) is still selected for the
main camera only, and is not drawn in instrument views.

The [LRO guide](../lro-mission.md) contains the build, acceptance and release
commands.
