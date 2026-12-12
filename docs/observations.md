# Observations

Open **Observations** from the tool rail or command palette. **Loaded** lists products already present in the scene. Search by product ID, target, spacecraft, instrument, campaign or acquisition time. An acquisition with several coverage components has one timeline marker and one row. Expand the timeline for previous and next exposure navigation or the searchable chooser.

Selecting an acquisition or previewing a footprint leaves the clock and camera in place. **Fly to footprint** moves the camera to the surface when a usable footprint is available. The display settings control footprints, projected images, and live instrument frustums. Body Info shows how many enabled projections are actually displayed and links to the target's observation list. [Image projection](observation-image-projection.md)

## Find archive observations

Choose a target and, if available, an instrument. Search by UTC range, near the current clock, or by exact archive product ID. **Available replay coverage** uses loaded spacecraft position and attitude coverage to narrow Cassini's search and checks each candidate's target and instrument geometry. Use **Entire archive** to see products beyond those times. A coverage search checks archive results in batches. Use **Next** to continue when a batch has few matches.

Regions are optional on OPUS and Lunar ODE. **Current view** samples the target's visible surface. You can also choose a point on the globe, choose two corners of a view rectangle, or enter east-longitude and latitude bounds. Bounds can cross the 0°/360° seam. This search uses a geographic bounding rectangle derived from the picks. OPUS matches its published latitude and longitude extents. Lunar ODE tests its footprint polygons. Search options include archive-wide illumination bounds for Lunar ODE and a resolution limit for OPUS.

Select a result to see the browse image and product capabilities. Footprint previews stay separate from loaded records. **Show on surface** adds a verified image and displays it across clock changes. **Show footprint** pins coverage when only a footprint is available. Reopen a result to check for newly available geometry or image data. Showing the verified product upgrades its existing scene record and keeps its footprint pin.

Search indicates which products are in the scene and whether their projections are loading, drawn, hidden, failed, or enabled but waiting to draw. Hide an image or release a footprint from its result. Use **Remove from scene** in **Product details** to remove the record and its display. **Loaded** holds the per-record opacity and time display controls. The projector independently bounds image decoding and GPU residency.

**Seek clock** in Loaded and timeline clicks move the clock to the observation. **Replay acquisition** checks live position and pointing, then moves the clock and opens the instrument. A replay that fails preparation leaves the clock in place. Geometry may already be resident or available on demand if the scene supplies a geometry service.

### Cassini ISS

OPUS lists ISS exposures by target and detector. Finest-resolution order is applied by OPUS using the target's published body-center resolution. This can differ from local surface image scale.

Projection requires a full-detector NAC CISSCAL VICAR file and a resolved acquisition-time pose from the scene's SPICE geometry, plus an intercept on the reference surface. Where available, the verified label supplies `IMAGE_MID_TIME`. Inspection retrieves the detector label by byte range. The science pixels download when admitted by the projector. The pinhole camera uses the NAIF NAC instrument kernel and an intensity stretch that preserves detector row order. Lens distortion, relief and pointing corrections can affect alignment. [OPUS API](https://rms-opus.readthedocs.io/en/latest/api_guide.html) · [Cassini ISS calibration](https://pds-rings.seti.org/cassini/iss/calibration.html)

The stock Cassini observation replay furnishes its own catalog kernels. Observations outside its actual spacecraft or instrument coverage can still be inspected. The full-mission kernel-streaming prototype is tracked separately. [Cassini kernel streaming](https://github.com/AaronPlave/cosmolabe/pull/447)

### Lunar LROC NAC

Lunar ODE supplies CDR NAC search, archive footprints and browse products. Footprints use the Moon mean-Earth/polar-axis frame and require a compatible scene. NAC is a pushbroom instrument. Its CDR browse images are for inspection. [Lunar ODE coordinates](https://ode.rsl.wustl.edu/moon/pagehelp/Content/Frequently_Asked_Questions/Coordinate_System.htm) · [LRO reference](https://pds-imaging.jpl.nasa.gov/documentation/LRO_Coordinate_System.pdf)

The PDS has individually identifiable map-projected products in the NAC photometric (`SDPPHO`) and orthophoto collections. For example, ODE links a 355,001 KB four-band PDS image and XML label for `NAC_PHO_E009S3481_M106949300L`. LROC also publishes GeoTIFF orthophotos. Range requests and cross-origin access work on the sampled files. The viewer's runtime map imagery path accepts tiled imagery. It still needs a range-aware raster decoder and a frame-aware tiling or reprojection step for these products. [Photometric product specification](https://ode.rsl.wustl.edu/mercury/pagehelp/Content/Missions_Instruments/LRO/LROC/SDR/SDRPHO.htm) · [Example georeferenced orthophotos](https://data.lroc.im-ldi.com/lroc/view_rdr/NAC_IFPASP_20687N066856_1)

### Bennu

Use the replay's loaded camera observations. A live Bennu archive adapter still needs a working download path and region search. The PDS Registry published Recon C metadata, but the corresponding FITS and label links returned HTTP 403 during validation. [PDS Registry product](https://pds.nasa.gov/api/search/1/products/urn:nasa:pds:orex.ocams:data_calibrated:20200303t210640s377_pol_iofl2pan.fits)

## Embedded viewer

Embeds opt in to archive search with `observationArchives` at mount. Built-in and host providers use the same search, inspection and materialization contract. Give each integration a unique `id`, such as `opus:cassini-iss`, and use `archiveName` for the archive label. A provider can declare region and sort support, return per-product availability and supply its own footprint or image loader. For live replay, `replay` prepares geometry at the acquisition epoch without changing the live clock. The optional `replayResident` check reports whether that geometry is already live.

Hosts can add or replace scene-scoped records through `viewer.observations.replace(source, records)` and remove them with `viewer.observations.remove(source)`. Supply verified polygons, explicit registered camera poses or mission-state camera attachments without requiring SPICE. Set `ui.observationBrowser: false` to hide the tool.

`ViewerControl` exposes `listObservations`, `selectObservation`, `replayObservation`, `setObservationFootprintPinned`, `clearObservationFootprintPins`, and `setObservationDisplayMode`. Pass a scene-scoped record reference from `listObservations` for record actions. Use `selectObservation(ref, { action: 'seek' })` for a clock seek, and await `replayObservation(ref)` to prepare geometry and replay. The synchronous `instrument` action requires resident live geometry and returns false if it is unavailable. [Projection control methods](observation-image-projection.md#integration-with-28-and-107)
