# External imagery providers

In a scene with an imagery-capable surface, open the body’s **Imagery** stack in **Surface layers** and choose **Add imagery**. The body inspector’s Add imagery button opens the same browser. Visible rows check compatibility as needed. Open a product for its advertised footprint, source details, or required configuration. Add a compatible product from its row or details. Adding checks a raster tile before changing the stack. Remove the same runtime layer from either view, or return to the stack to change visibility, opacity, or order. The standalone host opts applicable scenes into the adapters through the renderer plugin lifecycle. Embed hosts can import the factories for Trek, GIBS, or CTX from `@cosmolabe/viewer/imagery-providers` and pass the selected adapters in `mountCosmolabe(..., { imageryProviders: [...] })`.

Ordinary globes with catalog radii and a known fixed frame can browse and add imagery. The first validated addition starts an imagery-only ellipsoid using the existing globe map under the runtime layers. Discovery and failed validation leave the static globe in place. Removing the last layer disposes the streamed surface. The runtime globe compositor supports geodetic and planetocentric source grids on the actual reference ellipsoid. Spherical globes can carry their authored displacement texture onto the imagery tiles. The standard Moon retains its displacement, normal map and lunar lighting. Shape models and triaxial displacement maps need a separate validated mapping. The body inspector keeps the selected world as the imagery target and reports when its surface is unsupported.

## Trek discovery and registration

- JPL’s 2019 workshop describes `searchItems` with paging, facets, and geometry. The current Moon endpoint returned 9,391 unfiltered entries (including nonproducts), 1,256 with the `itemType=product` facet, and 20 matches for the `key=WAC` query. Offsets 0 and 5 produced different UUIDs with the same total. A nonsense key returned zero. The observed query is a combined title/product-label phrase and full-text prefix. Faceting on `item_UUID` retrieved the same single record for Moon and Enceladus. [JPL 2019 workshop, slide 6](https://pds-engineering.jpl.nasa.gov/wp-content/uploads/documents/Data%20Service%20Initiative/Solar%20System%20Treks.pdf#page=6)
- The public WMTS directory documents REST per product. The app requests capabilities for products being inspected and uses the actual matrix identifiers, extent, styles, tile formats, and tile address template. The directory’s internal JSON config shows the `polar` path shared by NP and SP. Requests to `np` and `sp` returned 404. Moon and Mars returned the same combined polar records for both portal projection parameters, so those parameters alone cannot identify a hemisphere. Ceres returned 500 on the older directory query and succeeded on `eq/searchItems`. An aggregate capabilities endpoint remains unverified. [Public WMTS directory](https://trek.nasa.gov/tiles/apidoc/)
- Moon and Enceladus use live paginated equatorial product search. Most other search and service metadata routes omit browser CORS. For those bodies, the viewer loads one compact static inventory per body on demand. The generator follows the named feeds to their reported end and looks up service metadata by UUID. The grouped icy-moon directory publishes the services directly. **Refresh source** reloads live metadata, while **Recheck services** refreshes capabilities on demand for dated inventories.
- The picker distinguishes unresolved service metadata, unsupported protocols/configurations, and incompatible advertised grids. A thumbnail is used as a preview. An advertised REST WMTS path, layer identifier, format and grid must pass compatibility checks before Add probes the raster.
- The picker lazily displays published Trek thumbnails, a low-resolution GIBS WMS image at the advertised default or latest date, and a representative CTX source tile. A missing preview leaves the product usable. Compatibility reasons from available metadata appear in the list. For Trek, visible rows automatically check their services with at most two concurrent checks. Later rows can check on demand when selected or added. If native resolution is absent, the browser labels the finest compatible advertised matrix spacing as grid spacing. Add still validates a real source tile.
- **In current view** compares advertised coverage with an approximate reference-surface footprint of the main camera. Layers without interpretable bounds are excluded. The browser progressively displays matching results while it checks source pages. Coverage, type, and compatibility filters apply across the fetched results. The footprint updates locally as the camera moves, at most four times a second. A saved polygon uses its advertised geographic envelope as a fixed filter. The browser reports an incomplete search if the source fails or reaches the 128-page limit. A Moon Trek probe returned 20 WAC products for the plain query and zero after adding a polygon inside the global WAC mosaic, both without a projection and with several projection values. The browser uses local coverage filtering so that behavior cannot silently omit valid matches. The regional outline appears on the reference ellipsoid and refines against displayed terrain. These envelopes represent advertised bounds and may include gaps in valid source pixels.
- Sampled equatorial grids have a 2×1, 256-pixel root with origin −180°, +90° and double the subdivisions per level. The advertised WMTS scale uses a reference radius of about 6,370,984 m. The plugin verifies the scale across both axes and all matrices and uses it to recover degrees. Physical grid spacing uses the body’s published reference radius. It treats the selected exact fixed-frame realization as **assumed** and only enables audited body/CRS combinations. A lunar principal-axes frame, a polar grid, ambiguous body registration, native scalar products, and vector products are excluded. Hillshades and colorized elevation are visualizations with baked illumination.
- NASA GIBS is a preset for the existing generic geographic WMTS path. The CTX adapter validates the Mars 2000 sphere grid from the Esri metadata, including tile dimensions, extent, north-origin addressing, and resolution at every level. Its 5 m/px is the producer’s mosaic spacing. The tile grid spans the globe and the mosaic spans ±88° with gaps. Direct WMTS, XYZ, and TMS use the same stack. [GIBS service documentation](https://nasa-gibs.github.io/gibs-api-docs/access-basics/) · [Murray Lab mosaic](https://murray-lab.caltech.edu/CTX/) · [Esri CTX MapServer](https://astro.arcgis.com/arcgis/rest/services/OnMars/CTX/MapServer)

Regenerate the provider index from a networked checkout with the current UTC snapshot date.

```sh
python3 scripts/update-trek-imagery-index.py --date 2026-12-05
```

## December 2, 2026 historical survey

HTTP probes used a local viewer Origin. In the table, `200 + CORS` means the representative advertised WMTS returned a capabilities document and a root raster response with cross-origin access. The grid identifier is the WMTS value; it sometimes differs from the product metadata CRS. A published terrain entry means the portal-configured quantized-mesh manifest and a root height tile each returned HTTP 200 with CORS. Coverage, terrain accuracy, and alignment need their own evidence. [Trek portal](https://trek.nasa.gov/) · [Trek WMTS directory](https://trek.nasa.gov/tiles/apidoc/) · [Grouped icy-moon directory data](https://trek.nasa.gov/tiles/apidoc/config/icymoonLayerList.json)

| Body | Discovery | Representative equatorial WMTS and access | Portal terrain |
| --- | --- | --- | --- |
| Moon | Live product search and UUID services. Portal also exposes combined polar search. | `EPSG::104903`, WAC mosaic, 200 + CORS. Enabled. | `moon_v14` published |
| Mars | Dated product and polar index. Live search and UUID services omit CORS. | `EPSG::104905`, THEMIS day IR, 200 + CORS. Enabled. | `mars_v14` published |
| Enceladus | Live body search and UUID services. Also listed in the grouped directory. | `:::104929`, Cassini ISS color, 200 + CORS. Enabled. | `enceladus/master` published |
| Mercury | Dated product and polar index. Search and UUID services omit CORS. | `IAU2000::19900`, MESSENGER global mosaic, 200 + CORS. Enabled for matching frame; HTTP validation. | `mercury_v1` published |
| Venus | Dated product index. Search omits CORS. | `EPSG::104902`, Magellan SAR, 200 + CORS. Registration pending. | `venus_v2` published |
| Europa | Dated product index. Search omits CORS. | `EPSG::104915`, Galileo SSI regional mosaics. Capabilities 200 + CORS. Sample root tiles returned 404 or small blank PNGs. Registration pending. | No active terrain URL found |
| Ganymede | Dated product index. Search omits CORS. | `OGC:2:84`, SSI products, 200 + CORS. Body-specific registration unresolved despite the Earth-style CRS label. | No active terrain URL found |
| Callisto | Dated basemap feed and observed basemap UUID service. Legacy search returned 404. | `IAU2000::50400`, Voyager/Galileo global, 200 + CORS. Registration pending. | Disabled in frontend config; the placeholder points to lunar terrain |
| Io | Dated product index. Search omits CORS. | `IAU2000::50100`, Galileo SSI, 200 + CORS. Registration pending. | `terrain/Io` published |
| Phobos | Dated product index. Search omits CORS. | `IAU2000::40100`, Mars Express/Viking mosaic, 200 + CORS. Registration pending. | `Phobos/master` published |
| Titan | Dated initial subset. Product index reported 130,367 records. The portal’s visible-layer query reported 73 and omitted CORS. | `IAU2000::60600`, Cassini ISS albedo, 200 + CORS. Registration pending. The product metadata and portal use different longitude/projection descriptions. | `titan_v3_shape` published |
| Vesta | Dated product and polar index. Search and UUID services omit CORS. | `IAU2000::2000004`, Dawn FC blend, 200 + CORS. Registration pending. | `vesta_v2` published |
| Ceres | Dated product index. Search omits CORS. | `IAU2000::104972`, Dawn FC global, 200 + CORS. Registration pending. | `ceres_v2` published |
| Bennu | Dated central per-body route. Body-local legacy route returned 404. | `OGC:2:84`, OSIRIS-REx products, 200 + CORS. Body-specific registration unresolved. | `bennu_v13` published |
| Ryugu | Dated initial subset. Search omits CORS. | `OGC:2:84`, Hayabusa2 ONC-T products, 200 + CORS. Body-specific registration unresolved. | `ryugu_v5` published |
| Dione | Grouped directory; no standalone search observed. | `:::60400`, Cassini/Voyager, 200 + CORS. Registration pending. | No terrain endpoint established |
| Iapetus | Grouped directory; no standalone search observed. | `:::60800`, Cassini/Voyager, 200 + CORS. Registration pending. | No terrain endpoint established |
| Mimas | Grouped directory; no standalone search observed. | `:::60100`, Cassini, 200 + CORS. Registration pending. | No terrain endpoint established |
| Phoebe | Grouped directory; no standalone search observed. | `:::60900`, Cassini, 200 + CORS. Registration pending. | No terrain endpoint established |
| Rhea | Grouped directory; no standalone search observed. | `:::60500`, Cassini/Voyager, 200 + CORS. Registration pending. | No terrain endpoint established |
| Tethys | Grouped directory; no standalone search observed. | `:::60300`, Cassini/Voyager, 200 + CORS. Registration pending. | No terrain endpoint established |

### December 4 follow-up for bare globes

- **Europa.** Galileo SSI observation E12ESCHAOS01 uses `EPSG::104915` with an east-positive planetocentric grid. Its bounds are 85.3908213°–86.8861354°E, 8.5275194°–9.1403801°N. NASA places Conamara Chaos at about 86°E (274°W), 9°N. The matrix set is `default028mm`, with an origin of −180°, +90°, top-origin rows, 256×256 PNGs, and no published matrix limits. Matrices 0–11 returned HTTP 200 with CORS. The root tile contained a few mostly transparent pixels, while row 923, column 3028 at matrix 11 contained a full image with contrast. The viewer probes a matrix that resolves the footprint and samples the overlay by body-fixed direction on Europa’s triaxial PCK ellipsoid. Chromium drew the mosaic through matrix 11, about 9.4 m/px, in the standard Solar System catalog. The fixed-frame realization is labeled assumed. [NASA Conamara Chaos](https://science.nasa.gov/missions/europa-clipper/europa-clipper-resources/a-closer-look-at-chaos-on-europa/)
- **Callisto.** The 1 km Galileo/Voyager mosaic uses `IAU2000::50400` and the same angular origin and tile structure, with PNG matrices 0–5. Sampled matrices returned HTTP 200 and CORS and contained nonblank imagery. Valhalla’s rings appear around 14.7°N, 56°W in the rendered view. The mapping uses planetocentric longitude and latitude with an assumed `IAU_CALLISTO` realization. [USGS Valhalla](https://planetarynames.wr.usgs.gov/Feature/6284) · [USGS global mosaic](https://astrogeology.usgs.gov/search/map/callisto_galileo_voyager_global_mosaic_1km)
- **Browser verification.** Headless Chromium rendered the live NASA rasters. A test-only transport forwarded the original upstream bytes and CORS headers through the Cloud proxy with TLS verification, because Chromium did not trust that proxy’s CA. The viewer itself uses direct requests.

### December 5 inventory and compatibility audit

The static inventories contain 1,033 records, of which 444 matched a registered raster grid in the capabilities audit. Run `python3 scripts/audit-trek-imagery-index.py` to reproduce the per-body service, CRS, format and exclusion counts. Capability checks cover the advertised matrix origin, scale, links, raster format and CORS. Add validates actual pixels using a bounded set of samples. Exact frame realizations remain assumed.

| Body | Upstream map-product feed | Indexed | REST WMTS / other resolved / unresolved | Compatible rasters | Exclusions by primary reason |
| --- | --- | ---: | ---: | ---: | --- |
| Bennu | 7 equatorial, product search | 7 | 6 / 1 / 0 | 0 | 5 surface mapping pending, 2 scalar |
| Callisto | 78 equatorial + 4 polar, frontend API | 82 | 81 / 0 / 1 | 77 | 1 unresolved, 4 polar |
| Ceres | 6 equatorial, product search | 6 | 5 / 0 / 1 | 0 | 5 registration pending, 1 scalar |
| Dione | 4 in Icy Moons directory | 4 | 4 / 0 / 0 | 2 | 2 polar |
| Europa | 108 equatorial, product search | 108 | 108 / 0 / 0 | 98 | 10 scalar |
| Ganymede | 6 equatorial, product search | 6 | 4 / 2 / 0 | 4 | 2 ArcGIS dynamic |
| Iapetus | 4 in Icy Moons directory | 4 | 4 / 0 / 0 | 0 | 2 registration pending, 2 polar |
| Io | 9 equatorial, product search | 9 | 9 / 0 / 0 | 7 | 2 scalar |
| Mars | 225 equatorial + 7 polar, product search | 232 | 166 / 42 / 24 | 145 | 14 vector, 1 ArcGIS dynamic/feature, 61 scalar, 1 nonmatching WMTS, 1 capabilities, 2 grid, 1 unresolved, 6 polar |
| Mercury | 53 equatorial + 11 polar, product search | 64 | 53 / 11 / 0 | 20 | 26 scalar, 7 capabilities, 1 HTTP 404, 10 polar |
| Mimas | 3 in Icy Moons directory | 3 | 3 / 0 / 0 | 1 | 2 polar |
| Phobos | 22 equatorial, product search | 22 | 21 / 1 / 0 | 0 | 1 vector, 17 surface mapping pending, 4 scalar |
| Phoebe | 1 in Icy Moons directory | 1 | 1 / 0 / 0 | 0 | 1 surface mapping pending |
| Rhea | 3 in Icy Moons directory | 3 | 3 / 0 / 0 | 1 | 2 polar |
| Ryugu | 361 equatorial, product search | 361 | 360 / 1 / 0 | 0 | 1 scalar, 360 surface mapping pending |
| Tethys | 4 in Icy Moons directory | 4 | 4 / 0 / 0 | 2 | 2 polar |
| Titan | 73, portal visible layers | 73 | 73 / 0 / 0 | 73 | — |
| Venus | 25 equatorial, product search | 25 | 25 / 0 / 0 | 14 | 1 CRS, 10 scalar |
| Vesta | 15 equatorial + 4 polar, product search | 19 | 19 / 0 / 0 | 0 | 14 surface mapping pending, 1 scalar, 4 polar |

Moon and Enceladus use live `eq/searchItems`. The product facet reported 1,256 and 17 records respectively. Their service and raster compatibility status is evaluated on demand. Other Trek views may expose records beyond the feeds in the table. The grouped Icy Moons feed lists published services, with no independently verified broader inventory. Mars’s separate `listVisibleLayers` reported 1,674 entries, returned a maximum of 1,000, and repeated the first page at a different offset. All 164 searchable records in that response were present in the complete product-search result. The index covers the searchable product feed and combined polar feed. Additional nonsearchable sublayers in that separate inventory have unknown completeness. The Titan raw archive reported 130,367 records and is separate from the 73 published visible layers.

Callisto’s frontend uses uppercase `EQ` under `/callisto/TrekServices/api/products/callisto/`. Its mission-group endpoint returned 77 Galileo entries, including SSI products 5513, 5300, 6800 and 6801 and the NIMS mosaic. The uppercase equatorial feed includes those products and the Voyager/Galileo basemap. UUID resolution for 5513 identifies `GLL_SSI_Imagery_154mpp_5513r`, an `IAU2000::50400` REST WMTS raster. The UUID lookup for Mars Global Geology identifies `SIM3292_Global_Geology`. Its WMTS document advertises the registered Mars angular grid and an ArcGIS REST PNG tile URL. The published scales differ slightly between levels. The grid validator accepts bounded rounding below one-eighth of a pixel and maps the verified full-world grid to exact angular limits. [Callisto Galileo inventory](https://trek.nasa.gov/callisto/TrekServices/api/products/callisto/EQ/product/mission/Galileo?rows=100) · [Mars Global Geology WMTS](https://trek.nasa.gov/tiles/Mars/EQ/SIM3292_Global_Geology/1.0.0/WMTSCapabilities.xml)

Titan’s source WKT uses a 180°E central meridian and a 2,575 km sphere. The portal’s bounding boxes for global products pair Trek grid longitude −180°…180° with source east longitude 0°…360°. Both `IAU2000::60600` and `EPSG::104943` WMTS families use that mapping where the product metadata declares Titan’s `IAU2000::60600`. Comparing seven assembled root-level ISS, VIMS and SAR mosaics against the geodetically controlled Titan basemap favored a half-turn without mirroring. High-pass luminance correlations ranged from 0.27 to 0.88 with the half-turn, versus −0.01 to 0.05 under the other tested alignments. On P19658, 5×5 root-pixel mean brightness at the registered Xanadu, Tui and Belet coordinates was 176, 185 and 28. Kraken and Ligeia were 87 and 78. The renderer samples native grid coordinates and converts coverage to body longitude for display. [Titan controlled ISS release](https://doi.org/10.5066/P14FAEKS) · [Basemap source and landmarks](../apps/viewer/test-catalogs/textures/README.md#titandds)

Iapetus’s representative mosaic had ambiguous alignment. Ceres needs body/grid registration evidence. Phobos, Vesta, Phoebe, Bennu and Ryugu need surface-specific validation. Other audited grids retain their established registrations. [USGS Io mosaic](https://astrogeology.usgs.gov/search/map/io_voyager_galileo_ssi_global_mosaic_1km) · [USGS Dione mosaic](https://astrogeology.usgs.gov/search/map/dione_cassini_voyager_global_mosaic_154m)

## Browser smoke

Serve the viewer and run `node scripts/test-imagery-providers.mjs http://127.0.0.1:5187`. It checks a real Moon product through the Surface layers imagery browser, then exercises the same runtime through the viewer API for Mars, Enceladus, GIBS, Murray Lab CTX, and custom XYZ. The test scene supplies reference spheres for Moon and Mars and a published quantized-mesh terrain source for Enceladus. It checks the drawn state and checks that the terrain manager survives adding and removing layers.

Run `node scripts/test-solar-system-imagery.mjs http://127.0.0.1:5187` to exercise the standard Solar System catalog. It checks body targeting from Earth to Moon, live imagery on Moon, Callisto, Mars and Titan, and layer removal. It hovers Callisto SSI 5513 and uses Go to coverage before adding the layer and after removing it. Both previews use the body's reference figure and leave tile streaming idle. With terrain in view, the outline drapes over the drawn geometry. Static displacement maps affect rendering, while coverage previews on static globes use the reference figure. Over Montes Apenninus the test compares the same paused camera poses before, during and after tiled rendering, including a near-horizon view and a zoom across tile depths. It reports screenshot differences, changes in reference-surface picks, triangle counts and frame times. Coordinate navigation and picking still use reference geometry, and physical elevation queries still require a terrain source. Set `CL_IMAGERY_CAPTURES` to save screenshots.

In headless Chromium with software WebGL at 900 × 600, the tiled Moon matched the static overhead views to within the pixel threshold across both zooms. The near-horizon silhouette moved by at most one pixel, with no visible cracks in the tested mixed-depth view. Coordinate navigation returned the same poses and sampled reference picks differed by less than one metre. Removing the layer restored the static view. The static globe submitted 392,192 triangles. The streamed views submitted 393,216 triangles at the initial coarse depth, 3,072 at the close overhead pose, and 68,160 at the horizon. At the horizon, frame intervals averaged 574 ms before adding the layer, 874 ms while it refined, and 769 ms after removal in this software-rendered run.

Run `node scripts/test-reference-globe-imagery.mjs http://127.0.0.1:5187` against the same server for a synthetic triaxial globe. The test covers mixed geodetic and planetocentric layers near the pole and antimeridian, alpha blending, uncovered basemap shading, sparse WMTS validation, cancellation, and layer removal and re-addition.

## Terrain browser checks

Coverage outlines and camera targets were also checked with the streamed surface visible in the Moon cube terrain demo at Shackleton and the Curiosity at Mars demo at Dingo Gap. Both previews reused the configured terrain manager.

On the Curiosity at Mars scene in Chrome, the Pahrump Hills outline reached its first visible draw submission about 8 ms after pointer entry. Outline callbacks took at most 0.10 ms during the first 20 draws in that run.

A 100 px drag from the same eye position, 8 km above the local terrain target at a 60° FOV, gave these results. A local pivot produces more angular motion and less travel because it is much closer to the camera. Camera control settings and navigation math are unchanged.

| Orbit pivot | Pivot distance | Rotate speed | Zoom speed | Camera rotation | Eye travel |
| --- | ---: | ---: | ---: | ---: | ---: |
| Body center | 3,400 km | 0.022 | 0.013 | 0.38° | 22.49 km |
| Local overhead | 8 km | 0.665 | 0.399 | 10.11° | 1.41 km |
| Local oblique | 25.3 km | 0.282 | 0.169 | 5.49° | 2.42 km |

The browser smoke script logs both measurements.
