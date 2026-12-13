# OSIRIS-REx at Bennu

In the viewer, open **Browse examples → OSIRIS-REx at Bennu**. The scene starts at the time of touch reported by the spacecraft's guidance, navigation and control system. Use **Activities** or **Viewpoints** to move between mission chapters. The four candidate sampling sites are selectable objects. Their positions show the centers of the Recon A study regions. The Nightingale locator is separate from the contact position. [Mission history](https://science.nasa.gov/mission/osiris-rex/in-depth/) · [Candidate site coordinates](https://ntrs.nasa.gov/citations/20210012789)

![Cosmolabe view of the OSIRIS-REx spacecraft at Nightingale, with Bennu’s rocky terrain behind it](img/osiris-rex/contact-view.webp)

- **Cruise and mapping.** Start with **First archived outbound state**, **Earth gravity assist**, and **Bennu rendezvous**. The launch activity marks the reported liftoff. Recorded positions in this catalog begin the next UTC day. The mapping and reconnaissance viewpoints are representative scene epochs.
- **Sampling.** **TAG · leave orbit**, **Checkpoint**, **Matchpoint**, **Contact at Nightingale**, and **Back-away** follow the sampled trajectory. The contact view looks across the deployed TAGSAM arm from the side. The arm uses a fixed illustrative configuration based on mission engineering sources. The spacecraft remains at its archived center of mass. Use **Nightingale · site context** to look at the site in the shared Bennu surface, or select a TAG exposure to see the camera pointing. See the [independent terrain checks](validation/osiris-rex/README.md#nightingale-clearance).
- **Return.** **Capsule separation**, **Capsule atmospheric entry**, and **Capsule landing in Utah** follow an independently selectable capsule position. Its position marker uses the published entry, descent, and landing reconstruction after atmospheric entry. The mission catalog ends on September 24, 2023.

## Camera exposures and surface change

Open **8 exposures** on the timeline. Select an exposure to seek to its archived acquisition time and open its photograph in **Body Info**. Where the replay has the necessary pointing and shape data, it also shows the computed field of view and surface intersection. The PDS4 labels below identify the calibrated FITS files. Calibration, focus-dependent optics, spacecraft occlusion, and moving dust can affect what the camera actually saw.

| Exposure | UTC acquisition |
| --- | --- |
| [Nightingale Recon C PolyCam, calibrated I/F](https://sbnarchive.psi.edu/pds4/orex/orex.ocams/data_calibrated/recon_c/20200303T210640S377_pol_iofL2pan.xml) | 2020-03-03 21:06:40.378 |
| [MapCam descent, calibrated I/F](https://sbnarchive.psi.edu/pds4/orex/orex.ocams/data_calibrated/sample_collection/20201020T214527S409_map_iofL2pan30.xml) | 2020-10-20 21:45:27.380 |
| [SamCam before contact, calibrated radiance](https://sbnarchive.psi.edu/pds4/orex/orex.ocams/data_calibrated/sample_collection/20201020T214948S882_sam_radL2pan5.xml) | 2020-10-20 21:49:48.852 |
| [SamCam during sampling, calibrated radiance](https://sbnarchive.psi.edu/pds4/orex/orex.ocams/data_calibrated/sample_collection/20201020T214956S189_sam_radL2pan5.xml) | 2020-10-20 21:49:56.160 |
| [PolyCam April revisit, calibrated I/F](https://sbnarchive.psi.edu/pds4/orex/orex.ocams/data_calibrated/sample_collection/20210407T062114S948_pol_iofL2pan.xml) | 2021-04-07 06:21:14.948 |

| SamCam 0.57 s before reported contact | SamCam 6.74 s after reported contact |
| --- | --- |
| ![TAGSAM head positioned above rocks and regolith](../apps/viewer/test-catalogs/images/osiris-rex/samcam-before.webp) | ![TAGSAM among dust and moving regolith during sampling](../apps/viewer/test-catalogs/images/osiris-rex/samcam-during.webp) |

NASA/Goddard/University of Arizona. Both SamCam previews use the same display stretch on calibrated radiance. They preserve the camera's archived display orientation.

### Show the pre-TAG Nightingale photograph at contact

1. Choose **Viewpoints → Nightingale Recon C**. Open **8 exposures** on the timeline and click **Next exposure** to select **Nightingale Recon C · PolyCam**.
2. Open **Observations** with the exposure selected. On the Recon C row, click **Show on surface**. When the image draws on Bennu, the row reports **Visible**.
3. Choose **Viewpoints → TAG · Contact at Nightingale**. Select the exposure in **Observations** to toggle its projected image or compare it with the terrain using the opacity control.

The optional drape uses the March 3, 2020 acquisition pose and has nominal 3.8 mm/px sampling. Matched features are displaced by about 0.41–0.44 m relative to the replay basemap. The photograph shows pre-TAG terrain beside the sampler, with visible detector edges and uncertain placement at the contact point. [Calibration and registration checks](validation/osiris-rex/README.md#nightingale-close-up-drape-trial)

### Compare the Benben Saxum exposures

For projected photography, choose **Benben Saxum: three PolyCam frames** or one of its close-up viewpoints. Three calibrated images from March 21, 2019 appear together during their survey pass. In **Observations**, filter to Bennu and use the eye control on a frame to change visibility. Select a frame to adjust its opacity below the list. Hover a row to outline its detector boundary. In **Product details and options**, choose **Show across clock changes** to keep a frame visible at other times. **Use observation window** restores the shared survey-pass window. Each drape uses its original exposure-time acquisition pose and stays fixed to Bennu as the replay moves. [Bennu registration checks](observation-image-projection.md#bennu-real-polycam-acquisitions-on-the-streamed-surface)

Choose **Viewpoints → Benben Saxum: PolyCam shutter comparison**, open **Instrument View**, select **OCAMS PolyCam**, and click **Compare exposure**. You can also select one of the three March 21 exposures on the observation timeline and use **Compare exposure** in **Body Info**. The viewer pauses at the recorded shutter time. Instrument View shows **Rendered terrain** with image projections disabled, and Body Info shows the **Archived photograph**. On a wide screen, drag Instrument View by its title to see both panels side by side. Choose **Live instrument**, press Play, or change the clock to return to the feed that follows the viewer clock.

![Matched PolyCam detector frames. Left shows the simulated Bennu basemap and terrain. Right shows the calibrated archive photograph. The crest, pale rubble, and fracture are visible in both.](img/osiris-rex/benben-polycam-detector-comparison.webp)

The March 21 frame at 19:27:34.091 UTC shows Benben Saxum’s crest, the pale rubble above its right edge, and the dark fracture across its right face in both views. The marked relief and dark gaps differ where the mosaic is stretched over the terrain or contains different shadows. Archive photograph courtesy of NASA/Goddard/University of Arizona. [Archive label and geometric comparison](validation/osiris-rex/README.md#benben-saxum-detector-comparison)

NASA's paired PolyCam views show Nightingale on March 7, 2019 and April 7, 2021. NASA also publishes a local terrain visualization with measured pre/post height differences, and downloadable before/after models prepared for 3D printing. The after visualization applies the measured displacement within 7.5 m of the sample point. The printable meshes have been centered, rescaled, and thickened. Cosmolabe's in-scene Bennu surface is the common OLA and OCAMS product throughout the replay. [NASA before and after imagery](https://svs.gsfc.nasa.gov/13837) · [NASA height-change visualization](https://svs.gsfc.nasa.gov/5010) · [Registered pre-TAG mesh and printable comparisons](https://svs.gsfc.nasa.gov/5069)

## Coverage and interpretation

- The navigation data are curated from NAIF orbit determination products. Body Info identifies the active source, including mixed navigation products that may contain predictions. Separate trail segments preserve discontinuities at joins. [Source audit and coverage](validation/osiris-rex/README.md#navigation-and-pointing)
- The spacecraft model uses compact reconstructed display pointing for the entire TAG week and selected spans of cruise, approach, mapping, reconnaissance, departure, and Earth return. The display approximation has a 0.05° fitting target and is separate from the OCAMS pointing kernel. When display pointing is unavailable, the entire spacecraft is represented by one unlit screen-space position marker. Body Info reports the pointing status. Both solar arrays articulate from archived telemetry during TAG and use fixed NASA VTAD poses at other covered epochs. The rendered arm is illustrative. The SamCam captures show the actual sampler, and the [source audit](validation/osiris-rex/README.md#model-archived-images-and-usage) documents the arm geometry and its limits.
- The capsule has an independent reconstructed trajectory from the release epoch through the published entry/descent/landing window. Its position marker is available for selection and tracking. The furnished sources provide no independent capsule attitude or parachute deployment geometry.

In **Instrument View**, the live camera drives Bennu’s terrain and imagery refinement, including when the main camera points away. The center readout and visible frustum use the resident physical DSK at the display epoch. The observation footprint supplies the separate exposure-time geometry with aberration corrections. To see the live spacecraft shadow, open **TAG · Contact at Nightingale** and choose **Surface layers → Bennu imagery → Basemap → Neutral relief**, with **Natural** lighting. **Normal albedo** and **Simulated** imagery lighting also show the spacecraft shadow where the Sun illuminates the terrain. **Original photography** carries the source image’s baked day-side shadows. Both views receive the global terrain shadow. The single high-detail terrain shadow window is assigned to the finest active view, so the other view can receive coarser terrain shadows. [Nightingale terrain audit and shadow capture](validation/osiris-rex/README.md#nightingale-clearance)
