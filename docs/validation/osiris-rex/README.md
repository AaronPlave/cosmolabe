# OSIRIS-REx source and replay checks

The [viewer guide](../../osiris-rex.md) covers navigation. This record identifies the products and checks behind the catalog.

## Navigation and pointing

- **Ephemeris** uses NAIF SPK target `-64` in J2000, expressed relative to Sun, Bennu (`2101955`), or Earth (`399`) for the corresponding catalog arcs. The [kernel recipe](../../../scripts/osiris-rex-kernels.json) identifies every source by file, UTC interval, center, and SHA-256. Coverage in the viewer is September 9, 2016 at 07:00 UTC through September 24, 2023 at 18:00 UTC. The launch activity is a reported event in the pre-coverage interval. The early cruise and survey navigation deliveries combine orbit determination and predict intervals. Treat source transitions as solution changes, including an 18.1 km transition in September 2017 and a 1.28 km transition in March 2019. The 2023 merged cruise kernel is a delivered multi-arc solution, and the final Earth encounter is the later OD383a reconstruction. [NAIF SPK archive](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/spk/)
- **TAG** uses OD294 for the descent, then the short OD294 reconstruction beginning at the GNC time of touch, followed by OD297 post-TAG navigation. The OD294 comments record the first Checkpoint burn at 21:28:20.416 UTC and the first Matchpoint burn at 21:39:25.793 UTC. There is a 15.7 m solution step at the handoff around 21:51:04 UTC. The step belongs to the source splice. [OD294 descent label](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/spk/orx_200827_201020_201020_od294_v1.xml) · [Contact reconstruction label](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/spk/orx_201020_201020_201020_od294_v1.xml)
- **Pointing** uses FK `orx_v14.tf`, clock `orx_sclkscet_00093.tsc`, the archived type-3 reconstructed CKs, and the `ORX_SPACECRAFT` frame. Coverage windows are listed in the recipe. The TAG array CK records both inner and outer gimbals for each array (`-64017/-64012` and `-64027/-64022`). The FK defines TAGSAM frames `-64053/-64055/-64057`. The current PDS CK listing and sampling metakernel supplied no matching flight CK file for those frame IDs. [Frame kernel](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/fk/orx_v14.tf) · [CK inventory](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/ck/) · [2020 metakernel](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/mk/orx_noola_2020_v06.tm)
- **Capsule** uses target `-64090` with an independent Earth-relative OD383a SPK from 10:41:55 UTC and a later LaRC descent/landing reconstruction furnished at higher priority in their overlap. The original EDL product supplies geometric states through 14:55:34.822 UTC. The archived `ORX_SRC` FK frame describes the *attached* capsule. The free-flying marker uses position only. [Separation and coast SPK label](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/spk/src_230924_230924_230930_od383a_v1.xml) · [EDL reconstruction label](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/spk/src_230924_230924_231027_edlp_v1.xml)

The adaptive SPK builder compares five points per accepted interpolation interval. The checked position difference from the source is at most 10 m in cruise, 0.50 m in proximity, and 0.08 m in the short contact product. The maximum checked velocity difference is about 0.49 m/s in cruise and 0.13 m/s in proximity. Those figures measure compression error at the probes. Archive solution uncertainty and the effect of source joins are additional. The CK resampler preserves covered intervals and samples original pointing and angular rates. At 667 comparison epochs per covered window, the observed differences were under 0.03° for the bus and 0.18° for the array gimbals. The replay uses the same Bennu definition as the ordinary Solar System catalog. The shared reference ephemeris is `bennu_refdrmc_v1.bsp` over its 2015–2023 coverage, with the prior Keplerian estimate outside the bounded interval. This reference ephemeris supplies heliocentric context while the close spacecraft geometry uses the orbit solution's direct Bennu-relative state. [Reference Bennu SPK](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/spk/bennu_refdrmc_v1.xml)

## Model, archived images and usage

The NASA VTAD model is scaled to the published 6.17 m deployed span. The mesh's dish axis, wing line and payload-deck normal establish the model axes against the FK. `orx_struct_v04.bsp` defines the payload-deck origin at `(-0.011905, -0.001935, 1.002930)` m relative to the spacecraft center of mass in the bus frame. Array hinges are extracted from the model's pivot bar, so the CAD illustration limits their placement accuracy. The model variants share a single binary buffer. The post-release mesh removes the capsule pieces. Camera origins are independent of model vertices and use the same structure SPK with the OCAMS v07 instrument kernel and MapCam/PolyCam pointing CKs. The observation calculator furnishes the shared v20 DSK explicitly because the displayed terrain is loaded on demand. [NASA model](https://science.nasa.gov/resource/osiris-rex-3d-model/) · [Mission dimensions](https://science.nasa.gov/wp-content/uploads/2023/09/osirisrexpresskit-2023.pdf) · [Structure kernel label](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/spk/orx_struct_v04.xml)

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

These values are distances along individual rays through the furnished solutions. A camera ray or radial distance from the bus cannot determine the sampler-head contact, pose of the missing arm joints, or penetration. The source GNC timestamp marks the event.

## Reproduction

Use Python 3.11 or newer with `numpy` and `spiceypy`. Run the kernel builder with a writable archive cache directory. A normal hosted replay reads the compact kernel set. The source audit downloads the pinned original binaries into the cache once.

```sh
python scripts/build-osiris-rex-kernels.py /tmp/osiris-rex-source
python scripts/build-osiris-rex-model.py /tmp/Osiris_Rex.glb
python scripts/verify-osiris-rex-geometry.py /tmp/l_00050mm_alt_ptm_5595n04217_v020.glb
CL_VIEWER_URL=http://127.0.0.1:5426/ node scripts/test-osiris-rex-viewer.mjs
```

The native geometry check uses the shared kernels fetched by `scripts/fetch-near-earth-surfaces.sh`. The model builder consumes NASA's published [4.33 MB GLB](https://assets.science.nasa.gov/content/dam/science/psd/solar/2023/09/o/Osiris_Rex.glb). The independent site mesh downloads from [NASA SVS](https://svs.gsfc.nasa.gov/vis/a000000/a005000/a005069/l_00050mm_alt_ptm_5595n04217_v020.glb). It is used on demand for this audit, alongside the existing in-scene Bennu product.

## Browser loading and frame cost

The immutable kernel build `426-mission-v2` contains 11 files totaling 24,690,424 bytes, including the small shared Bennu ephemeris. The spacecraft scenes share a 4.3 MB model buffer. Terrain and imagery use the ordinary Bennu source's existing on-demand requests. [Published kernel manifest](https://data.aaronplave.com/kernels/osiris-rex-426-mission-v2/manifest.json)

A cold Chrome run of the local Vite viewer at 1360 × 900 on Apple M4 Max/Metal reached scene-ready in 29.0 s and displayed refined Bennu photography in 29.2 s. At the paused contact viewpoint, a 30-frame sample measured 16.7 ms median and p95 browser frame intervals, about 318 MB reported JavaScript heap, 124 retained WebGL geometries and 29 textures. The sampled frame issued 153 draw calls and drew about 1.14 million triangles. Chrome reported 29,392,028 bytes of unique encoded mission kernel and spacecraft model resources. These counts include the shared Bennu terrain and the rest of the visible scene. The frame intervals measure the browser's presented cadence at that viewport. Memory figures exclude GPU allocations and native browser memory.
