# OSIRIS-REx source and replay checks

The [viewer guide](../../osiris-rex.md) covers navigation. This record identifies the products and checks behind the catalog.

## Navigation and pointing

- **Ephemeris** uses NAIF SPK target `-64` in J2000, expressed relative to Sun, Bennu (`2101955`), or Earth (`399`) for the corresponding catalog arcs. The [kernel recipe](../../../scripts/osiris-rex-kernels.json) identifies every source by file, UTC interval, center, and SHA-256. Coverage in the viewer is September 9, 2016 at 07:00 UTC through September 24, 2023 at 18:00 UTC. The launch activity is a reported event in the pre-coverage interval. The early cruise and survey navigation deliveries combine orbit determination and predict intervals. Treat source transitions as solution changes, including an 18.1 km transition in September 2017 and a 1.28 km transition in March 2019. The 2023 merged cruise kernel is a delivered multi-arc solution, and the final Earth encounter is the later OD383a reconstruction. [NAIF SPK archive](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/spk/)
- **TAG** uses OD294 for the descent, then the short OD294 reconstruction beginning at the GNC time of touch, followed by OD297 post-TAG navigation. The OD294 comments record the first Checkpoint burn at 21:28:20.416 UTC and the first Matchpoint burn at 21:39:25.793 UTC. There is a 15.7 m solution step at the handoff around 21:51:04 UTC. The step belongs to the source splice. [OD294 descent label](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/spk/orx_200827_201020_201020_od294_v1.xml) · [Contact reconstruction label](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/spk/orx_201020_201020_201020_od294_v1.xml)
- **Pointing** uses FK `orx_v14.tf`, clock `orx_sclkscet_00093.tsc`, the archived type-3 reconstructed CKs, and the `ORX_SPACECRAFT` frame for the OCAMS and articulated array prediction chains. The separate `ORX_DISPLAY_BUS` CK serves the spacecraft mesh and its fixed illustrative attachments. Coverage sources and optical windows are listed in the recipe. The TAG array CK records both inner and outer gimbals for each array (`-64017/-64012` and `-64027/-64022`). The FK defines TAGSAM frames `-64053/-64055/-64057`. The current PDS CK listing and sampling metakernel supplied no matching flight CK file for those frame IDs. [Frame kernel](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/fk/orx_v14.tf) · [CK inventory](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/ck/) · [2020 metakernel](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/mk/orx_noola_2020_v06.tm)
- **Capsule** uses target `-64090` with an independent Earth-relative OD383a SPK from 10:41:55 UTC and a later LaRC descent/landing reconstruction furnished at higher priority in their overlap. The original EDL product supplies geometric states through 14:55:34.822 UTC. The archived `ORX_SRC` FK frame describes the *attached* capsule. The free-flying marker uses position only. [Separation and coast SPK label](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/spk/src_230924_230924_230930_od383a_v1.xml) · [EDL reconstruction label](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/spk/src_230924_230924_231027_edlp_v1.xml)

The builder preserves the archived winner at each shared segment epoch. The incoming recipe product owns the exact handoff between products, including TAG contact. The endpoint of the last product remains covered. After writing and re-furnishing the compact SPK, the verifier compared 5,809 states across 45 boundaries and independent interior epochs. The probes straddle each boundary at the neighboring representable ETs and at ±1 ms. Four probes sit outside the curated interval. The largest measured position and speed differences were 4.820 m and 0.0399 m/s. These probe results measure the effect of compaction. Source uncertainty and solution changes are additional. All 45 catalog trails stay within their supplying SPK segments.

The display CK fits the archived quaternions and angular velocities at native CK knots and tests the attitude at intervening half-steps. It keeps the original interpolation intervals, source order and native knots around the declared exposures and contact. The visual fit targets 0.05° and 0.0002 rad/s. Across 85,366 re-furnished queries, including the fastest native rotations and their neighbors, maximum differences were 158.52 arcsec and 0.00018 rad/s. All 54 uncovered queries stayed uncovered. OCAMS retains its native frame chain and separate CK, including the original records around the three Benben Saxum exposures. [NAIF CK format](https://naif.jpl.nasa.gov/pub/naif/toolkit_docs/C/req/ck.html#Data%20Type%203)

The archive column unions actual bus interpolation intervals from 369 latest-version reconstructed CKs. The 40-week v5 display product covered 6,616.14 hours (10.72%). The v6 product uses 147 reconstructed deliveries and covers 24,578.57 hours in the 61,715-hour replay (39.83%). The archive itself covers 61,703.40 hours (99.98%). The remaining omitted spans are candidates for [dynamic kernel residency #440](https://github.com/AaronPlave/cosmolabe/issues/440) and [#443](https://github.com/AaronPlave/cosmolabe/issues/443).

| Mission phase | Archived hours | v5 display hours | v6 display hours |
| --- | ---: | ---: | ---: |
| Outbound cruise | 16,576.05 | 736.90 | 736.90 |
| Bennu approach | 2,976.00 | 1,680.75 | 1,680.75 |
| Arrival and early survey | 2,112.00 | 768.50 | 2,112.00 |
| Mapping | 3,661.54 | 576.25 | 3,661.54 |
| Reconnaissance | 10,679.89 | 1,177.74 | 10,679.89 |
| TAG source week | 168.50 | 168.50 | 168.50 |
| Extended Bennu operations | 4,723.88 | 524.88 | 4,556.38 |
| Departure and return cruise | 20,403.54 | 580.62 | 580.62 |
| Earth approach and return | 402.00 | 402.00 | 402.00 |

| Display-only trial, same 147 source deliveries | Encoded MB | Decoded MB |
| --- | ---: | ---: |
| 0.05°, 0.0002 rad/s (shipped) | 30.56 | 33.63 |
| 0.05°, 0.002 rad/s | 26.76 | 29.35 |
| 0.1°, 0.002 rad/s | 22.51 | 24.68 |

The tighter rate bound retains the greater fidelity of the shipped fit while keeping the transfer smaller than the 32.22 MB v5 display CK. The optical product uses independent tolerances and native records.

Bennu's reference ephemeris lives in the shared asteroid kernel dataset. Both the mission and the public Solar System example use the same source from 2015 to May 2023. Outside that interval, two-body extrapolations use the reference position and velocity at each endpoint and the viewer's solar GM. These are approximate heliocentric paths, with independent trails and clear source labels. Close spacecraft geometry uses its direct Bennu-relative orbit solution. [Reference Bennu SPK](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/spk/bennu_refdrmc_v1.xml)

## Model, archived images and usage

The NASA VTAD model is scaled to the published 6.17 m deployed span. The mesh's dish axis, wing line and payload-deck normal establish the model axes against the FK. `orx_struct_v04.bsp` defines the payload-deck origin at `(-0.011905, -0.001935, 1.002930)` m relative to the spacecraft center of mass in the bus frame. Array hinges are extracted from the model's pivot bar, so the CAD illustration limits their placement accuracy. The model variants share a single binary buffer. The post-release mesh removes the capsule pieces. Camera origins are independent of model vertices and use the same structure SPK with the OCAMS v07 instrument kernel and MapCam/PolyCam pointing CKs. The observation calculator furnishes the shared v20 DSK explicitly because the displayed terrain is loaded on demand. [NASA model](https://science.nasa.gov/resource/osiris-rex-3d-model/) · [Mission dimensions](https://science.nasa.gov/wp-content/uploads/2023/09/osirisrexpresskit-2023.pdf) · [Structure kernel label](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/spk/orx_struct_v04.xml)

The Checkpoint through initial back-away window shows a single illustrative deployed TAGSAM pose. The v14 FK drawing gives nominal angles of +225°, +225° and +90°. The links follow negative shoulder X and positive elbow Y in that pose, with the tool axis normal to the collector. NASA gives a 3.35 m arm length and the engineering description places the elbow halfway along it. The VTAD shoulder mount is placed along the edge of the science deck on the side opposite the dish, using the deck centerline in Y. The source describes the extended collector approximately 3 m above the deck, along the spacecraft center of mass. The rendered head is approximately 2.86 m above the shoulder and 13 cm off the bus centerline. The source mesh supplies its outline and the head is scaled to a nominal 30 cm diameter. [TAGSAM frame diagram](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/fk/orx_v14.tf) · [NASA arm dimensions](https://www.nasa.gov/solar-system/tagsam-testing-complete-osiris-rex-prepared-to-tag-an-asteroid/) · [Spacecraft engineering description](https://link.springer.com/article/10.1007/s11214-018-0521-6)

In the before-contact SamCam frame, the actual head is near image center. The illustrative head projects 3.00° from the boresight of the aperture with a 10.22° half-FOV per axis. This is a coarse framing comparison, with unresolved mount dimensions and joint position uncertainty. Along the illustrated tool axis, the head origin stands 0.257 m from the independent pre-TAG mesh at the contact epoch. The spacecraft state and terrain use their original sources. This illustrative ray does not establish actual contact or clearance. The downloadable model and SamCam archive do not supply joint motion.

The array FK places both gimbal axes at one common intersection on each wing. CSPICE resolves the inner Y and outer X rotations through the baseplate and both CK links to the terminal array frame. Its +Z points out of the cell face and +X points toward the gimbal. The articulated illustration mirrors the VTAD panel chord about the gimbal so it opens outward in the reconstructed Y-wing, preserving the attachment point and the cell-face normal. The fixed fallback retains the original VTAD geometry. At 341 samples through the telemetry window and in the fixed pose, every panel triangle stays outside the central shell's 0.94 m half-width. The closest vertices were 1.095 m (+Y) and 1.109 m (−Y) from the centerplane. The separate capsule remains a position glyph through entry and landing. [NASA Y-wing reference](https://www.nasa.gov/missions/nasas-osiris-rex-begins-its-countdown-to-tag/)

The footprint and instrument view both use the explicit structure-SPK aperture when the sensor declares one. Footprints use the exposure epoch and `LT+S`. Instrument View uses that aperture for the synthetic camera and the instrument frame at the same epoch. The aperture, acquisition epoch and `LT+S` convention also align with the separate PolyCam projection example. SamCam previews remain archive images because the sampler and moving regolith are in the camera frame. [PolyCam projection validation](https://github.com/AaronPlave/cosmolabe/pull/436) · [Instrument DSK acceptance](https://github.com/AaronPlave/cosmolabe/issues/445)

The NASA VTAD GLB retrieved for this build has SHA-256 `8d9c3f8122386d978aeed096c6dbdd5ddce8e7f6c80107ce88be19db1f4f61db`. Camera labels and calibrated FITS arrays were downloaded and checked together. The two SamCam previews use the label's display orientation, a common 0–5.8 radiance stretch and a 2.2 display gamma. The OCAMS archive credits NASA/Goddard/University of Arizona. NASA media guidance and NAIF kernel-use rules apply. Cosmolabe identifies its compact navigation and pointing files as derived products. [OCAMS calibrated collection](https://arcnav.psi.edu/urn:nasa:pds:orex.ocams:data_calibrated) · [NASA media guidance](https://www.nasa.gov/nasa-brand-center/images-and-media/) · [NAIF rules](https://naif.jpl.nasa.gov/naif/rules.html)

## PolyCam image registration

The public replay uses all three Benben Saxum declarations from the standalone regression fixture. Image pixels, exact label ETs, calibration, target epochs, and the explicit v17 `IAU_BENNU` LT+S poses are preserved. The default display period runs from the first exposure window to the last one. Named viewpoints start inside that span. Live pointing and coverage come from the native CK chain and the shared v16 runtime orientation. Native optical rotations matched the archive at the shutter ETs. With the same PCK, the compact OD125 aperture positions agreed within 0.023 mm and all target epochs matched. In independently reconstructing the stored poses, the positions agreed within 0.031 mm and the orientation within one microarcsecond with v17; these are reconstruction differences, not estimates of absolute accuracy. Switching from v17 to the shared v16 rotates the runtime body by 0.01157°. Applying both solutions to position and pointing changes the physical intercept by 4.45–5.08 cm. The drape stays fixed to the body and retains #436's 0.82–0.91 m residual against the independently ground-controlled mosaic. [Registration method and residual](../../observation-image-projection.md#bennu-real-polycam-acquisitions-on-the-streamed-surface)

The calibrated descent MapCam pan30 product has matching native and label boresights at midpoint ET 656502396.564404. Its center is approximately 28 m from the aperture on the physical plates. Close-focus panchromatic detector calibration and surface registration need independent validation at that range. The April PolyCam label identifies focus 17010, with label midpoint ET 671048544.134654. The furnished native CK and label boresights differ by about 23.5 pixels at the label plate scale. Both products are shown as archive previews with the label's display orientation and each image's 99.9th-percentile I/F stretch. April photography records post-TAG conditions. SamCam previews contain the arm or moving material. None of these four products is used as a terrain drape.

### Benben Saxum detector comparison

The [matched frames and replay steps](../../osiris-rex.md#camera-exposures-and-surface-change) use the central acquisition, `20190321T192734S090_pol_iofL2pan`, at label midpoint 2019-03-21 19:27:34.091 UTC (ET 606468523.276612). Comparison uses the structure-SPK optical aperture and the archived v17 `IAU_BENNU` LT+S camera rotation. The full 1024 × 1024 pinhole detector spans 0.793834° along each axis at focus 16650, with a 628.21 mm focal length and 8.5 µm pixels. The archived display has instrument +Y to the right and −X down. Instrument View renders in the same orientation. The side-by-side figure uniformly resizes both full frames. It applies no image alignment. [PDS acquisition label](https://sbnarchive.psi.edu/pds4/orex/orex.ocams/data_calibrated/detailed_survey/20190321T192734S090_pol_iofL2pan.xml) · [Calibration and pose derivation](../../observation-image-projection.md#bennu-real-polycam-acquisitions-on-the-streamed-surface)

The simulated feed uses the shared v21 terrain and the separately ground-controlled OCAMS mosaic, with observation drapes excluded. Local normalized cross-correlation on band-pass luminance in the matched frames gives the following offsets in original archive detector pixels. The surface equivalents use 4.8 cm/px at the nominal 3.557 km slant range. They describe image displacement. Relief, terrain resolution and shadows vary across the frame.

| Landmark | Simulated offset (left, down) | Pixels | Nominal image scale |
| --- | --- | ---: | ---: |
| Upper crest | 19, 14 | 23 | 1.1 m |
| Pale rubble above the right edge | 14, 14 | 20 | 0.95 m |
| Dark fracture on the right face | 14, 12 | 18 | 0.88 m |

Original photography carries baked radiance without a separate direct-light term. A live spacecraft shadow applied to that texture could darken terrain the source images already show in shadow. The Nightingale demonstration therefore uses the existing contact viewpoint with Neutral relief under Natural lighting. See the baseline contact capture below.

## Nightingale clearance

The independent OLA v20 Nightingale mesh (`l_00050mm_alt_ptm_5595n04217_v020.glb`, SHA-256 `6b747bdf1c5c8b317dc51443c863eb4ec0228ccf1967e99ad34e178c58ec5ef3`) contains the pre-TAG site at nominal 5 cm sampling. Its raw coordinates are `IAU_BENNU` kilometers. The visual glTF node rotates the axes for the asset viewer. The geometry check uses the raw coordinates and ray-tests its plates against the separate, pinned global v20 DSK (`303250020`, nominal 3.25 m). Both use the same Bennu body-fixed site directions. See the [shared basemap validation](../asteroid-basemaps/README.md) for the v21 displayed mesh, imagery registration and limitations. [NASA's Nightingale mesh](https://svs.gsfc.nasa.gov/5069) · [Pinned DSK label](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/dsk/bennu_g_03250mm_alt_obj_0000n00000_v020.xml)

| Query at archived epoch | Global DSK ray distance | Independent local mesh ray distance |
| --- | ---: | ---: |
| Bus radial to Bennu at the reported moment of touch | 4.337 m | 4.303 m |
| MapCam descent boresight | 27.944 m | 27.907 m |
| SamCam before touch boresight | 3.373 m | 3.304 m |
| SamCam during sampling boresight | 2.593 m | 2.530 m |
| PolyCam April revisit boresight | 3,735.303 m | 3,735.639 m |

These values are distances along individual rays through the furnished solutions. A camera ray or radial distance from the bus cannot determine the sampler-head contact, actual arm joint pose, or penetration. The source GNC timestamp marks the event.

At the default TAG viewpoint, the same bus-origin radial ray hit the visible v21 tile at 3.831 m. The raw unquantized global v21 mesh gives 4.387 m. The rendered cut is 0.556 m from its own source and 0.472 m from the local pre-TAG mesh on this ray. Its committed tile reported a 3.600 m geometric error. The 5 cm local product describes the pre-TAG terrain. The global v21 product is a compiled surface used at every replay epoch. These single-ray differences are comparisons of representations.

The shared-terrain experiment subdivides the global v21 mesh inside the registered 5 cm pre-TAG OLA v20 patch, samples the outermost local plate along each subdivided vertex ray, and feathers the radial offset over the last 5 m of a 35 m square. The replacement uses one mesh. The splice keeps the original boundary vertex IDs, edge connectivity, and coordinates. The overlap differs by 0.093 m at the median and 0.585 m at p95 before blending, with isolated offsets up to 3.885 m. All 921,269 vertex rays found a local plate after widening the search for sparse neighborhoods. The 14,051 affected triangles become 2,068,774. The outer seam remains identical and edge incidence remains manifold. Across 81 held-out interior rays, the median and p95 deviations from the local plates drop from 0.093 and 0.295 m to 0.001 and 0.007 m. One ray still differs by 0.522 m, which exposes a limitation of a radially sampled replacement at small-scale relief.

The standard irregular-surface packer produced a 3,460-tile candidate, with 19,893,456 leaf plates. Its validator found zero unmatched source boundary edges and checked parent/child boundaries and radial bounds. The same viewer loaded it through the existing Bennu tileset path in the staged catalog. At 13 m camera range, the bus radial hit was 4.324 m on the candidate and 4.504 m on the baseline, compared with 4.303 m on the independent local plates. At 32 m the representative cuts gave 4.155 m and 4.407 m respectively. These are transient visual LOD measurements. Camera navigation used the same spacecraft and the same physical DSK. The candidate remained within the shared 128 MiB geometry and 96 MiB imagery limits, using 5.7 MB of geometry and 10.8 MB of image textures at the 13 m pose.

Matched contact, overhead, oblique, 150 m and instrument views held ephemeris, pointing, camera and imagery constant. At the oblique pose, the visual radial hit moved from 4.387 m to 4.305 m (independent local plates 4.303 m). Both instrument views measured a Bennu hit on the same physical source. The most demanding candidate captures used about 45 MB of cached geometry and 86 MB of imagery, within the 128/96 MiB limits.

In the oblique photo, the candidate makes the streaks on the bright left boulder and the smaller foreground boulders longer. The neutral contact view shows new angular relief edges and dark facets around the same area. Independently, the ray at patch-plane (9, −12) m moves from −0.025 m to −0.522 m relative to the local plate. The local fit improves most rays but this combination is a visible regression in the shared terrain. The public terrain stays on v21 pending a regional candidate that can preserve those faces and be checked against independent imagery. NASA’s registered optical before/after pair and measured height changes are separate references. The downloadable printable post-TAG model was recentered, rescaled and thickened. [Shared Nightingale acceptance](https://github.com/AaronPlave/cosmolabe/issues/446) · [Before and after imagery](https://svs.gsfc.nasa.gov/13837) · [Height-change visualization](https://svs.gsfc.nasa.gov/5010)

Existing v21 is on the left of each comparison and the proposed regional replacement is on the right.

![Matched oblique view with original photography, showing longer streaks on the candidate boulders](../../img/osiris-rex/nightingale-oblique-photo-comparison.webp)

![Matched contact view with neutral relief, showing angular facets in the candidate terrain](../../img/osiris-rex/nightingale-contact-relief-comparison.webp)

## Live spacecraft shadow

The renderer uses the visible bus, articulated wings and illustrative arm meshes as depth casters, rendered with the same Sun direction as terrain. The receiver samples that depth in body-fixed metres. The 512² map adds 2 MiB, covers a 32 m window and uses a 6 mm depth bias. The existing terrain maps still supply self-shadowing. The model map is independent of the terrain cut and is released when no eligible caster is drawn. At TAG contact, an overhead Chrome/Metal comparison at a 20 m range changed about 17,000 lit pixels when only caster flags were toggled. The Sun direction had a positive dot product of 0.396 with the local body radial. The side-on relief comparison also shows the shadow on the ground. Original photography retains its baked day-side shading.

## Reproduction

Use Python 3.11 or newer with `numpy` and `spiceypy`. Run the kernel builder with a writable archive cache directory. A normal hosted replay reads the compact kernel set. The source audit downloads the pinned original binaries into the cache once.

```sh
python scripts/build-osiris-rex-kernels.py /tmp/osiris-rex-source
python scripts/build-osiris-rex-model.py /tmp/Osiris_Rex.glb
python scripts/verify-osiris-rex-geometry.py /tmp/l_00050mm_alt_ptm_5595n04217_v020.glb \
  --global-v21-glb /tmp/bennu_OLA_v21_PTM_very-high.glb
# Optional regional placement experiment also requires scipy.
python scripts/probe-nightingale-refinement.py /tmp/l_00050mm_alt_ptm_5595n04217_v020.glb \
  /tmp/bennu_OLA_v21_PTM_very-high.glb --write-candidate /tmp/nightingale-replacement.glb
CL_VIEWER_URL=http://127.0.0.1:5426/ node scripts/test-osiris-rex-viewer.mjs
```

The native geometry check uses the shared kernels fetched by `scripts/fetch-near-earth-surfaces.sh`. The model builder consumes NASA's published [4.33 MB GLB](https://assets.science.nasa.gov/content/dam/science/psd/solar/2023/09/o/Osiris_Rex.glb). The independent site mesh downloads from [NASA SVS](https://svs.gsfc.nasa.gov/vis/a000000/a005000/a005069/l_00050mm_alt_ptm_5595n04217_v020.glb). It is used on demand for this audit, alongside the existing in-scene Bennu product.

## Browser loading and frame cost

The immutable mission kernel build `426-mission-v6` transfers about 57.1 MB in 11 files, including the 30.56 MB display CK. The optical CK is 8.86 MB. The main SPICE engine furnishes both CKs. Trajectory and geometry workers continue to load only SPK, LSK and PCK data. [Mission kernel manifest](https://data.aaronplave.com/kernels/osiris-rex-426-mission-v6/manifest.json)

A staged production build at the Pages origin used the actual hosted kernels and terrain. At 1360 × 900 on Chrome/Metal, the previous v5 build reached scene-ready in 11.92 s and settled to level-2 or finer imagery by 12.11 s. The previous 82-hour build took 10.83 s to reach ready on the same setup. The profiled v5 run spent 6.51 s in kernel transfer, 0.23 s in gzip decoding, 1.99 s furnishing and 1.80 s initializing the renderer. The scene-ready JavaScript heap after requested collection was 302 MB. Local post-GC values after repeated switches can still include transient allocations; Chrome’s JS heap counter excludes GPU and native browser memory. A 1× sampling back-away with 3 m of lateral camera motion measured 16.7 ms at both the median and p95. The browser sought through non-viewpoint epochs in cruise, approach, mapping, TAG week, return and Earth approach, then switched between the public Solar System and mission catalogs twice.

## Instrument terrain acceptance

At the April PolyCam replay epoch, the actual CCD field is 0.794° square. Chrome used the real aperture and found Bennu at image center with the main camera pointed away. The synthetic inset, full-canvas feed, and aperture-matched main camera all hit the same displayed triangle at 3.73564 km along the center ray in the staged hosted run. The physical DSK and exposure-time check use their documented frames and corrections. The feed continued to draw and refine with scene frustums disabled. All three views kept the 2048² global shadow map at 32 MiB. Their geometry cache held approximately 10.7 MB and their shared image working set reported 31.2 MB, with 16 committed tiles in the inset and 19 in each full view at the sampled frames. The live simulated terrain and the archived calibrated image are distinct. [Instrument terrain acceptance](https://github.com/AaronPlave/cosmolabe/issues/445)
