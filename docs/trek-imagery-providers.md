# External imagery providers

In a scene with an imagery-capable surface, open the body’s **Imagery** stack in **Surface layers** and choose **Add imagery**. The body inspector’s Add imagery button opens the same browser. Visible rows check compatibility as needed. Open a product for its advertised footprint, source details, or required configuration. Add a compatible product from its row or details. Adding checks a raster tile before changing the stack. Remove the same runtime layer from either view, or return to the stack to change visibility, opacity, or order. The standalone host opts applicable scenes into the adapters through the renderer plugin lifecycle. Embed hosts can import the factories for Trek, GIBS, or CTX from `@cosmolabe/viewer/imagery-providers` and pass the selected adapters in `mountCosmolabe(..., { imageryProviders: [...] })`.

Ordinary globes with catalog radii and a known fixed frame can browse and add imagery. The first validated addition starts an imagery-only ellipsoid using the existing globe map under the runtime layers. Discovery and failed validation leave the static globe in place. Removing the last layer disposes the streamed surface. The runtime globe compositor supports geodetic and planetocentric source grids on the actual reference ellipsoid. Shape models and displacement-mapped globes need a separate validated surface mapping.

## Trek discovery and registration

- JPL’s 2019 workshop describes `searchItems` with paging, facets, and geometry. The current Moon endpoint returned 9,391 unfiltered entries (including nonproducts), 1,256 with the `itemType=product` facet, and 20 matches for the `key=WAC` query. Offsets 0 and 5 produced different UUIDs with the same total. A nonsense key returned zero. The observed query is a combined title/product-label phrase and full-text prefix. Faceting on `item_UUID` retrieved the same single record for Moon and Enceladus. [JPL 2019 workshop, slide 6](https://pds-engineering.jpl.nasa.gov/wp-content/uploads/documents/Data%20Service%20Initiative/Solar%20System%20Treks.pdf#page=6)
- The public WMTS directory documents REST per product. The app requests capabilities for products being inspected and uses the actual matrix identifiers, extent, styles, tile formats, and tile address template. The directory’s internal JSON config shows the `polar` path shared by NP and SP. Requests to `np` and `sp` returned 404. Moon and Mars returned the same combined polar records for both portal projection parameters, so those parameters alone cannot identify a hemisphere. Ceres returned 500 on the older directory query and succeeded on `eq/searchItems`. An aggregate capabilities endpoint remains unverified. [Public WMTS directory](https://trek.nasa.gov/tiles/apidoc/)
- Moon and Enceladus use live paginated equatorial product search and resolve a selected UUID via the observed `getLayerServices` response. The Mars and most other search/service routes answered HTTP requests but omitted `Access-Control-Allow-Origin` for the local viewer origin. Their dated discovery index is a bounded subset of provider metadata. Checked-in metadata is immutable between regenerations. Browse results disclose the snapshot date and indexed layer count, including when the query has zero matches. **Refresh source** reloads a live catalog. **Recheck services** keeps the saved catalog and refreshes each inspected service on its next capabilities request.
- The indexer reads a limited number of pages per body. For Mars and Mercury it samples additional pages and can replace some entries with likely equatorial raster products when candidates are available. A separate polar sample and some unsupported entries remain discoverable. The December 3 run did not find replacements beyond the existing sample. Where the Solr response has a Trek tile-directory thumbnail, the parent product path is a **candidate** WMTS endpoint. The plugin checks the product layer and registered grid in the actual capabilities before offering Add. The grouped icy-moon directory repeats UUIDs, so it uses body plus projection and product path for identity. Callisto uses published frontend basemap metadata. Its separate product-service route answered for the basemap UUID. These portal feeds are observed implementation interfaces. The viewer loads the bounded snapshot only when a dated body is requested.
- The picker lazily displays published Trek thumbnails, a low-resolution GIBS WMS image at the advertised default or latest date, and a representative CTX source tile. A missing preview leaves the product usable. Compatibility reasons from available metadata appear in the list. For Trek, visible rows automatically check their services with at most two concurrent checks. Later rows can check on demand when selected or added. If native resolution is absent, the browser labels the finest compatible advertised matrix spacing as grid spacing. Add still validates a real source tile.
- **In current view** compares advertised coverage with an approximate reference-surface footprint of the main camera. Layers without interpretable bounds are excluded. The browser progressively displays matching results while it checks source pages. Coverage, type, and compatibility filters apply across the fetched results. The footprint updates locally as the camera moves, at most four times a second. A saved polygon uses its advertised geographic envelope as a fixed filter. The browser reports an incomplete search if the source fails or reaches the 128-page limit. A Moon Trek probe returned 20 WAC products for the plain query and zero after adding a polygon inside the global WAC mosaic, both without a projection and with several projection values. The browser uses local coverage filtering so that behavior cannot silently omit valid matches. The regional outline appears on the reference ellipsoid and refines against displayed terrain. These envelopes represent advertised bounds and may include gaps in valid source pixels.
- Sampled equatorial grids have a 2×1, 256-pixel root with origin −180°, +90° and double the subdivisions per level. The advertised WMTS scale uses a reference radius of about 6,370,984 m. The plugin verifies the scale across both axes and all matrices and uses it to recover degrees. Physical grid spacing uses the body’s published reference radius. It treats the selected exact fixed-frame realization as **assumed** and only enables audited body/CRS combinations. A lunar principal-axes frame, a polar grid, ambiguous body registration, native scalar products, and vector products are excluded. Hillshades and colorized elevation are visualizations with baked illumination.
- NASA GIBS is a preset for the existing generic geographic WMTS path. The CTX adapter validates the Mars 2000 sphere grid from the Esri metadata, including tile dimensions, extent, north-origin addressing, and resolution at every level. Its 5 m/px is the producer’s mosaic spacing. The tile grid spans the globe and the mosaic spans ±88° with gaps. Direct WMTS, XYZ, and TMS use the same stack. [GIBS service documentation](https://nasa-gibs.github.io/gibs-api-docs/access-basics/) · [Murray Lab mosaic](https://murray-lab.caltech.edu/CTX/) · [Esri CTX MapServer](https://astro.arcgis.com/arcgis/rest/services/OnMars/CTX/MapServer)

Regenerate the provider index from a networked checkout with the current UTC snapshot date.

```sh
python3 scripts/update-trek-imagery-index.py --date 2026-12-03
```

## December 2, 2026 per-body audit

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

### December 5 indexed service audit

`python3 scripts/audit-trek-imagery-index.py` checks the dated index, which contained 504 records. Of these, 318 passed the audit’s capabilities checks for a body-scoped equatorial REST service, browser CORS, a raster format, and a consistent angular grid. Service checks establish the grid and advertised format. Add separately probes up to eight tiles spread across the footprint and multiple matrix levels, skipping missing and fully transparent samples. Uniform opaque imagery can pass. Moon and other live search results beyond the snapshot are outside these counts.

The 186 exclusions comprised 113 scalar products, 32 polar products, 23 records without a REST path, 15 vector products, one grid with incompatible angular dimensions, and two failing capabilities endpoints (HTTP 403 and 404).

| Body | Matching indexed rasters | Registered WMTS CRS suffix |
| --- | ---: | --- |
| Europa | 44 | `EPSG::104915` |
| Callisto | 1 | `IAU2000::50400` |
| Venus | 14 | `EPSG::104902` |
| Io | 7 | `IAU2000::50100` |
| Ganymede | 4 | `OGC:2:84`, with portal metadata `IAU2015::50300` |
| Dione | 2 | `:::60400` |
| Tethys | 2 | `:::60300` |
| Mimas | 1 | `:::60100` |
| Rhea | 1 | `:::60500` |
| Mars | 145 | `EPSG::104905` |
| Mercury | 20 | `IAU2000::19900` |
| Enceladus | 2 | `:::104929` |

Europa registration applies to matching services across the grid family. Samples from Galileo SSI observations E12ESCHAOS01 and E12ESMOTTLE01 contained imagery at matrices 11 and 12, respectively. For the newly registered bodies, the two root tiles of a representative global mosaic were assembled at 512×256 and compared with the viewer’s existing globe map. High-pass luminance correlation away from the poles favored east-positive longitude over mirrored and half-turn alternatives for all seven bodies. Correlations ranged from 0.34 for Venus to 0.72 for Ganymede. Original Io and Dione product documentation describes west-positive source coordinates. The served Trek mosaics align in east-positive coordinates. The exact fixed-frame realization remains assumed for each family. [USGS Venus mosaic](https://astrogeology.usgs.gov/search/map/venus_magellan_sar_fmap_left_look_global_mosaic_75m) · [USGS Io mosaic](https://astrogeology.usgs.gov/search/map/io_voyager_galileo_ssi_global_mosaic_1km) · [USGS Dione mosaic](https://astrogeology.usgs.gov/search/map/dione_cassini_voyager_global_mosaic_154m) · [Cassini mapping conventions](https://planetarydata.jpl.nasa.gov/img/data/carto/coiss_3006/document/mapping_iss.html)

Iapetus had ambiguous alignment. Ceres and Titan still need registration evidence, and Phobos, Vesta, Phoebe, Bennu, and Ryugu need surface-specific validation. The alternative Venus `TREK::104902` identifier remains outside the audited registration. The audit script reports counts by body, format and exclusion reason.

## Browser smoke

Serve the viewer and run `node scripts/test-imagery-providers.mjs http://127.0.0.1:5187`. It checks a real Moon product through the Surface layers imagery browser, then exercises the same runtime through the viewer API for Mars, Enceladus, GIBS, Murray Lab CTX, and custom XYZ. The test scene supplies reference spheres for Moon and Mars and a published quantized-mesh terrain source for Enceladus. It checks the drawn state and checks that the terrain manager survives adding and removing layers.

Run `node scripts/test-reference-globe-imagery.mjs http://127.0.0.1:5187` against the same server for a synthetic triaxial globe. The test covers mixed geodetic and planetocentric layers near the pole and antimeridian, alpha blending, uncovered basemap shading, sparse WMTS validation, cancellation, and layer removal and re-addition.

## Terrain browser checks

On the Curiosity at Mars scene in Chrome, the Pahrump Hills outline reached its first visible draw submission about 8 ms after pointer entry. Outline callbacks took at most 0.10 ms during the first 20 draws in that run.

A 100 px drag from the same eye position, 8 km above the local terrain target at a 60° FOV, gave these results. A local pivot produces more angular motion and less travel because it is much closer to the camera. Camera control settings and navigation math are unchanged.

| Orbit pivot | Pivot distance | Rotate speed | Zoom speed | Camera rotation | Eye travel |
| --- | ---: | ---: | ---: | ---: | ---: |
| Body center | 3,400 km | 0.022 | 0.013 | 0.38° | 22.49 km |
| Local overhead | 8 km | 0.665 | 0.399 | 10.11° | 1.41 km |
| Local oblique | 25.3 km | 0.282 | 0.169 | 5.49° | 2.42 km |

The browser smoke script logs both measurements.
