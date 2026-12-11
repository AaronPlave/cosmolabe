# OSIRIS-REx at Bennu

In the viewer, open **Browse examples → OSIRIS-REx at Bennu**. The scene starts at the time of touch reported by the spacecraft's guidance, navigation and control system. Use **Activities** or **Viewpoints** to move between mission chapters. The four candidate sampling sites are selectable objects. Their positions show the centers of the Recon A study regions. The Nightingale locator is separate from the contact position. [Mission history](https://science.nasa.gov/mission/osiris-rex/in-depth/) · [Candidate site coordinates](https://ntrs.nasa.gov/citations/20210012789)

![Cosmolabe view of the OSIRIS-REx spacecraft at Nightingale, with Bennu’s rocky terrain behind it](img/osiris-rex/contact-view.webp)

- **Cruise and mapping.** Start with **First archived outbound state**, **Earth gravity assist**, and **Bennu rendezvous**. The launch activity marks the reported liftoff. Recorded positions in this catalog begin the next UTC day. The mapping and reconnaissance viewpoints are representative scene epochs.
- **Sampling.** **TAG · leave orbit**, **Checkpoint**, **Matchpoint**, **Contact at Nightingale**, and **Back-away** follow the sampled trajectory. The contact view looks across the deployed TAGSAM arm from the side. The arm uses a fixed illustrative configuration based on mission engineering sources. The spacecraft remains at its archived center of mass. Use **Nightingale · site context** to look at the site in the shared Bennu surface, or select a TAG exposure to see the camera pointing. See the [independent terrain checks](validation/osiris-rex/README.md#nightingale-clearance).
- **Return.** **Capsule separation**, **Capsule atmospheric entry**, and **Capsule landing in Utah** follow an independently selectable capsule position. Its position marker uses the published entry, descent, and landing reconstruction after atmospheric entry. The mission catalog ends on September 24, 2023.

## Camera exposures and surface change

Open **7 exposures** on the timeline. Select an exposure to seek to its archived acquisition time and inspect the computed field of view and surface intersection. The MapCam descent, both SamCam exposures and the April PolyCam revisit open calibrated archive previews in **Body Info**. The links below open the original PDS4 labels, which identify the calibrated FITS files. The supplied pointing and shape define the displayed footprints. Calibration, focus-dependent optics, spacecraft occlusion, and moving dust can affect what the camera actually saw.

| Exposure | UTC acquisition |
| --- | --- |
| [MapCam descent, calibrated I/F](https://sbnarchive.psi.edu/pds4/orex/orex.ocams/data_calibrated/sample_collection/20201020T214527S409_map_iofL2pan30.xml) | 2020-10-20 21:45:27.380 |
| [SamCam before contact, calibrated radiance](https://sbnarchive.psi.edu/pds4/orex/orex.ocams/data_calibrated/sample_collection/20201020T214948S882_sam_radL2pan5.xml) | 2020-10-20 21:49:48.852 |
| [SamCam during sampling, calibrated radiance](https://sbnarchive.psi.edu/pds4/orex/orex.ocams/data_calibrated/sample_collection/20201020T214956S189_sam_radL2pan5.xml) | 2020-10-20 21:49:56.160 |
| [PolyCam April revisit, calibrated I/F](https://sbnarchive.psi.edu/pds4/orex/orex.ocams/data_calibrated/sample_collection/20210407T062114S948_pol_iofL2pan.xml) | 2021-04-07 06:21:14.948 |

| SamCam 0.57 s before reported contact | SamCam 6.74 s after reported contact |
| --- | --- |
| ![TAGSAM head positioned above rocks and regolith](../apps/viewer/test-catalogs/images/osiris-rex/samcam-before.webp) | ![TAGSAM among dust and moving regolith during sampling](../apps/viewer/test-catalogs/images/osiris-rex/samcam-during.webp) |

NASA/Goddard/University of Arizona. Both SamCam previews use the same display stretch on calibrated radiance. They preserve the camera's archived display orientation.

For projected photography, choose **Benben Saxum: three PolyCam frames** or one of its close-up viewpoints. Three calibrated images from March 21, 2019 appear together during their survey pass. In Bennu’s **Body Info → Observation images**, toggle each frame, compare opacity, or hover its row to outline its detector boundary. **Show at all times** keeps a frame visible at other replay times. Clearing it returns the frame to its individual exposure window. Each drape uses its original exposure-time acquisition pose and stays fixed to Bennu as the replay moves. [Bennu registration checks](observation-image-projection.md#bennu-real-polycam-acquisitions-on-the-streamed-surface)

NASA's paired PolyCam views show Nightingale on March 7, 2019 and April 7, 2021. NASA also publishes a local terrain visualization with measured pre/post height differences, and downloadable before/after models prepared for 3D printing. The after visualization applies the measured displacement within 7.5 m of the sample point. The printable meshes have been centered, rescaled, and thickened. Cosmolabe's in-scene Bennu surface is the common OLA and OCAMS product throughout the replay. [NASA before and after imagery](https://svs.gsfc.nasa.gov/13837) · [NASA height-change visualization](https://svs.gsfc.nasa.gov/5010) · [Registered pre-TAG mesh and printable comparisons](https://svs.gsfc.nasa.gov/5069)

## Coverage and interpretation

- The navigation data are curated from NAIF orbit determination products. Body Info identifies the active source, including mixed navigation products that may contain predictions. Separate trail segments preserve discontinuities at joins. [Source audit and coverage](validation/osiris-rex/README.md#navigation-and-pointing)
- The spacecraft model uses compact reconstructed display pointing for the entire TAG week and selected spans of cruise, approach, mapping, reconnaissance, departure, and Earth return. The display approximation has a 0.05° fitting target and is separate from the OCAMS pointing kernel. When display pointing is unavailable, the entire spacecraft is represented by one unlit screen-space position marker. Body Info reports the pointing status. Both solar arrays articulate from archived telemetry during TAG and use fixed NASA VTAD poses at other covered epochs. The rendered arm is illustrative. The SamCam captures show the actual sampler, and the [source audit](validation/osiris-rex/README.md#model-archived-images-and-usage) documents the arm geometry and its limits.
- The capsule has an independent reconstructed trajectory from the release epoch through the published entry/descent/landing window. Its position marker is available for selection and tracking. The furnished sources provide no independent capsule attitude or parachute deployment geometry.

In **Instrument View**, the live camera drives Bennu’s terrain and imagery refinement, including when the main camera points away. The center readout and visible frustum use the resident physical DSK at the display epoch. The observation footprint supplies the separate exposure-time geometry with aberration corrections. With **Neutral relief**, **Normal albedo**, or **Simulated** imagery lighting, the resolved spacecraft meshes cast a live shadow onto shared terrain where the Sun illuminates it. **Original photography** preserves the source image's day-side shadows. Both views receive the global terrain shadow. The single high-detail terrain shadow window is assigned to the finest active view, so the other view can receive coarser terrain shadows. Use the [Nightingale terrain audit](validation/osiris-rex/README.md#nightingale-clearance) for the shared surface’s limitations.
