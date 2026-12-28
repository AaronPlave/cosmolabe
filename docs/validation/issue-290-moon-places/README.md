# Moon place names: browser pass and crater measurements (#290)

Chromium with software WebGL, 2026-12-24, labels and added bodies again on 2026-12-26, dev server with hosted kernels. Frame rates here say nothing about real hardware. Results and limits are explained in [planetary-nomenclature.md](../../planetary-nomenclature.md#moons-of-jupiter-and-saturn-290).

| Check | Europa (Clipper) | Titan (Cassini full mission) | Enceladus (Cassini full mission) |
|---|---|---|---|
| Cmd-K finds and selects | Pwyll | Kraken Mare | Dunyazad |
| Copied coordinates | 25.2° S, 88.6° E | 68° N, 50° E | 41.5132° N, 157.9627° E |
| Fly and Jump land on the source point | yes | yes | yes (within 3 m) |
| Feature there on the base map | yes, ray center | yes, dark sea | yes, crater |
| Labels global to close | drawn | drawn | drawn |
| Label anchor | drawn surface | drawn surface | drawn surface |
| Hidden behind the limb | yes | yes | yes |
| Hidden source searchable; excluded source not | yes; yes | yes; yes | yes; yes |

- **Load.** From navigation to a searchable index: 4.5 s for Clipper and 6.4–6.6 s for Cassini. The names' share, first request to last response, was 0.7 s and 1.0 s on a local server.
- **Errors.** No page or console errors. With `europa-001.geojson` returning 404, the scene loads, the other three moons stay searchable and Places reports the failed file.
- **Fly and Jump also reach** Rhea (Obatala), Ganymede, Callisto, Io, Iapetus, Tethys and Mimas.
- **Places panel search** finds and selects Pwyll, Xanadu and Salih on their own bodies.
- **Label stability.** Sweeping the view 10° at 3,000 km, no name on Europa or Titan disappeared and came back.
- **Coordinates.** All 30 acceptance points match their USGS feature pages within 0.01°.
- **Not covered:** hardware rendering.

## Other planets and moons

Fly and Jump landed on the source point for every body tried:

| Scene | Places |
|---|---|
| Solar System (`base/solarsys`; until 2026-12-27 a separate scene) | Debussy (Mercury), Cleopatra (Venus), Gale (Mars), Elliot (Pluto), Dorothy (Charon), Ruach Planitia (Triton), Occator (Ceres), Pwyll, Tros, Kraken Mare, Dunyazad, Obatala, Almeric |
| `voyagers` | Leviathan Patera (Triton), Arden Corona (Miranda), Yangoor (Ariel), Wunda (Umbriel), Ursula (Titania), Hamlet (Oberon) |
| `iss` | Sydney, Cairo (labels on the drawn surface) |

No page errors. Many views were on the night side, so the feature itself was seen in the browser only on Mercury, Pluto, Charon and Ceres; the rest were compared with the map files.

## Labels, 2026-12-26

Each label's drawn position was rebuilt from the body's own rotation, separately from the label code, and compared with the source point and with the surface under the screen center.

- **Position.** 0 km from the source direction on every body tried: Mercury, Venus, Ceres, Pluto, Charon, Triton, Miranda, Umbriel, Titania, Oberon, Europa, Callisto, Io, Titan, Enceladus, Rhea, Dione and Mimas. Ariel's labels were right too.
- **Height.** Within 4 m of the drawn surface at global, regional and close range on Enceladus (Dunyazad, Hamah Sulci), Rhea, Dione, Mimas, Callisto, Io and Europa. Hamah Sulci had been 154 px off. On Enceladus and Rhea this compared with the native shape model, not the detail tiles drawn up close; see the next line.
- **Detail tiles, 2026-12-27.** With the real tiles streamed in, labels had been on the undrawn native shape: up to 91 m above the drawn surface on Enceladus (Dunyazad) and 290 m inside it on Rhea (Tirawa). They now follow the drawn tiles: 0 m for Dunyazad, Hamah Sulci, Tore and Tirawa at ranges of 0.1 to 0.5 radii, with 6 to 18 tiles drawn, picking right and none past the limb.
- **Selection and picking.** The selected name is the one picked at its drawn position on Enceladus, Rhea, Dione, Mimas, Europa, Io, Callisto, Charon and Ceres.
- **Limb and motion.** With the view turned 20°, 50°, 110° and 180° away, the selected name showed on the near side and never past the limb. Wunda (Umbriel) and Palinurus (Dione) were missing at 50° until selected names took precedence over the moon's own label (2026-12-27); both now show at 35°, 50° and 60° either way, and after search, Jump and Fly. A steady sweep brought no name back after it disappeared. Ariel's near-side check ran at 45° only.
- **Speed.** After a camera jump, sight lines used to be tested against the globe's old position, so some names passed unchecked. With that corrected, a name's first check uses a search tree: names appear within the smoke test's window with the CPU slowed 3×. Using the tree for later checks too gave 33 label handoffs in the zoom test, over its limit of 32, so those are still scanned (27 at most).
- **Fallback.** Rhea's names carry "≈" until its shape model has loaded, then sit on it.
- **Mission sites.** "MoonFall base (synthetic)" and "Wright Brothers Field" are found in Places as "Mission / user site" and Jump lands on them. Suva is listed as "Capital city".
- **Bad data.** A Rhea file that is not JSON is reported as failed; the scene and Titan's names still load. A Rhea file whose only point has longitude 999 loads no names and breaks nothing, but showed no failure in this run. Such files have since been made to report as failed; that is covered by unit tests and was not run again in a browser.
- **Not covered:** hardware rendering, label speed on a real GPU, and detail tiles closer than 0.1 radii. Dione's points were compared with the USGS pages by a reviewer on 2026-12-28, not in this run.

![Dunyazad, Tore, Palinurus, Loki Patera, Valhalla and Dorothy on the drawn surface](labels-on-surface.jpg)
![Uncertainty shown for an Enceladus name](enceladus-uncertainty.jpg)
![Occator, Ceres](ceres-occator.jpg)
![Elliot, Pluto](pluto-elliot.jpg)

## Solar System demo, 2026-12-27

Names of 23 bodies, on by default. Production build from a local gzip server, 50 Mbit/s and 40 ms latency, software WebGL. Four asteroid kernel files were missing from the test machine in every run.

The names load with the scene, through `require`. Loading them after the scene appears was built and measured too (`789076ac`), but not kept: the maintainer preferred names that are searchable as soon as the scene opens. The ready times in the first two columns come from one session, with two loads with names. The last column, and the size and memory without names, come from four loads in a later session, in which the scene without names took 33.0–33.4 s.

| | Without names | With the scene (shipped) | After the scene (not kept) |
|---|---:|---:|---:|
| Scene ready, s | 31.6–32.1 | 35.9, 36.7 | 32.1–32.9 |
| Names searchable, s after ready | – | 0 | 8.0–8.4 |
| Transfer, MB | 150.2 | 150.8 | 150.8 |
| JavaScript heap after garbage collection, MB | 19.2 | 31.2–31.5 | 30.8 |

The first list ran with the names loading after the scene; the second repeats the main checks on the shipped version.

- **Frame cost.** Every body with names on was scanned each frame, 14 ms in the whole-system view. A body too far away for any of its names is now skipped: 0.1 ms there, and 1–7 ms near a body. The names drawn are the same.
- **Views.** No names in the whole-system and inner-system views, 0–2 on a whole body and 0–5 in regional views, for 11 bodies.
- **Search, Jump, Fly** reach Debussy, Cleopatra, Gale, Pwyll, Tros, Kraken Mare, Dunyazad, Ruach Planitia, Elliot and Occator. Each name showed after both, and with the view turned 35°, 50° and 60° either way.
- **Switches.** Hiding Mars, or its source's labels, keeps Gale searchable; excluding the source does not.
- **Missing files.** A missing names file (`europa-001.geojson`) is reported and the other bodies' names load. A missing catalog in `require` (`mercury.json`) stops the scene from loading, as in every scene.

As shipped, 2026-12-28 (software WebGL):

- **Search at once.** All 6,569 names and 23 bodies are there when the scene is ready; the first search finds Occator.
- **Far to near.** Mars, Europa, Titan, Enceladus, Ceres, Pluto and Titania show no names from 60 and 8 radii, 0–2 from 3 radii and 0–4 from 0.5. From 0.2, 0.1 and 0.05 radii above eight features, the feature's own name or its neighbors show, one to three at a time. Every name is on the drawn surface and none overlaps another.
- **Search, Jump, Fly and turned views** pass again for the ten places above. No errors.
- **Captures.** Pictures of a turning body with names, taken one after another from one loaded scene, equal those made alone, pixel for pixel. Names behind the body are not drawn.

Enceladus craters, drawn map minus Gazetteer point:

| Crater | Diameter, km | Gazetteer E, N | Drawn E, N | Δ lon, ° | Δ lat, ° | East, km | North, km |
|---|---:|---|---|---:|---:|---:|---:|
| Rayya | 9.5 | -178.88, -32.41 | -178.79, -32.15 | +0.09 | +0.26 | +0.3 | +1.2 |
| Al-Kuz | 10.2 | -178.66, -18.88 | -178.59, -18.70 | +0.07 | +0.18 | +0.3 | +0.8 |
| Otbah | 10.0 | -159.80, -40.03 | -160.02, -39.78 | -0.22 | +0.25 | -0.7 | +1.1 |
| Bahman | 10.6 | -61.37, 14.70 | -61.85, 14.56 | -0.48 | -0.14 | -2.1 | -0.6 |
| Parwez | 13.5 | -25.56, 22.95 | -26.10, 23.44 | -0.54 | +0.49 | -2.2 | +2.2 |
| Salih | 4.4 | -4.40, -5.99 | -4.98, -5.67 | -0.59 | +0.33 | -2.6 | +1.4 |
| Julnar | 17.3 | 12.91, 53.76 | 12.11, 54.38 | -0.80 | +0.62 | -2.1 | +2.7 |
| Duban | 18.7 | 78.74, 58.07 | 78.72, 57.68 | -0.02 | -0.39 | -0.0 | -1.7 |
| Ajib | 15.7 | 120.61, 61.68 | 121.03, 61.95 | +0.42 | +0.27 | +0.9 | +1.2 |
| Harun | 14.6 | 134.26, 36.47 | 133.96, 36.83 | -0.30 | +0.36 | -1.1 | +1.6 |
| Ishak | 13.8 | 134.98, 47.60 | 135.14, 48.01 | +0.16 | +0.41 | +0.5 | +1.8 |
| Dunyazad | 30.8 | 157.96, 41.51 | 157.69, 41.62 | -0.28 | +0.11 | -0.9 | +0.5 |
| Al-Mustazi | 10.0 | 158.25, -21.09 | 157.68, -20.79 | -0.57 | +0.30 | -2.3 | +1.3 |
| Morgiana | 15.4 | 163.83, 31.75 | 163.60, 31.96 | -0.23 | +0.22 | -0.8 | +1.0 |
| Al-Bakbuk | 9.2 | 168.38, 5.26 | 167.81, 5.71 | -0.57 | +0.45 | -2.5 | +2.0 |
| Hassan | 15.3 | 171.09, -31.57 | 171.04, -31.15 | -0.05 | +0.43 | -0.2 | +1.9 |
| Khusrau | 12.4 | 174.14, -4.10 | 173.67, -3.55 | -0.48 | +0.55 | -2.1 | +2.4 |
| Mustafa | 15.5 | 175.05, -30.76 | 175.04, -30.45 | -0.01 | +0.31 | -0.1 | +1.4 |
| Zumurrud | 20.8 | 177.95, -22.23 | 177.78, -21.82 | -0.17 | +0.41 | -0.7 | +1.8 |
| Behram | 13.3 | 178.51, -15.43 | 178.46, -15.38 | -0.05 | +0.05 | -0.2 | +0.2 |

![Pwyll at the center of its rays](europa-pwyll-global.jpg)
![Kraken Mare](titan-kraken-mare.jpg)
![Jump to Dunyazad](enceladus-dunyazad-fly.jpg)
