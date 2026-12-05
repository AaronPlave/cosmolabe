# Home backdrop: Cassini's last close Dione flyby (#421)

The home screen's backdrop (`apps/viewer/src/lib/hero.ts`) is the view from
Cassini during the 57 minutes before its closest approach to Dione on
**17 August 2015** (flyby D-5, 478 km at 18:33:25 UTC, Cassini's last close
Dione pass). Dione starts at Saturn's limb, comes clear of the planet and
swells to nearly 20° across as Cassini closes in. The renderer draws it with
ordinary materials, at true sizes, in the real Sun direction. Saturn drifts
about 5° against the stars, Tethys and Enceladus sit still near the rings, and
the stars do not move. All of the motion is real translational parallax.
The shot follows #94's minimal home screen.

Its one line of caption, *Cassini · Dione flyby · 17 August 2015*, appears
bottom right on wide screens and is hidden on phones.

## What is real and what is authored

| | Source |
|---|---|
| Cassini, Saturn, Mimas, Enceladus, Tethys, Dione, Rhea positions | **Reconstructed** Cassini SPK `151102R_SCPSE_15222_15261.bsp` (NAIF, MD5 `e5693a5bd3a562c4e54ff3ad5b0728c6`), sampled into `apps/viewer/public/hero/encounter.json` |
| Time | TDB seconds past J2000. Leap seconds from `naif0012.tls`. The asset stores ET, so the page needs no time conversion |
| Frame | ECLIPJ2000 (the viewer's world frame). Saturn's states are heliocentric; everything else is Saturn-centred |
| Corrections | Geometric: no light time or aberration. Light time from Cassini to Saturn is about 1.3 s, so the shift is a few km (<0.001°). For Dione it is negligible |
| Orientation | Saturn: the canonical catalog's `EquatorJ2000` + built-in IAU model (shared with `base/saturn`). Moons: built-in IAU models (as in `base/saturn-major-moons`) |
| Sizes | The library's radii (Saturn 60268 × 54364 km, Dione 562 km …), `minBodyPixels: 0` |
| Lighting | The renderer's normal Sun light, ring shadows, Saturn atmosphere and bloom. Nothing is added for this scene |
| **Pointing (authored)** | One fixed inertial look direction for the whole pass: Cassini's line of sight to Saturn's centre at the window's start, pitched 10° down, with Saturn's north up and rolled 18°. Vertical field of view is 50°. This is **not** Cassini's measured attitude, and no CK is used. Each screen shape gets an off-axis crop of the same camera (`framing()` in `hero.ts`) |
| Clock | 80 simulated seconds per real second (about 41 s per pass). At the end it holds, fades the canvas over 1.2 s, and restarts. The clock only ever runs forward |

Moons left out (recorded in the asset's `omitted`):

- **Titan:** more than 95° from Saturn, so never in frame.
- **Iapetus:** under 0.011° radius (about 0.3 px).
- **Hyperion:** under 0.005° radius, with no globe shape.

Mimas (about 0.6 px) and Rhea are kept. No moon shadow falls on Saturn in this
window: the Sun–Dione line misses the planet. The shadow on the disc is the
rings' shadow. The Sun is 25° above the ring plane, so the shadow is a broad
band on the southern hemisphere.

## Accuracy

`scripts/build-home-encounter.py` checks the cubic Hermite interpolation that
`InterpolatedStates` uses. It compares against SPICE at the ¼, ½ and ¾ points
of every sample interval, then checks the rounded stored values again at every
midpoint:

| Body (step) | Max interpolation error |
|---|---|
| Cassini (30 s) | 0.3 mm |
| Moons (120 s) | < 4 mm |
| Saturn, heliocentric (600 s) | < 1 mm |
| Stored (rounded) values, all bodies | 6 m, which is < 0.4″ from Cassini |

The unit tests (`apps/viewer/src/lib/__tests__/hero.test.ts`) take the asset
through the viewer's own interpolator. They reproduce the SPICE ranges recorded
at the window's ends (Dione 24028.7 → 3260.0 km, Saturn 400630.5 → 379855.5 km)
to within 1 km, and Dione's apparent radius (1.34° → 9.92°) to within 0.05°.
They also check that the camera is at Cassini's position every frame and that
its look direction never changes.

## Choosing the encounter

The survey (`python3 scripts/build-home-encounter.py --survey`) covers 16
targeted icy-moon flybys from 2005 to 2015. Every close inner-moon flyby
happens in the ring plane (spacecraft ring-plane elevation |el| < 0.6°), so
the rings are always nearly edge-on. Composition and ring shadow therefore
decided it. Four candidates were rendered in the real viewer, all with the
same framing, before any tuning:

![Candidates, rows top to bottom: Dione 2015, Dione 2005, Dione 2011, Rhea 2005](images/issue-421/candidates.jpg)

| Candidate | What it shows | Verdict |
|---|---|---|
| **Dione D-5, 2015-08-17 (inbound)** | Dione comes clear of Saturn's limb and swells toward the empty lower right. The Sun is 25° above the rings, giving a broad ring shadow; phase is 26–34°. Tethys and Enceladus are in frame | **Chosen.** The motion runs away from the copy, the opening is a reveal, the approach arrives, and it was Cassini's last Dione flyby |
| Dione D-1, 2005-10-11 (inbound) | Dione crosses Saturn's face and then rises off the top edge | Strong, but it exits through the top of the frame. The ring shadow sits on the northern side (Sun −20°) |
| Dione D-3, 2011-12-12 (outbound) | A huge Dione over Saturn shrinks back onto the disc, a true transit | Dramatic opening, but the shot recedes. It reads as an ending and loops badly |
| Rhea R-1, 2005-11-26 (inbound) | Rhea swells to the left | Swings across the home copy. Saturn is small (6°) |

Enceladus is small (252 km), so it looks large only for a minute or two
around closest approach. In the surveyed Enceladus flybys (E-2, E-3, E-5,
E-7, E-19, E-21), Saturn at that moment is either more than 50° away or at
high phase (> 120°). The exception is E-7, where Saturn is close only on the
outbound leg, behind a small receding disc.

Europa Clipper (2031, predicted) and Juno were not rendered. The Cassini
candidates give real reconstructed geometry and a ring system, which the
issue prefers.

## Rebuilding

```sh
python3 -m venv .venv && .venv/bin/pip install spiceypy numpy pillow
git lfs pull --include="apps/viewer/test-catalogs/textures/*.dds"   # the moon maps
.venv/bin/python scripts/build-home-encounter.py --textures           # asset + maps
.venv/bin/python scripts/build-home-encounter.py --survey             # candidate table
```

Kernels download from NAIF into `kernels/home-encounter/`, which Git ignores,
and are checked against the pinned MD5s. The other candidates build with
`--encounter dione-2005|dione-2011|rhea-2005 --out <file>`. The shot
(pointing, field, rate and poster frame) lives with each encounter in the
script, so a rebuilt asset always carries the pointing it was framed for.

### Textures

All the maps are cut from the library's own Cosmographia maps
(`apps/viewer/test-catalogs/textures/*.dds`) in the library's orientation:

| File | Size | Bytes |
|---|---|---|
| `dione-2048.jpg` | 2048×1024 (q80) | 552 KB |
| `tethys-512.jpg` | 512×256 | 49 KB |
| `mimas-256.jpg` | 256×128 | 14 KB |
| `rhea-256.jpg` | 256×128 | 10 KB |
| `enceladus-256.jpg` | 256×128 | 8 KB |

Saturn and its rings reuse the existing `hero/saturn.jpg` and
`hero/saturn-rings.png`.

## Cost

Measured with cache disabled, 1440×900, three cold loads each, on the Vite dev
server in headless Chromium with SwiftShader (software GL). The frame times
are only good for comparing the two heroes; on a real GPU both are far
cheaper.

| | Previous hero (Dione transit, 2024) | This hero |
|---|---|---|
| Backdrop bytes (encoded) | 290 KB (stars 89, Dione 1k 165, Saturn 33, rings 3) | **784 KB** (stars 89, `encounter.json` 25, Dione 2k 552, Tethys 49, three small moons 32, Saturn 33, rings 3) |
| Incremental | — | **+494 KB** |
| Home actions visible | 5.2–5.3 s (warm runs) | 4.3–4.7 s |
| Backdrop ready (fade-in) | 6.7–6.8 s (warm runs) | 5.6–6.0 s |
| Median / p90 frame (SwiftShader) | 300 / 317–333 ms | 267 / 300–317 ms |

The timings are dominated by the dev server and software GL. They show no
startup regression, and the frame cost is no worse: one more textured moon,
and the scene's origin is Dione instead of Saturn.

The home actions do not wait on any of this. The asset is fetched only after the
home screen is up, and the screen stays usable and opaque until the backdrop
has drawn. If the ephemeris or any map or star file fails to load (or the
initial-asset deadline passes), the backdrop is released without being shown
and is not retried for the session; the plain home screen stays.

## Lifecycle

- **Hidden tab:** stops rendering.
- **Reduced motion** (`prefers-reduced-motion`): a single still poster frame
  (9 minutes before closest approach), and no render loop.
- **Pause:** a keyboard-reachable "Pause background motion" control, invisible
  until focused, stops the clock and the render loop.
- **Starting a real scene:** the loader and app stop and dispose the backdrop,
  its listeners, its fade timer and its canvas style before the scene takes
  the canvas.
