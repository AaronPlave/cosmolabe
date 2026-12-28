# Planetary named places (#191)

Open **Catalog → Mars and Moon places**, then use the command palette (Ctrl/Command K) to search **Jezero**, **Shackleton**, or **Alpha**. Select a result to open **Navigate → Places**, inspect its provenance, **Fly to**, **Jump to**, or **Copy coordinates**. Body/type filters, word prefixes, accent folding and catalog-provided aliases work in the existing palette. The tracked body sorts first. Names are indexed even when their drawings are hidden.

The shipped scene loads ordinary, preconverted static GeoJSON through the existing `geographicLayers` loader. There is no account, GIS backend, Gazetteer API dependency, runtime KML parser, Python dependency, or required build/conversion step for viewers. Its body positions are illustrative; its example mission/user site is explicitly synthetic, not a claim about a real mission observation.

## Named targets and release

Navigating to a place keeps its stable reference and name with the shared surface target; the HUD shows the name, with resolved coordinates, convention and height source in its tooltip. The name survives landing and terrain refinement. Generic coordinate and picked-surface targets continue to show coordinates. “Surface orbit” describes the existing surface pivot in the HUD; it does not introduce another camera mode.

The HUD target × and the geographic Escape layer share `releaseSurfaceTarget()`: release the pivot to the tracked body center, clear the active named-target highlight, and preserve camera position, time, tracking and independent place inspection. Escape first blurs focused text entry (without clearing it), respects existing tools/popovers, then stops an active flight, dismisses visible inspectors, then releases the target; a selected-only place can be dismissed without creating or releasing a camera target. Replacing a target, navigating to another body, or reloading the scene drops the old target association.

## Geographic names and source semantics

Open **Display → Labels → Geographic names** to enable geographic names separately for Mars and Moon. These toggles are independent of body labels and graticules, and are enabled initially in the Places demo. Other catalogs remain opt-in unless they declare `defaultGeographicNames`, an array of body names. By body controls visibility per body. Name sources groups Gazetteer storage chunks into one logical source toggle with attribution and count; mission/user sources stay distinct. Hidden sources remain searchable. A selected place retains a highlighted name independently of those toggles. Navigate has a single rail entry with **Places** (in-panel name search and body filter) and **Coordinates** (the shared coordinate form). The selected-place summary displays and copies hemisphere-marked planetocentric coordinates for Navigate’s default input. One Place details disclosure holds provenance, original conventions, normalized planetographic coordinates and indicative extent. The body filter follows tracking until explicitly changed. The results list also filters by feature type and, in mixed catalogs, official versus mission/user origin. Type choices follow the current body/origin; unavailable types reset. Sort makes the default relevance ranking explicit and also offers name A–Z/Z–A or indicative diameter largest/smallest. Source diameters appear on result rows; unknown diameters sort last in either size order. Explicit sorting applies before the result cap. Clearing place information leaves an active camera target intact. Clicking a geographic name selects the same imported feature through the shared scene-picking channel; double-clicking uses the same channel to Fly to that place. Probe and measurement gestures retain their existing precedence.

Names use a visualization priority independent of scientific diameter. Relevant spatial cells are projected and ranked before admitting at most **512 candidates total** and **32 placements**. Whole-globe layout uses generous spacing, yielding a handful of major names; regional/local tiers enter as their projected extent grows. The selected place wins ordinary-name collisions. Body labels, measurement/probe/event callouts and shell panels reserve space first; contours avoid place labels. Names are centered text with a dark halo, no filled cards.

Stable place references own DOM nodes, placement eligibility and opacity. Apparent size enters at 100% and exits below 75% of the threshold; accepted names retain contested placement with a 20-point takeover margin. Entering names need at least 12 px extra collision clearance. A replacement reserves its slot while the predecessor fades, then enters, without overlapping text. Ordinary omissions fade and retained IDs reserve candidate admission. Only accepted, at least half-opaque names are pickable. Each fade lasts 250 ms; proven backside/LOS occlusion and external annotation collisions evict immediately. Cheap projection follows camera motion every frame. Physical sampling/LOS uses a **2 ms work scheduler** with at least one query making progress, prioritizing selected and retained names then oldest checks. Under budget pressure an accepted name retains its last completed visibility, never a fabricated occlusion. Unchecked new names remain hidden. Results refresh after 200 ms or a 0.2% camera-distance tolerance; a deferred query can extend that age until scheduled. Metrics include cumulative enters/exits and collision handoffs, LOS checks/deferred checks and projection candidates.

| Default feature type/extent | Class | Importance | Enter threshold (projected pixels) |
| --- | --- | --- | --- |
| Mountains/valleys/chasmata ≥100 km | major | 90 | 24 |
| Smaller mountains/valleys/chasmata | regional | 65 | 70 |
| Mare/terra/regio/planum/planitia ≥1000 km | major | 80 | 45 |
| Smaller terrain regions | regional | 60 | 100 |
| Craters ≥150 km | regional | 45 | 120 |
| Other nomenclature / small craters | local | 25 | 70 |
| Mission/user sites | site | 55 | 100 |

These are cartographic defaults authored by this viewer, **not Gazetteer importance claims**. Optional GeoJSON properties `labelImportance` (0–100), `labelClass` (`major|regional|local|site`) and `labelMinPixels` (4–2000) override visualization only. A point without diameter uses 0.5% of body radius solely for apparent-size eligibility, never as geometry. Olympus Mons and Valles Marineris are major features eligible globally when front-facing; Jezero and Shackleton are small craters and enter regionally/locally when large enough on screen. The synthetic Alpha user site enters locally; any selected place bypasses LOD but still obeys physical occlusion and higher-priority annotations.

Heightless labels follow the **currently rendered surface**, using the existing probe/pin surface-hit path. A bounded radial ray re-seats the label as visible terrain LOD changes; `data-anchor="rendered-surface"` and the `rendered` metric identify that presentation result. It is not a conversion of areoid heights or a claim about physical elevation accuracy. If no rendered hit is available, a resident supported-datum terrain sample or the declared reference shape remains the explicit fallback. Explicit source heights are preserved.

Projection and close-range visibility use the completed surface anchor, rather than rejecting a point against its original reference ellipsoid. A conservative relief envelope admits terrain-basin candidates even when the camera is below that ellipsoid; rendered line of sight still hides ridges and backside terrain. Near-camera candidates resolve their surface anchor before frustum admission. The same 2 ms scheduler bounds re-seating and LOS. A line-of-sight result holds only for the view it was taken from: ordinary camera motion keeps a name's last result while a refresh runs, however long that takes, but after a jump or time seek (more than a tenth of the distance to the body in one frame) a name not yet on screen waits for a query from the new view rather than entering on the old one, and a name already shown keeps its place only until its own query from the new view, which runs first, says whether it is still visible. A warm regional cache is capped at 1,024 samples to avoid repeatedly probing offscreen names. The source point remains unchanged and is never presented as a surveyed landing location, measured terrain elevation or authoritative feature boundary.

Fly and Jump consume #270’s shared `goToCoordinates` → `navigateToSurfaceTarget` path, including its surface pivot, terrain refinement and clearance-aware arc. Copy coordinates returns a hemisphere-marked planetocentric latitude/longitude pair pasteable into Navigate’s defaults (choose the indicated body). Same-body navigation retains selection; navigation to another body clears details and highlight together. Flight endpoints follow body motion/rotation, the normal origin switch applies on arrival, manual input interrupts a flight, and subsequent body navigation clears the place target. Both tabs share the session’s view preset and range, including the body-scale automatic range and normal flight duration. A positive source diameter offers explicit suggested feature framing in Place details; it never silently changes the default view or defines geometry.

## Static catalog workflows

The example is [`apps/viewer/test-catalogs/planetary-places.json`](../apps/viewer/test-catalogs/planetary-places.json). It requires `places/mars.json` and `places/moon.json`, each of which references adjacent GeoJSON chunks. Any scene with matching body names can require either companion catalog. See [geographic-layers.md](geographic-layers.md) for the shared coordinate and provenance contract.

- **Catalog-relative files:** retain the declaring catalog's relative paths and load the scene normally.
- **Hosted HTTPS:** host the JSON/GeoJSON as static files. Cross-origin hosts must permit the viewer origin through CORS. `require` and layer sources resolve relative to their declaring catalog, not the viewer page.
- **Local multiple files:** open the scene, required catalog JSONs and all referenced GeoJSON files together. Include referenced textures/models if the scene uses them. The supported flat-file workflow requires unambiguous basenames.
- **Local directory:** open/drop the containing directory to retain relative paths. Missing exact directory paths do not fall through to another same-named file or a network fallback.

Missing, malformed, CORS-blocked, timed-out and oversized geographic files, and files whose features are all invalid, are optional-source failures. They retain diagnostics in Places and the geographic layer store; other valid sources and the body scene still load. The entire geographic `require` graph shares a **15-second deadline**, 64 source attempts and a 16 MiB scene byte budget. Per-catalog limits remain 16 layers/8 MiB; each source remains below 2 MiB/5,000 features. Sources are parsed sequentially in disposable workers. The place index keeps at most 20,000 named points and reports overflow instead of silently claiming full search coverage.

## Verified USGS snapshots

Source: [USGS/IAU Gazetteer GIS Downloads](https://planetarynames.wr.usgs.gov/GIS_Downloads), retrieved **2026-10-21**. These are rolling downloads; the webpage says nightly generation, while the packaged metadata contains older publication/maintenance dates. The archive SHA-256 identifies the tested snapshot; an old metadata publication date is not treated as a current release version. Attribution: **USGS/IAU Gazetteer of Planetary Nomenclature** (USGS Astrogeology, on behalf of the IAU WGPSN, supported by NASA).

The [USGS KML guidance](https://planetarynames.wr.usgs.gov/Page/Website#CoordinateSystems) declares **east-positive, planetocentric, −180..180 coordinates**. The actual KML `<Point><coordinates>` values conform. Its `center_lon` metadata field can instead contain 0..360 values: it must not replace the point geometry. The packaged `.prj` declares Mars 2000 equatorial radius 3396.19 km/inverse flattening 169.8944472236118 (polar radius 3376.2 km), and a Moon 2000 sphere of 1737.4 km.

| Snapshot | Archive bytes | KML bytes | Placemark records | Converted points | Skips | GeoJSON bytes / chunks |
|---|---:|---:|---:|---:|---|---:|
| `MARS_nomenclature_center_pts.kmz` | 2,613,250 | 2,577,370 | 2,052 | 2,051 | 1 exact duplicate Bohar, feature 16054 | 1,558,267 / 1 |
| `MOON_nomenclature_center_pts.kmz` | 11,718,225 | 11,682,362 | 9,087 | 9,087 | 0 | 7,196,489 / 4 |

Archive SHA-256:

```text
Mars 3175bcd14991fe875ab0ca2d04db2e5cb1fc2f15b10271fca91ccc92cf6091b7
Moon 03f6c18254f35e1a83421825341d522b0cca73e90da000bf68c6fff4284ce40e
```

Each archive contains one KML, one `.prj` and one metadata XML, stored without ZIP compression. Field layout is `<ExtendedData><SchemaData><SimpleData name="…">`; real fields include `clean_name`, `type`, `diameter`, `link`, approval, origin, bounds and quadrangle metadata. Names come from `<name>`. Gazetteer `link` URLs provide durable feature IDs; the KML Placemark IDs are generated row numbers.

Concrete anchors from these snapshots:

| Place | Gazetteer ID | Source east longitude | Source planetocentric latitude | Indicative diameter, km |
|---|---:|---:|---:|---:|
| Jezero | 14300 | 77.6873 | 18.4082 | 47.521198 |
| Shackleton | 5450 | 129.78 | −89.67 | 20.924982 |

The normalized Jezero latitude shown in the viewer is **geodetic**, approximately 18.61185°, on the declared Mars ellipsoid. That difference from source planetocentric latitude is intentional. Original coordinates and metadata remain in the imported feature. Small real-source KML excerpts exercise these records and negative longitudes in offline CI. Full static snapshots, sizes, per-chunk hashes and provenance are recorded in [`places/sources.json`](../apps/viewer/test-catalogs/places/sources.json).

Moon currently fits just below the converter's conservative 7.5 MB budget. Future full-body snapshots may grow beyond it: conversion must fail explicitly instead of dropping records or relaxing renderer budgets. Split larger datasets into independently loaded regional catalogs after profiling.

The lunar snapshot uses the **LOLA 2011 control network** named by
[USGS GIS Downloads](https://planetarynames.wr.usgs.gov/GIS_Downloads).
The [2012 USGS update](https://planetarynames.wr.usgs.gov/News?page=37)
explains that coordinates were aligned to the December 2011 LOLA LDEM_128
hillshade; the [LOLA product specification](https://pds-geosciences.wustl.edu/lro/lro-l-lola-3-rdr-v1/lrolol_1xxx/document/rdrsis.htm)
declares DE421 mean Earth/polar axis. The companion catalog therefore explicitly
sets `geographicCoordinates.frame` to `MOON_ME_DE421`. The Moon 2000 sphere
in the PRJ describes shape; it does not identify the SPICE `IAU_MOON` attitude.
No point, ID, source hash or source field changes. These approximate feature
centers remain identification anchors, with no surveyed landing accuracy claim.

## Moons of Jupiter and Saturn (#290)

Per-body center-point archives from the same USGS bucket, retrieved **2026-12-24**, converted with `--latitude planetocentric --longitude-direction east --longitude-domain=-180..180 --layer-id {body}:usgs:places`. The sphere radius is the one in each archive's own `.prj`, not the scene's globe radius. Every KML point equals the archive's `center_lon`/`center_lat` fields after wrapping. No point was skipped except for Dione, below. Hashes, sizes and acceptance points are in [`places/sources.json`](../apps/viewer/test-catalogs/places/sources.json).

| Body | Names | `.prj` sphere, km | GeoJSON bytes | Defining crater, °W: IAU 2009 / Gazetteer |
|---|---:|---:|---:|---|
| Europa | 129 | 1562.09 | 92,134 | Cilix 182 / 181.90: −0.10°, 2.7 km |
| Ganymede | 196 | 2632.34 | 142,244 | Anat 128 / 128.00: 0 |
| Callisto | 154 | 2409.3 | 106,368 | Saga 326 / 325.90: −0.10°, 4.2 km |
| Io | 261 | 1821.46 | 189,834 | none (sub-Jovian meridian) |
| Titan | 304 | 2575 | 221,602 | none found |
| Enceladus | 87 | 252.1 | 65,175 | Salih 5 / 4.398: −0.60°, 2.6 km |
| Rhea | 144 | 764.3 | 104,566 | Tore 340 / 340.00: 0 |
| Dione | 93 | 561.7 | 66,899 | Palinurus 63 / 63.00: 0 |
| Iapetus | 70 | 735.6 | 50,622 | Almeric 276 / 276.00: 0 |
| Tethys | 53 | 533 | 37,081 | Arete 299 / 299.00: 0 |
| Mimas | 42 | 198.2 | 30,438 | Palomides 162 / 162.00: 0 |

The IAU column compares the crater that defines the longitude system (Archinal et al. 2011, Table 2 notes) with the Gazetteer point; the km are along the parallel. Points are not moved to the definitions.

- **Scenes.** `europa-clipper.json` requires Europa, Ganymede, Callisto and Io (534 KB with the catalogs) and shows Europa's labels. `cassini-mission.json` and `cassini-soi.json` require the seven Saturn moons (about 580 KB) and show Titan's and Enceladus's.
- **Not added.** `solar-system.json` has none of these moons. The shared base moon catalogs do not list the names either, so a mission scene built on them downloads none it did not ask for. `io-volcanos.json` already draws Loki, Pele, Prometheus and Tvashtar as its own bodies.
- **Titan archive.** It contains two `.prj` members with the same name, one for Titan (2575 km) and one for **Titania** (788.9 km). The one whose datum names Titan is used; none of the 304 points is a Titania name.
- **Feature pages.** All 30 acceptance points of the bodies other than Dione (three per body: the defining crater or a major feature, the name nearest 180°, and the name nearest a pole) match their Gazetteer pages within the pages' 0.01° rounding, with east = −west. The pages show west longitudes, 0–360, and call the latitude planetographic; [USGS states](https://planetarynames.wr.usgs.gov/GIS_Downloads) that these bodies are treated as spheres, so it equals planetocentric.
- **Control network, as USGS states it.** Io: Voyager/Galileo SSI. Every other body here: Unknown. Dione's was read on the two disputed pages only. So USGS does not say which longitude solution the Enceladus or Rhea points follow. Loki Patera's page also lists an older record (308.80° W, 12.97° N); the archive carries the newer one.

### Dione: 93 of 95 features

The archive has 98 placemarks for 95 features. Haemon (14805) appears twice, identically, and is kept once. Two features have two different records each:

| Left out | One record | The other |
|---|---|---|
| [Arpi Fossae](https://planetarynames.wr.usgs.gov/Feature/14380) (14380) | 47.47° N, 130.8° W | 52° N, 119° W |
| [Eurotas Chasmata](https://planetarynames.wr.usgs.gov/Feature/14378) (14378) | 4.94° N, 58.65° E | 18° N, 90° E |

Their feature pages list both positions, both with control network Unknown, and do not say which is current. Neither ships; the other 93 do. The choice is recorded in [`nomenclature-decisions/dione.json`](../scripts/nomenclature-decisions/dione.json). Dione's three acceptance points were compared with their pages by the reviewer of #498 on 2026-12-28, and the shipped points equal those values to 0.01°: Palinurus 3.30° S, 63.00° W; Salius 65.09° N, 178.27° E; Haemon 84.33° N, 83.69° E. They were not opened again from the build machine, where the site's expired certificate (2026-12-24) blocks them. They match the archive's own center fields, and Palinurus is at its defining longitude.

### Enceladus: Gazetteer points on the drawn map

The scene orients Enceladus with `enceladus_ssd_250728_v2.tpc` under the unchanged name `IAU_ENCELADUS`, so the frame-name check cannot see a different longitude system. The base map is the Schenk mosaic tied to that frame (Schenk longitude = SSD longitude + 0.72°).

Twenty craters were located on the drawn map: the center of radial symmetry in the Schenk DEM under the same tie, then the local DEM-to-image shift, each accepted by eye against the drawn rim. Drawn minus Gazetteer:

| Set | Craters | East longitude | East, km | North, km |
|---|---:|---:|---:|---:|
| All | 20 | −0.23° ± 0.31° | −0.9 ± 1.1 | +1.2 ± 1.0 |
| Within 90° of 0° E | 5 | −0.49° ± 0.29° | −1.8 ± 1.0 | +0.8 ± 1.9 |
| Beyond 90° | 15 | −0.14° ± 0.28° | −0.6 ± 1.0 | +1.3 ± 0.6 |

(± is one standard deviation between craters.) The points are off by 2.1 km rms, 3.4 km at most, in directions that vary by region. They match neither the SSD frame nor the Schenk grid, which would need −0.72° everywhere. A constant longitude shift of −0.27° would only reduce the total to 1.9 km rms, and −0.72° would increase it to 2.5 km. **The source points ship unchanged.** The offset is under a tenth of a large crater but more than half of Salih's 4.4 km. Jansha is an outlier, about 6.5 km from the nearest matching crater, and is not in the table. With it, the 21 craters are off by 2.5 km rms, 6.5 km at most, and those are the figures the viewer shows.

### Rhea

A lighter check found twelve rims on the drawn SPC albedo map (Weirich 2025, `IAU_RHEA`, 2.3 km per texel). Drawn minus Gazetteer is −0.64° ± 0.32° in longitude (−8 ± 4 km) and +0.86° ± 0.66° in latitude (+12 ± 9 km), 17 km rms, 31 km at Nishanu. Most points are given to 0.1°. The points ship unchanged.

### How uncertainty is shown

A layer can declare how well its points match the drawn map in `provenance.registration` (control network, what it was compared with, samples, rms and largest offset). Enceladus and Rhea do. Places then shows, for every name on that body, a line such as "Position uncertain: names on Rhea sit about 17 km from their features on the drawn map, up to 31 km", and gives the control network and the comparison under Place details. It never moves a point: Fly and Jump reach the source coordinates, not necessarily the feature.

### Where labels sit

A name without a source height is seated on the triangles the viewer draws: the shape model on Enceladus and Rhea or its detail tiles once they replace it, the globe elsewhere, terrain where it is loaded. Selection, picking and the check for hidden names use that same position. Enceladus and Rhea names used to be drawn far from their features, and names on Callisto, Io, Charon and parts of Mimas and Ceres were hidden inside the globe ([#500](https://github.com/AaronPlave/cosmolabe/issues/500)).

If no drawn surface is found under a name, it stays on the source's reference shape and is marked with "≈" in the scene and "Approximate" in Place details. On Enceladus and Rhea this happens until the shape model has loaded. If a surface found earlier is no longer drawn, the name holds its position and gets the same mark.

A selected name takes precedence over body labels: an ordinary one gives way, and the tracked body's moves beside it.

## Planets, dwarf planets, and the moons of Uranus and Neptune (#290)

Same source, date, converter and options as above.

| Body | Names | `.prj` sphere, km | GeoJSON bytes | Defining crater: IAU 2009 / Gazetteer | Control network (USGS) |
|---|---:|---:|---:|---|---|
| Mercury | 615 | 2439.7 | 482,836 | Hun Kal 20° W / 20.009° W: 0.009°, 0.4 km | MESSENGER Team |
| Venus | 1,985 | 6051.8 | 1,465,405 | Ariadne 0 / 0 | Unknown |
| Ceres | 149 | 470 | 111,354 | Kait 0 / 0 | Unknown |
| Pluto | 73 | 1195 | 59,685 | none | Unknown |
| Charon | 15 | 605 | 13,102 | none | Unknown |
| Triton | 63 | 1352.6 | 43,443 | none | Unknown |
| Miranda | 18 | 235.8 | 12,735 | none | Unknown |
| Ariel | 26 | 578.9 | 18,211 | none | Unknown |
| Umbriel | 13 | 584.7 | 8,959 | none | Unknown |
| Titania | 18 | 788.9 | 12,637 | none | Unknown |
| Oberon | 10 | 761.4 | 6,921 | none | Unknown |

- **Feature pages.** All 33 acceptance points match their pages within 0.01°. Mercury's pages show west longitudes, like the Jupiter and Saturn moons; all the others show **east**.
- **Drawn maps.** One to five named features per body, 47 in all, were overlaid on the base map the viewer uses, with circles of the listed diameter where there is one. All are on the right hemisphere and on their feature where the map shows it. Parts of the Uranian maps are blank, because Voyager 2 did not see them.
- **Mercury's eight double records.** The archive holds two records each for Kunisada, Lange, Matabei, Matisse, Michelangelo, Milton, Mirni Rupes and Discovery Rupes. Their pages label one "MESSENGER Team", the network [USGS names as current](https://planetarynames.wr.usgs.gov/News?page=52) for Mercury, and the other "Preliminary MESSENGER". The MESSENGER Team record is pinned for each in [`nomenclature-decisions/mercury.json`](../scripts/nomenclature-decisions/mercury.json), whatever the file order. Matching the pages picks one record for seven of them. Discovery Rupes' two centers round to the same page values, so its southern limit decides (58.10° S against 58.04° S).
- **Archive doubles are not the older published positions.** The two records in the archive are at most 0.17° (7 km) apart. The pages also list a third, older position with network UNKNOWN, which the archive does not hold and which can be much farther off: about 32 km for Kunisada and 20 km for Lange.
- **Rotation.** Triton, Charon, Ceres and the five Uranian moons had no rotation in the shared catalogs, and Fly and Jump refuse a body without one. They now use the standard IAU rotation (`"type": "Builtin"`). This also turns their maps to the correct orientation in the ordinary Solar System and Voyager scenes. That rotation comes from the SPICE orientation kernel. Without one, these eight bodies get none: they are drawn unrotated, the console says so, and Places explains why Fly and Jump are unavailable. No pole formula is invented for them.
- **Scenes.** `voyagers.json` requires Triton and the five Uranian moons (103 KB of GeoJSON), labels off. The Solar System demo (`base/solarsys.json`) shows the names of all 23 official bodies outside the Moon by default: 6,569 names, 4.9 MB of files, 0.66 MB sent with gzip. They load with the scene, so search finds them as soon as it opens; that made startup about 4 s longer in a software-rendered test ([measurements](validation/issue-290-moon-places/README.md#solar-system-demo-2026-12-27)). As in every scene, names not read within 15 seconds are reported as failed. The Moon is left out: its official names use the `MOON_ME_DE421` frame, while this scene turns the Moon with the IAU rotation, so adding the file alone would not put them in the right place. They stay with the lunar scenes.
- **Unknown sizes.** Some features, including 59 of Triton's 63, have a listed diameter of 0, meaning unknown. Fly and Jump then stop about 1 km above the surface; choose a Custom range for a wider view.

### Earth

The Gazetteer does not cover Earth. `iss.json` instead requires 243 cities from [Natural Earth](https://www.naturalearthdata.com/) 1:110m populated places 5.1.1 (public domain, 97 KB), converted by `scripts/prepare-natural-earth-places.py` from a pinned file. Coordinates are WGS84 geodetic, not planetocentric. Labels are off by default. Cities have their own origin, `geography`, shown as "Capital city" or "City" and filtered as "Cities and geography": they are neither official nomenclature nor mission sites. They have no diameter, so Fly and Jump stop 3–6 km up.

### Deferred bodies

| Body | Reason |
|---|---|
| Dione: Arpi Fossae, Eurotas Chasmata | Two unreconciled positions each, above |
| 67P | USGS publishes no 67P archive, and ESA's region names are areas on an irregular shape, not points with stated coordinates. Needs an authoritative point list in the shape model's frame |
| Steins, Lutetia (Rosetta) | Irregular DSK shapes. Steins has no `.prj`; Lutetia's `.prj` says 52.5 km and its metadata 49 km. Nothing ties USGS longitudes to the scene's `STEINS_FIXED` and `ROS_LUTETIA` frames |
| Bennu, Ryugu | Their archives have no `.prj`, so no reference radius |
| Hyperion | Chaotic rotation; the catalogs have no rotation model for it |
| Phoebe, Vesta, Eros, Itokawa, Phobos, Deimos | Drawn as meshes, which have no coordinate reference |
| Other small moons and asteroids | No scene draws them as a named, mapped body |

Archive SHA-256:

```text
Europa    7c553f4d8648b0731b63ed2b93a80228f5054b8e9313d18936ae2601da29b6a8
Ganymede  9a75225e8f7b0248c661ce5c9789163edfd45bd6236e9b25d4323fe726203c89
Callisto  31e9002911d0c5345580c05ad44d7ec85e4c252ff809cd9c340a224df7c486aa
Io        f5b8a978224c1119404549b36857b8a365748a6fbc43af7fb4c2462d163ff332
Titan     ee78d3464f994c58542e53bf1b2eb3e0b731c2e19a44e78f15f603b505eba3d8
Enceladus ab5edbbd7d898bc5960378df6b811f2ab164a953a734716d7cfa13d79fa9a2f9
Rhea      0279f716da6d9fab3c62c197db022894829ae55fe75fb2b74cc45d9b2c5c9b0d
Dione     cb82869ba58764f47726ba09cb7bdf52013b629a174f26b08dce33386bf129b8
Iapetus   1e45661b178414204d8973d9788160d47db786d8854b7bc8746ac06ded5bb645
Tethys    a9daade951e0d7ce3bce01318b72030d8161cc3d1a5bf2ee06a4c69d7f890a6d
Mimas     ac2e37d6717e9f6a1c0a0cbfa02b5e9c1d51555a183f858d27469978ee4c3d11
Mercury   86976e9975e3d098280fa579653d33dd7b1de155006613aed42dfb8f3f8a4b58
Venus     d9335ee0c21abd6f98a7d1b3de3ecfa9972fb6201f6a627010d19860513dd463
Ceres     e90f5207c3d8a9a42845ea8531d1a0e48085c846fb31cd2f145333b5922975c6
Pluto     5bee8ccd743e4c558647796c401f156cd88e614331bbae928f676d0ce546cce5
Charon    2661d274cae8e820c2b7f70a0f63cab4d1d79ecf60041099969c91da41a3cea5
Triton    f942c52bb4f567f03251ca169c7b8d574abd5d50e9fb9eb88cfff8f1554d17e0
Miranda   5c0bd40c5902ac54985fa08db7bc731456e878b3e9be24a73d10a3c327ea03f1
Ariel     e072d72ed184e20432ac5ec25bf8c32461d8bd951840fd042ac157c5257b4646
Umbriel   407435da6b320843e30a0a882bbd68f5728df98f721694ba140b4c7365cc29a1
Titania   4f60eb1f43bc8d8b95a1de5942edc9d9d30532cd168bec5c939992a3abb3e43d
Oberon    152f81644b7e9f59dca10561db4ee69227f4e561b6a2bf3af2a052a3a7557c4c
```

## Optional offline converter

Authors refreshing static data can download the exact per-body **center point** archive and run the standard-library converter. Direct runtime KMZ ingestion is deliberately omitted: static GeoJSON reuses existing load guards/workers and avoids shipping another archive/XML parser in the viewer. Broader interchange belongs to #201.

```bash
python3 scripts/convert-planetary-nomenclature.py \
  /path/to/MARS_nomenclature_center_pts.kmz \
  --output-catalog /path/to/places/mars.json \
  --body Mars --latitude planetocentric --longitude-direction east \
  --longitude-domain=-180..180 \
  --ellipsoid-radii-km 3396.19 3396.19 3376.2 \
  --layer-id mars:usgs:places \
  --attribution 'USGS/IAU Gazetteer of Planetary Nomenclature' \
  --source-url 'https://asc-planetarynames-data.s3.us-west-2.amazonaws.com/MARS_nomenclature_center_pts.kmz'
```

For Moon, use its actual archive URL, `--body Moon --sphere-radius-km 1737.4 --frame MOON_ME_DE421 --layer-id moon:usgs:places` with the same latitude/longitude options. Other sources require independently verified conventions. `--longitude-domain=-180..180` needs the equals sign because its value begins with a minus sign.

Conversion fails conspicuously if valid points fall into the other longitude domain. Review every skip count. Z is omitted because arbitrary KML altitude lacks a planetary vertical datum. Unsupported/malformed/non-point placemarks are counted, not reduced to invented centroids. DTD/entity declarations are rejected at the decoded XML parser boundary, including UTF-16; archive traversal, symlinks, excessive size/ratio/entries, XML depth/elements, field lengths and record counts are bounded. Input/output path collisions are rejected before writing.

`properties.placeRef` combines dataset identity (`--layer-id`) and durable feature identity, independent of numbered transport chunks. Source reordering or insertion can change a feature's chunk without changing its logical place reference. Generic source IDs are retained when supplied; otherwise the deterministic name/type/coordinate hash changes if the record is renamed or moved. Exact duplicates are skipped and counted. Different records under one ID stop the conversion until a reviewed `--decisions` file says which to `keep` or `omit`; the same file can carry the layer's `registration`. The files used are in `scripts/nomenclature-decisions/`, each tied to one archive by its SHA-256. Keep `--layer-id` stable when refreshing the same dataset.

## Validation

```bash
python3 -m unittest discover -s scripts/__tests__ -p test_convert_planetary_nomenclature.py -v
npx vitest run packages/core/src/__tests__/places.test.ts \
  packages/three/src/controls/__tests__/camera-navigation.test.ts \
  packages/three/src/__tests__/geographic-interaction.test.ts
CL_VIEWER_URL=http://127.0.0.1:5189/ node scripts/test-planetary-places.mjs
```

Python, TypeScript regressions and the normal-viewer browser smoke run in CI. The browser test loads the actual full snapshots through workers; tests search/selection, Fly/Jump equivalence, clipboard, body/type filtering, geographic label picking and compact presentation; then exercises a real temporary cross-origin HTTPS server with CORS, flat-file/directory opening, and isolated optional-source failures. It writes screenshots and `metrics.json` with source counts/skips, import/worker round trips, index construction time, heap usage, main-thread long tasks, label candidates/CPU, renderer CPU and frame intervals. `CL_GPU=hardware` uses Chrome/Metal at a 3840×2160 drawing buffer for physical-GPU evidence; SwiftShader smoke timings are not hardware performance claims.


Navigate starts at half the desktop viewport height; resizing a floating panel retains the chosen size. Body stays beside search. **Filters and sort** groups Type, Origin and Sort in a disclosure that remains available while inspecting a place; its closed summary includes active filters and nondefault ordering. Relevance first favors the tracked body, then an exact normalized name, then the viewer's cartographic importance, descending indicative diameter and stable reference. Matching uses accent-folded word prefixes across names and aliases, not fuzzy similarity. Explicit ordering applies to every matching indexed place. The result total is visible; rows are initially rendered in batches of 100 and scrolling appends more, with a keyboard-accessible Show more button. There is no 100-result browsing cap. The index's documented 20,000-place ingestion bound and overflow diagnostic still apply.


A geographic label double-click uses **Overhead with automatic body-scale range**, independently of retained Navigate form choices, including invalid range text. It leaves those choices intact; explicit panel Fly/Jump continues to use the shared Places/Coordinates settings and validation. Both paths use the same resolver, terrain refinement and camera controller. Geographic names reports **No name sources included** only when all sources are excluded from search/navigation. If sources remain included but their label layers or bodies are hidden, it reports **Geographic labels hidden; names remain searchable**. Body visibility and data-source enablement remain separate: the master body toggle never silently enables hidden sources.


Selecting a viewport name, Cmd-K result or Places row opens a focused inspector within Navigate. **Back to places** (or clearing informational selection) restores the retained browse query, filters, ordering and results scroll without cancelling the active camera target. Browse owns one results scroller; filters use a compact popover. The inspector owns one independent content scroller and a fixed Fly/Jump footer, so expanded provenance cannot push actions off the panel. **Auto**, **Fit feature** and **Custom** are explicit framing choices beside the shared view controls. Fit feature chooses overhead framing and recomputes an altitude of 1.5 times the currently inspected indicative diameter (minimum 5 km). Missing/invalid diameter clearly falls back to Auto while retaining Fit intent for the next selection. Coordinates treats retained Fit intent as Auto; typing a range selects Custom, which is shared by both workflows. Selecting another view preset resets framing to Auto. This is approximate framing, not a boundary fit.

**Name sources → Include source** controls source eligibility in both Cmd-K and Places, navigation, name labels and associated geographic drawing/picking. **Show labels** controls only name drawing for an included source. Disabling inclusion clears an affected informational selection and releases an affected active target without moving the camera. Re-enabling preserves the separate label-visibility choice. Actual catalog unlink/relink rebuilds the index and reconciles missing references. Scene replacement resets source choices.

The existing MoonFall, LRO, Apollo 15 imagery, MSL/Dingo Gap, Ingenuity and Jezero imagery catalogs require only the appropriate shared Mars or Moon Gazetteer and enable that body's names by default. Small separate mission-site catalogs provide explicitly synthetic MoonFall waypoints, the [NASA NSSDCA Apollo 15 landing point](https://nssdc.gsfc.nasa.gov/planetary/lunar/lunar_sites.html), the existing Dingo Gap scene-overlay anchor, and vendored NASA/JPL MMGIS Ingenuity airfield anchors. These are mission/user context, separate from official nomenclature. No mission trajectories, SPICE dependencies or body geometry were duplicated. Source areoid elevations are retained as context rather than treated as ellipsoid heights. Place navigation converts each imported datum to planetocentric coordinates before the shared scene resolver, matching the displayed/copied coordinates even when the scene uses a different reference shape.
