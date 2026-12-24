# Moon place names: browser pass and crater measurements (#290)

Chromium with software WebGL, 2026-12-24, dev server with hosted kernels. Frame rates here say nothing about real hardware. Results and limits are explained in [planetary-nomenclature.md](../../planetary-nomenclature.md#moons-of-jupiter-and-saturn-290).

| Check | Europa (Clipper) | Titan (Cassini full mission) | Enceladus (Cassini full mission) |
|---|---|---|---|
| Cmd-K finds and selects | Pwyll | Kraken Mare | Dunyazad |
| Copied coordinates | 25.2° S, 88.6° E | 68° N, 50° E | 41.5132° N, 157.9627° E |
| Fly and Jump land on the source point | yes | yes | yes (within 3 m) |
| Feature there on the base map | yes, ray center | yes, dark sea | yes, crater |
| Labels global to close | global and close drawn, none at 940 km | drawn | **misplaced** |
| Label anchor | reference shape | reference shape | reference shape |
| Hidden behind the limb | yes | yes | not meaningful |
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
| `solar-system-places` | Debussy (Mercury), Cleopatra (Venus), Gale (Mars), Elliot (Pluto), Dorothy (Charon), Ruach Planitia (Triton), Occator (Ceres), Pwyll, Tros, Kraken Mare, Dunyazad, Obatala, Almeric |
| `voyagers` | Leviathan Patera (Triton), Arden Corona (Miranda), Yangoor (Ariel), Wunda (Umbriel), Ursula (Titania), Hamlet (Oberon) |
| `iss` | Sydney, Cairo (labels on the drawn surface) |

No page errors. Labels for Dorothy and Occator were hidden inside the globe. Many views were on the night side, so the feature itself was seen in the browser only on Mercury, Pluto, Charon and Ceres; the rest were compared with the map files. Cmd-K, limb hiding and label motion were not repeated here.

![Occator, Ceres](ceres-occator.jpg)
![Elliot, Pluto](pluto-elliot.jpg)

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
![Hamah Sulci drawn in the wrong place](enceladus-misplaced-label.jpg)
