# Observations

Open **Observations** from the tool rail or search for it in the command palette. The loaded list can find a product ID, target, spacecraft, instrument, campaign or acquisition time. The target, instrument and UTC date filters apply to loaded records. Each acquisition has one row even if its coverage has several target components. Choose a component in the inspector to examine its coverage.

Selecting or hovering a record leaves the clock and camera in place. **Seek** pauses playback at the selected acquisition. **Fly to** moves the camera to the coverage target or a computed surface intercept when available. **Instrument** seeks and opens the configured sensor. The timeline overview includes loaded observations, and the expanded timeline has observation marks, previous and next exposure buttons, and a searchable chooser. A campaign span is a grouping of acquisitions.

Footprints, projected images and live frustums have separate display modes. Footprint **All** shows loaded coverage at any time. The display settings also offer accumulation through the current time. Pinning a footprint retains its coverage at other times, within the renderer’s limits. For images, **Auto** follows each enabled projection’s exposure, campaign or declared time policy. **All enabled** ignores time windows for enabled projections. **Off** hides the channel while retaining record settings. Select an image record to show, hide, pin, remove or change its opacity. Body Info reports enabled and actually displayed projection counts. Follow **Manage** to filter the browser to that target. See [image projection](observation-image-projection.md) for calibration and registration.

## Live archive search

**Archive search** makes a request only when you submit the form. Each page requests up to 24 records and selecting a result retrieves preview and product links. Resolution and illumination filters in the results operate on the current page and exclude missing values. **Load observation** adds one selected record to the scene. The browser retains up to 12 archive records at a time, and **Remove from scene** also releases its coverage and image. Switching scenes cancels pending requests and clears runtime records.

- **Cassini ISS / OPUS** searches by intended target, detector, observing interval and optional exact OPUS ID. Its optional region filter overlaps the archive’s observed latitude and longitude bounds. Those bounds provide coarse discovery, while the computed footprint uses acquisition geometry. Resolution is OPUS body-center resolution and can differ from scale on the surface. The browser opens on the September 10, 2007 Iapetus encounter. The OPUS preview is separate from the CISSCAL science product. Supported projection uses full-detector NAC VICAR I/F data, a display stretch that preserves detector row order, the NAIF ISS NAC pinhole model, and acquisition-time geometry. Where present, the science label’s `IMAGE_MID_TIME` supplies the exposure epoch. The Iapetus drape uses the scene’s reference ellipsoid. Lens distortion, ridge relief, and photogrammetric pointing corrections can affect alignment. [OPUS API](https://rms-opus.readthedocs.io/en/latest/api_guide.html) · [Cassini ISS calibration](https://pds-rings.seti.org/cassini/iss/calibration.html)
- **LRO LROC NAC / ODE** searches the Moon by a longitude/latitude rectangle and optional UTC bounds and product ID. The archive handles footprint overlap or containment. Loaded polygons represent archive coverage on the reference surface, including interior rings when provided. The Lunar ODE coordinates are east-positive and planetocentric, and LRO supplies the Moon mean-Earth/polar-axis reference. The viewer reports a frame mismatch if the scene uses a different body-fixed frame. [Lunar ODE coordinates](https://ode.rsl.wustl.edu/moon/pagehelp/Content/Frequently_Asked_Questions/Coordinate_System.htm) · [LRO reference](https://pds-imaging.jpl.nasa.gov/documentation/LRO_Coordinate_System.pdf) The product label and any available browse product remain usable without spacecraft kernels. [ODE REST guide](https://oderest.rsl.wustl.edu/ODE_REST_V2.1.5.pdf)

### Iapetus encounter kernels

The stock Cassini SOI scene has the common instrument, frame, clock and planetary definitions. Loading a supported September 10, 2007 Iapetus exposure fetches two reconstructed kernels through the [USGS ISIS Data Area](https://astrogeology.usgs.gov/docs/how-to-guides/environment-setup-and-maintenance/isis-data-area/). The viewer verifies the files against SHA-256 hashes of the [NAIF SPK](https://naif.jpl.nasa.gov/pub/naif/CASSINI/kernels/spk/200128RU_SCPSE_07236_07262.bsp) and [NAIF CK](https://naif.jpl.nasa.gov/pub/naif/CASSINI/kernels/ck/07252_07257ra.bc) and resolves the acquisition in a separate SPICE pool. This leaves the live scene’s kernel precedence and playback time alone. The calibrated image itself downloads only when its projection is admitted.

An optional `VITE_CASSINI_ARCHIVE_KERNEL_BASE_URL` can point to a static directory containing the same two kernel filenames. NAIF's direct URLs do not allow browser cross-origin requests. If the kernel fetch or pose resolution fails, the browser retains the metadata, preview and science product link.

The [SBIB Iapetus documentation](https://sbn.psi.edu/pds/sbib/data/PDS-Iapetus/about.html) describes a separate set of map-projected products and ISIS cubes. These could serve as independent checks or as surface imagery. Camera projection in this browser uses the original calibrated detector products.

## Embedded viewer

The Observations browser can be disabled with `ui.observationBrowser: false`. Embeds opt in to search by passing trusted `observationArchives` adapters when mounting. A host can add or replace scene-scoped records through `viewer.observations.replace(source, records)` and remove them with `viewer.observations.remove(source)`. Use the core `Observation` model for supplied polygons, unavailable coverage and recorded or simulated images. A host can supply a target-fixed pose or mission-state camera attachment without SPICE.

`ViewerControl` exposes `listObservations`, `selectObservation`, `setObservationFootprintPinned`, `clearObservationFootprintPins`, and `setObservationDisplayMode`. Pass the scene-scoped record reference from `listObservations` to select, seek, fly to, open the instrument or pin a coverage component. Projection actions use the [projection control methods](observation-image-projection.md#integration-with-28-and-107).

## Bennu archive availability

The [SBIB Bennu guide](https://sbn.psi.edu/pds/sbib/data/PDS-Bennu/about.html) documents a map-based database for raw and I/F OCAMS products. The PDS Registry returned a real Recon C record with an acquisition time, mission phase, and versioned label and FITS URLs. The Registry response lacked cross-origin access, and the Small Bodies archive rejected requests for the returned product links in validation. Bennu browsing currently uses the replay's loaded records. A live adapter or an index generated from official archive metadata still needs a usable product download path and enough geometry to support region filtering. [PDS Registry product](https://pds.nasa.gov/api/search/1/products/urn:nasa:pds:orex.ocams:data_calibrated:20200303t210640s377_pol_iofl2pan.fits)

## Reproduce the viewer checks

With the viewer running locally, point the browser check at its URL. The live checks contact OPUS, the USGS kernel mirror, and ODE. The projection check uses a calibrated detector image absent from the Cassini catalog.

```sh
CL_VIEWER_URL=http://127.0.0.1:5218/ CL_LIVE_ARCHIVES=1 CL_ARCHIVE_PROJECTION=1 \
  node scripts/test-observation-browser.mjs
```

The test defaults to `co-iss-n1568126253`. Set `CL_OPUS_PRODUCT=co-iss-n1568127165` to check a less oblique frame showing crater and ridge detail. In Chrome, `co-iss-n1568127165` showed crater and ridge detail with the clock still at the 2004 replay epoch. Its calculated ellipsoid footprint bounds were within 0.042° of the independently published OPUS bounds. Viewed along the recorded detector, the draped image had a grayscale correlation of 0.999 with the OPUS browse rendition. These checks establish detector orientation and approximate coverage, with no terrain control point adjustment. The first frame's 77.4° boresight emission means the projector's grazing-angle limit suppresses part of its footprint.
