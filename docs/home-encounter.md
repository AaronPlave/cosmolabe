# Homepage backdrop · Europa Clipper at Europa

The hero follows Europa Clipper's **predicted** trajectory on 5 December 2031.
Europa's textured limb fills the right side of the opening. Jupiter is
partly hidden at first and clears the limb as the spacecraft moves.
The shot covers 13:04:01–13:06:41 UTC and plays in eight seconds at 20×.
The same view, with a wider off-axis crop, keeps both bodies above the home
actions on a phone. The homepage has a single pause button and no caption.

## Candidate renders

![Desktop and phone homepage renders of the reviewed Dione scene, a Cassini oblique pass, the original Clipper framing and the selected Clipper reveal](images/issue-421/home-candidates.jpg)

| Candidate | What the homepage renders showed |
| --- | --- |
| Cassini Dione D-5, 17 August 2015 | The reviewed cut uses 54 minutes, from 62 to 8 minutes before closest approach, with 18° of roll. Tighter cuts starting 12–19 minutes before approach put a much larger Dione in the opening and preserve black space around the copy. The rings still appear nearly edge-on and the moon moves away from Saturn throughout the tighter cuts. |
| Cassini Grand Finale, 2, 9 and 22 May 2017 | Ring-plane elevations of about 40–55° from Cassini produce a distinct, broad ring arc. At the most promising sunlit viewpoints, the foreground was Saturn itself and nearby moons were small. The rings and globe competed with the home actions on the phone crop. |
| Europa Clipper, original README flyby | The homepage reproduced the 240 s predicted sequence using the camera in [the recording recipe](readme-video.json) before its authored overview pullback. Europa initially fills the view and Jupiter appears near the edge late in the shot. |
| **Europa Clipper, selected cut** | Starting 180 simulated seconds into the README window gives an opening with both the textured limb and part of Jupiter. Shifting the limb right keeps the copy clear. Jupiter emerges near the start on desktop and phone, and Europa's motion is clear against the much steadier planet and starfield. |

The Dione comparison used NAIF reconstructed SPK
`151102R_SCPSE_15222_15261.bsp` (MD5 `e5693a5bd3a562c4e54ff3ad5b0728c6`).
The oblique windows came from `180628RU_SCPSE_17117_17146.bsp` (MD5
`ef9eeba15ada67eef7bfc8e3d3ab152d`). The comparison in the sheet starts
on 9 May at 05:28 UTC and advances nine minutes, with fixed inertial
pointing 26° left and 7° below Saturn's initial direction and a 53°
vertical field of view. The original Clipper comparison keeps the README's
60° field and its 21 m observer offset. The selected version places the
camera at the predicted spacecraft position.

## Geometry and assets

- The [NAIF Clipper reference SPK](https://naif.jpl.nasa.gov/pub/naif/EUROPACLIPPER/kernels/spk/ref_trj_241014_340903_21F31_MEGA_L241014_A300411_LP05_V7_scpse.bsp)
  supplies the predicted spacecraft states, Jupiter's heliocentric states,
  and the four Galilean moons relative to Jupiter. The asset pins its MD5 and
  the leap-seconds kernel. States are geometric ECLIPJ2000 positions in km and
  velocities in km/s, sampled in TDB seconds past J2000. The Sun is the
  heliocentric origin.
- The standard renderer draws true-size bodies with the catalog's IAU rotation
  models and ordinary solar lighting. Jupiter's equatorial radius is 71,492 km
  and Europa's mean radius is 1,560.8 km. The camera has a fixed 55° vertical
  field and the README's inertial look direction with a rotated up vector.
  The pointing is authored independently of spacecraft attitude.
- Europa's apparent radius decreases from 41.64° to 32.34° as the range grows
  from 2,349 to 2,918 km. Its direction separates from Jupiter by 43.40° to
  53.52°. A direct geometric SPICE ellipsoid occultation check found Jupiter
  partly covered at opening and clear by +30 simulated seconds (+1.5 s in
  playback). The reveal comes from observer translation.
- The builder checks the rounded cubic Hermite inputs at every quarter,
  midpoint and three-quarter interval against direct SPICE states. The largest
  measured position error across the sampled bodies is 7.7 mm. The viewer tests
  check the same asset through its ordinary `InterpolatedStatesTrajectory`,
  including endpoint ranges and camera placement.
- The compact maps are resized from the catalog's Cosmographia moon maps and
  its Cassini PIA07782 Jupiter map. No runtime SPICE binary or kernels are
  required. See [texture provenance](../apps/viewer/test-catalogs/textures/README.md).

## Rebuild

```sh
bash scripts/fetch-europa-clipper-kernels.sh
python3 -m venv .venv
.venv/bin/pip install spiceypy numpy pillow
git lfs pull --include="apps/viewer/test-catalogs/textures/*.dds,apps/viewer/test-catalogs/textures/jupiter.jpg"
.venv/bin/python scripts/build-home-encounter.py --textures
```

The final option also resizes the maps. Omit it to rebuild only
`apps/viewer/public/hero/encounter.json`.

## Playback and verification

The page draws the opening still for reduced motion. A visible 44 px pause
button supports touch, pointer and keyboard input. A hidden tab stops rendering
and any pending restart is cancelled. The clock clamps to the sampled interval
before drawing, even after a long platform stall. Resuming after the end
restarts the clock explicitly because it may have paused at the bound.
Loading a catalog releases the shared canvas and clears the backdrop's
listeners, transition and resources. A failed asset leaves the plain homepage.

The matched cold-load comparison used two production builds served over
loopback in Chrome with ANGLE Metal on an Apple M4 Max. Each cell summarizes
three page loads with the browser cache disabled. Ready is measured from
navigation to the homepage revealing the backdrop.

| Measurement | Reviewed Cassini | Selected Clipper |
| --- | ---: | ---: |
| Backdrop response bodies, including the shared stars | 781,104 B | 498,297 B |
| Desktop ready, median (1440 × 900) | 256 ms | 190 ms |
| Phone-viewport ready, median (390 × 844) | 237 ms | 185 ms |
| Median / p90 frame interval in this headless run, both viewports | 33.3 / 33.4 ms | 33.3 / 33.4 ms |

The frame interval measures browser pacing, rather than GPU execution
time. No SPICE kernel or WASM binary transferred on either cold homepage.
The phone checks used touch and viewport emulation on the same Mac.
They verified layout, pause and resize. Battery and on-device frame pacing
remain unmeasured.

The browser checks also covered pointer pause and resume, reduced motion,
browse and back, blocked texture and ephemeris requests, and loading a local
catalog into the shared canvas before returning home. The full test suite
passed 4,408 tests with 7 skipped.
