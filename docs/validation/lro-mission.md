# LRO full-mission performance and validation

## Reduction snapshot

The active reduction had completed 777 of 2,548 sources
(191.9 GB of 716.8 GB) when this snapshot was taken.
The ledger had 0 invalid entries. The table covers completed inputs.
Sizes are decimal GB before packaging. Retention percentiles use each input
file as one observation. The pointing p99 is the percentile of the per-file
CSPICE maxima. Each file uses deterministic probes at boundaries, in gaps
and between original knots.

| Family | Inputs processed | Source GB | Reduced GB | Median / p95 retained | p99 / max CSPICE error |
| --- | --- | --- | --- | --- | --- |
| LRO SPK | 22 / 68 | 0.176 | 0.176 | — | — |
| DE421 SPK | 1 / 1 | 0.017 | 0.017 | — | — |
| Bus | 175 / 683 | 65.723 | 0.630 | 0.58% / 2.29% | 8.996″ / 8.997″ |
| LROC | 67 / 208 | 1.007 | 1.007 | — | — |
| Diviner | 68 / 208 | 13.605 | 0.125 | 0.83% / 0.88% | 0.000″ / 0.000″ |
| Solar array | 214 / 683 | 55.361 | 0.086 | 0.06% / 0.34% | 53.998″ / 53.998″ |
| High-gain antenna | 216 / 683 | 55.989 | 0.200 | 0.35% / 0.46% | 53.999″ / 53.999″ |
| Supporting kernels | 14 / 14 | 0.005 | 0.005 | — | — |

The least compressible bus file so far is `lrosc_2009170_2009172_v01.bc` from commissioning.
It retains 71.8% of its knots and shrinks from
55.4 MB to 39.8 MB before gzip.
The lossless Diviner merge retained identical angle solutions in the CSPICE
probes. The thinned type-3 files retain the archive interpolation type and
angular velocity records at the retained knots. The angular tolerance applies
to orientation. Use archive-native kernels when the original angular
velocity values are needed.

## Prepared development product

The browser fixture contains 131 source kernels packaged into 216 entries,
with 597 MB decoded and 348 MB of compressed kernel objects. Its coverage
manifest is 271.2 kB raw and
34.5 kB gzipped. The largest compressed CK
chunk in this fixture is 3.68 MB.
The full product uses an 8 MB split threshold and a 4 MB target for whole
segments. Measure the final manifest and chunk distribution after the
reduction completes.

A separate local rehearsal prepared these same 131 inputs through the
complete-product path and passed the publisher's dry run. A local HTTP
publication also verified all 308 objects, including the segment indexes.
The publisher refuses the original partial coverage manifest.

## Native NAC acquisition

The test product is `nac.m110636472lc`, from 2009-10-20 00:06:45.108 to
00:07:07.295 UTC. The archive CK SHA-256 starts with `1feea73a19fe`. The
native path made two Range requests for 6,409,040 bytes (one DAF record and
one segment), and took 4.52 s in the measured run. The repacked segment
produced bit-identical orientation at all 400 checked epochs relative to
the whole archive CK. Maximum published-to-native orientation difference
was 5.79″ and position difference was 0 m. The browser inspector samples
five epochs and reported a maximum of 2.00″ for those samples.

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

The 2009 development product was checked in Chromium with ANGLE Metal on
an Apple M4 Max. Live LRO states agreed with eager CSPICE to the reported
precision at separated epochs and on both sides of a bus CK seam. At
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
range profile from March 2010 with 468 samples and no missing points.
Event Finder reported two closest approaches in that window, both matching
eager CSPICE at the reported precision. The clock stayed parked.

| Measurement | 2009 development run |
| --- | --- |
| Cold scene / five frames ready | 3.22 s / 3.99 s, 49.47 MB transferred |
| Warm-process navigation, five frames ready | 3.89 s, 49.47 MB transferred |
| Position ready during held bus request | 0.32 s |
| Startup residency | 24 kernels, 60.83 MB decoded with 39.38 MB windowed |
| Chromium JavaScript heap at startup | 436.85 MB |
| Incremental articulation at the NAC epoch | 2.54 MB of compressed array and antenna working-set CKs |
| Native NAC inspection | 43.45 s including published and native poses, 6.41 MB over the archive route |
| Bus seam playback | 0.63 s forward, 0.61 s reverse for at least 60 seconds of simulated time each |

A return seek to the NAC epoch after the held request took 0.36 s
and transferred 16.92 MB. The subsequent nearby
and seam seeks transferred 0.00 MB in total.
Browser transfer numbers use Resource Timing. JavaScript heap is a
point measurement and excludes GPU allocation.

The full-mission timing and transfer measurements require the completed
archive product. The local validation job is queued behind the reduction.
The [LRO guide](../lro-mission.md) contains the build, acceptance and release
commands.
