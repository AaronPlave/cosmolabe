# OSIRIS-REx source and replay checks

The [viewer guide](../../osiris-rex.md) covers navigation. This record identifies the products and checks behind the catalog.

## Navigation and pointing

- **Ephemeris** uses NAIF SPK target `-64` in J2000, expressed relative to Sun, Bennu (`2101955`), or Earth (`399`) for the corresponding catalog arcs. The [kernel recipe](../../../scripts/osiris-rex-kernels.json) identifies every source by file, UTC interval, center, and SHA-256. Coverage in the viewer is September 9, 2016 at 07:00 UTC through September 24, 2023 at 18:00 UTC. The launch activity is a reported event in the pre-coverage interval. The early cruise and survey navigation deliveries combine orbit determination and predict intervals. Treat source transitions as solution changes, including an 18.1 km transition in September 2017 and a 1.28 km transition in March 2019. The 2023 merged cruise kernel is a delivered multi-arc solution, and the final Earth encounter is the later OD383a reconstruction. [NAIF SPK archive](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/spk/)
- **TAG** uses OD294 for the descent, then the short OD294 reconstruction beginning at the GNC time of touch, followed by OD297 post-TAG navigation. The OD294 comments record the first Checkpoint burn at 21:28:20.416 UTC and the first Matchpoint burn at 21:39:25.793 UTC. There is a 15.7 m solution step at the handoff around 21:51:04 UTC. The step belongs to the source splice. [OD294 descent label](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/spk/orx_200827_201020_201020_od294_v1.xml) · [Contact reconstruction label](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/spk/orx_201020_201020_201020_od294_v1.xml)
- **Pointing** uses FK `orx_v14.tf`, clock `orx_sclkscet_00093.tsc`, the archived type-3 reconstructed CKs, and the `ORX_SPACECRAFT` frame. Coverage windows are listed in the recipe. The TAG array CK records both inner and outer gimbals for each array (`-64017/-64012` and `-64027/-64022`). The FK defines TAGSAM frames `-64053/-64055/-64057`. The current PDS CK listing and sampling metakernel supplied no matching flight CK file for those frame IDs. [Frame kernel](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/fk/orx_v14.tf) · [CK inventory](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/ck/) · [2020 metakernel](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/mk/orx_noola_2020_v06.tm)
- **Capsule** uses target `-64090` with an independent Earth-relative OD383a SPK from 10:41:55 UTC and a later LaRC descent/landing reconstruction furnished at higher priority in their overlap. The original EDL product supplies geometric states through 14:55:34.822 UTC. The archived `ORX_SRC` FK frame describes the *attached* capsule. The free-flying marker uses position only. [Separation and coast SPK label](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/spk/src_230924_230924_230930_od383a_v1.xml) · [EDL reconstruction label](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/spk/src_230924_230924_231027_edlp_v1.xml)

The builder preserves the archived winner at each shared segment epoch. The incoming recipe product owns the exact handoff between products, including TAG contact. The endpoint of the last product remains covered. After writing and re-furnishing the compact SPK, the verifier compared 5,809 states across 45 boundaries and independent interior epochs. The probes straddle each boundary at the neighboring representable ETs and at ±1 ms. Four probes sit outside the curated interval. The largest measured position and speed differences were 4.820 m and 0.0399 m/s. These probe results measure the effect of compaction. Source uncertainty and solution changes are additional. All 45 catalog trails stay within their supplying SPK segments. The CK resampler preserves the covered intervals and samples the archived attitude and rates.

Bennu's reference ephemeris lives in the shared asteroid kernel dataset. Both the mission and the public Solar System example use the same source from 2015 to May 2023. Outside that interval, two-body extrapolations use the reference position and velocity at each endpoint and the viewer's solar GM. These are approximate heliocentric paths, with independent trails and clear source labels. Close spacecraft geometry uses its direct Bennu-relative orbit solution. [Reference Bennu SPK](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/spk/bennu_refdrmc_v1.xml)

## Model, archived images and usage

The NASA VTAD model is scaled to the published 6.17 m deployed span. The mesh's dish axis, wing line and payload-deck normal establish the model axes against the FK. `orx_struct_v04.bsp` defines the payload-deck origin at `(-0.011905, -0.001935, 1.002930)` m relative to the spacecraft center of mass in the bus frame. Array hinges are extracted from the model's pivot bar, so the CAD illustration limits their placement accuracy. The model variants share a single binary buffer. The post-release mesh removes the capsule pieces. Camera origins are independent of model vertices and use the same structure SPK with the OCAMS v07 instrument kernel and MapCam/PolyCam pointing CKs. The observation calculator furnishes the shared v20 DSK explicitly because the displayed terrain is loaded on demand. [NASA model](https://science.nasa.gov/resource/osiris-rex-3d-model/) · [Mission dimensions](https://science.nasa.gov/wp-content/uploads/2023/09/osirisrexpresskit-2023.pdf) · [Structure kernel label](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/spk/orx_struct_v04.xml)

The Checkpoint through initial back-away window shows a single illustrative deployed TAGSAM pose. The v14 FK drawing gives nominal angles of +225°, +225° and +90°. The links follow negative shoulder X and positive elbow Y in that pose, with the tool axis normal to the collector. NASA gives a 3.35 m arm length and the engineering description places the elbow halfway along it. The VTAD shoulder mount is placed along the edge of the science deck on the side opposite the dish, using the deck centerline in Y. The source describes the extended collector approximately 3 m above the deck, along the spacecraft center of mass. The rendered head is approximately 2.86 m above the shoulder and 13 cm off the bus centerline. The source mesh supplies its outline and the head is scaled to a nominal 30 cm diameter. [TAGSAM frame diagram](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/fk/orx_v14.tf) · [NASA arm dimensions](https://www.nasa.gov/solar-system/tagsam-testing-complete-osiris-rex-prepared-to-tag-an-asteroid/) · [Spacecraft engineering description](https://link.springer.com/article/10.1007/s11214-018-0521-6)

In the before-contact SamCam frame, the actual head is near image center. The illustrative head projects 3.00° from the boresight of the aperture with a 10.22° half-FOV per axis. This is a coarse framing comparison, with unresolved mount dimensions and joint position uncertainty. Along the illustrated tool axis, the head origin stands 0.256 m from the independent pre-TAG mesh at the contact epoch. The spacecraft state and terrain use their original sources. This illustrative ray does not establish actual contact or clearance. The downloadable model and SamCam archive do not supply joint motion.

The array FK places both gimbal axes at one common intersection on each wing. CSPICE resolves the inner Y and outer X rotations through the baseplate and both CK links to the terminal array frame. Its +Z points out of the cell face and +X points toward the gimbal. The articulated illustration mirrors the VTAD panel chord about the gimbal so it opens outward in the reconstructed Y-wing, preserving the attachment point and the cell-face normal. The fixed fallback retains the original VTAD geometry. At 341 samples through the telemetry window and in the fixed pose, every panel triangle stays outside the central shell's 0.94 m half-width. The closest vertices were 1.095 m (+Y) and 1.109 m (−Y) from the centerplane. The separate capsule remains a position glyph through entry and landing. [NASA Y-wing reference](https://www.nasa.gov/missions/nasas-osiris-rex-begins-its-countdown-to-tag/)

The footprint and instrument view both use the explicit structure-SPK aperture when the sensor declares one. Footprints use the exposure epoch and `LT+S`. Instrument View uses that aperture for the synthetic camera and the instrument frame at the same epoch. The aperture, acquisition epoch and `LT+S` convention also align with the separate PolyCam projection example. SamCam previews remain archive images because the sampler and moving regolith are in the camera frame. [PolyCam projection validation](https://github.com/AaronPlave/cosmolabe/pull/436) · [Instrument DSK refinement and center-ray follow-up](https://github.com/AaronPlave/cosmolabe/issues/445)

The NASA VTAD GLB retrieved for this build has SHA-256 `8d9c3f8122386d978aeed096c6dbdd5ddce8e7f6c80107ce88be19db1f4f61db`. Camera labels and calibrated FITS arrays were downloaded and checked together. The two SamCam previews use the label's display orientation, a common 0–5.8 radiance stretch and a 2.2 display gamma. The OCAMS archive credits NASA/Goddard/University of Arizona. NASA media guidance and NAIF kernel-use rules apply. Cosmolabe identifies its compact navigation and pointing files as derived products. [OCAMS calibrated collection](https://arcnav.psi.edu/urn:nasa:pds:orex.ocams:data_calibrated) · [NASA media guidance](https://www.nasa.gov/nasa-brand-center/images-and-media/) · [NAIF rules](https://naif.jpl.nasa.gov/naif/rules.html)

## Nightingale clearance

The independent OLA v20 Nightingale mesh (`l_00050mm_alt_ptm_5595n04217_v020.glb`, SHA-256 `6b747bdf1c5c8b317dc51443c863eb4ec0228ccf1967e99ad34e178c58ec5ef3`) contains the pre-TAG site at nominal 5 cm sampling. Its raw coordinates are `IAU_BENNU` kilometers. The visual glTF node rotates the axes for the asset viewer. The geometry check uses the raw coordinates and ray-tests its plates against the separate, pinned global v20 DSK (`303250020`, nominal 3.25 m). Both use the same Bennu body-fixed site directions. See the [shared basemap validation](../asteroid-basemaps/README.md) for the v21 displayed mesh, imagery registration and limitations. [NASA's Nightingale mesh](https://svs.gsfc.nasa.gov/5069) · [Pinned DSK label](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/dsk/bennu_g_03250mm_alt_obj_0000n00000_v020.xml)

| Query at archived epoch | Global DSK ray distance | Independent local mesh ray distance |
| --- | ---: | ---: |
| Bus radial to Bennu at the reported moment of touch | 4.337 m | 4.303 m |
| MapCam descent boresight | 27.944 m | 27.907 m |
| SamCam before touch boresight | 3.373 m | 3.304 m |
| SamCam during sampling boresight | 2.593 m | 2.530 m |
| PolyCam April revisit boresight | 3,735.082 m | 3,735.207 m |

These values are distances along individual rays through the furnished solutions. A camera ray or radial distance from the bus cannot determine the sampler-head contact, actual arm joint pose, or penetration. The source GNC timestamp marks the event.

At the default TAG viewpoint, the same bus-origin radial ray hit the visible v21 tile at 3.831 m. The raw unquantized global v21 mesh gives 4.387 m. The rendered cut is 0.556 m from its own source and 0.472 m from the local pre-TAG mesh on this ray. Its committed tile reported a 3.600 m geometric error. The 5 cm local product describes the pre-TAG terrain. The global v21 product is a compiled surface used at every replay epoch. These single-ray differences are comparisons of representations.

The independent local mesh is a cropped 4.29-million-triangle patch covering roughly 61 × 59 m in projected Cartesian extent. It is a candidate for inclusion in the existing closed 3D Tiles hierarchy. Direct overlay would draw two surfaces in the same region. Replacement needs matched cut edges at mixed levels of detail and an overlap registration audit against neighboring global tiles. The v21 hierarchy currently remains the rendered surface. NASA's registered pre/post imagery and the published measured displacement remain out-of-scene references. The downloadable printable post-TAG mesh has been centered, rescaled and thickened, which precludes using it directly as registered flight terrain. [Regional refinement issue](https://github.com/AaronPlave/cosmolabe/issues/446) · [Before and after imagery](https://svs.gsfc.nasa.gov/13837) · [Height-change visualization](https://svs.gsfc.nasa.gov/5010)

## Reproduction

Use Python 3.11 or newer with `numpy` and `spiceypy`. Run the kernel builder with a writable archive cache directory. A normal hosted replay reads the compact kernel set. The source audit downloads the pinned original binaries into the cache once.

```sh
python scripts/build-osiris-rex-kernels.py /tmp/osiris-rex-source
python scripts/build-osiris-rex-model.py /tmp/Osiris_Rex.glb
python scripts/verify-osiris-rex-geometry.py /tmp/l_00050mm_alt_ptm_5595n04217_v020.glb \
  --global-v21-glb /tmp/bennu_OLA_v21_PTM_very-high.glb
CL_VIEWER_URL=http://127.0.0.1:5426/ node scripts/test-osiris-rex-viewer.mjs
```

The native geometry check uses the shared kernels fetched by `scripts/fetch-near-earth-surfaces.sh`. The model builder consumes NASA's published [4.33 MB GLB](https://assets.science.nasa.gov/content/dam/science/psd/solar/2023/09/o/Osiris_Rex.glb). The independent site mesh downloads from [NASA SVS](https://svs.gsfc.nasa.gov/vis/a000000/a005000/a005069/l_00050mm_alt_ptm_5595n04217_v020.glb). It is used on demand for this audit, alongside the existing in-scene Bennu product.

## Browser loading and frame cost

The immutable mission kernel build `426-mission-v4` contains ten files totaling 26,494,442 bytes. At the same 2 s sampling interval the compact CK grew from 7.00 MB compressed and 10.02 MB decoded to 8.82 MB compressed and 12.14 MB decoded. This supplies attitude at the reported 13:43:49 UTC pre-TAG epoch and all of October 20. The archived TAG-week product has a 168.5-hour continuous interval. Including the entire week would produce a 22.64 MB compressed compact CK and 28.80 MB decoded. The additional week outside TAG day remains in the archive. The Bennu reference SPK is in the shared asteroid dataset. The model variants share a 4.3 MB buffer. The viewer requests Bennu terrain and imagery on demand. [Mission kernel manifest](https://data.aaronplave.com/kernels/osiris-rex-426-mission-v4/manifest.json) · [Shared asteroid kernel manifest](https://data.aaronplave.com/kernels/near-earth-surfaces-426-bennu-ephemeris-v1/manifest.json)

On Chrome at 1360 × 900 on Apple M4 Max/Metal, the local mission reached scene-ready in 5.1–5.5 s and displayed level-2 or finer imagery by 5.7 s. Before the change, the same browser took about 29 s. Dense body-fixed samples now cover the TAG chapter. A coarser display-cache tolerance serves the long cruise trails. The underlying SPICE position queries keep their original accuracy.

One cold run allocated 0.15 s to kernel download, 0.09 s to gzip decode, 1.31 s to furnishing and 1.80 s to renderer construction. Trajectory cache generation accounted for 1.73 s within renderer construction. The rest of the wall time includes application startup, SPICE initialization, initial model and texture loads, and the first ready frame. At the tested contact view, imagery refinement was visible approximately 0.09 s after scene-ready. The public Solar System example with Bennu switched in at 2.4–2.6 s. Switching back to OSIRIS-REx took 4.9–5.0 s.

Paused at contact and during 1× back-away playback with 3 m lateral camera motion, the median and p95 browser frame intervals were 16.7 ms. The test kept default shadows and ran all four exposures, two archive previews, the independent capsule, and two switches between the public Solar System and mission catalogs. The local SamCam camera position matched its sensor position, 1.216 m from the bus center at the before-contact acquisition. The benchmark measures presented browser frame intervals at this viewport.

In a separate switch-only run with Chrome garbage collection requested after
each load, all four retired renderer, universe and SPICE instances were
collectible. The two Solar System loads reported 297 and 299 MB of live
JavaScript heap. The two mission reloads reported 268 and 269 MB. The
full-flow test showed higher transient heap after camera, terrain and
instrument work. The heap figures exclude GPU allocations and native browser
memory.

The production bundle was also exercised using the Pages origin with its
application files served from a local fixture and the kernel and Bennu
assets requested from the real data host. Scene-ready took 8.45 s and the
refined image arrived by 8.66 s. The public Solar System and mission catalogs
loaded again in the same page. At Bennu's two shared ephemeris joins, the
marker moved 47.9 m and 49.4 m over a 2 ms interval, consistent with the
heliocentric speed. The exact epoch used the reference SPK at each end, and
the three trails stayed separate.
