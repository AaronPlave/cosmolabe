# Real-scene set for the display path (#212)

The same few real scenes, shot at every stage of [#497](https://github.com/AaronPlave/cosmolabe/pull/497): `main` at the
merge base with its own exposure, beside the branch with its default. Normal catalogs and settings, with stars,
antialiasing and bloom on. The numeric tests decide what is correct. These pictures show what a person sees.

```sh
node scripts/capture-exposure-scenes.mjs gale http://127.0.0.1:5173 --wait 300 --out DIR
```

[`scene-set.yml`](../../../.github/workflows/scene-set.yml) shoots both builds and uploads the pictures, with a JSON of the
pose, time, field of view, exposure, terrain detail and what was still loading, as the artifacts `scene-set-*`. It runs when
the script, the workflow or this file changes. Add a line to the stage log to shoot a stage.

| Site | Catalog | Views |
| --- | --- | --- |
| `earth-ground` | `earth-gibs-daily`, with real relief and Sentinel-2 imagery added | 2 m above the flat ground east of Dante's View, Death Valley. Sun 45°, 14°, 3° and −3°, toward and away from it, also across and up at noon. Then 1, 12, 100 and 400 km above it |
| `gale`, `jezero` | As shipped | Sun 14°, 3° and −3°, toward and away. Noon toward the Sun |
| `titan-cassini` | `cassini-soi` | Standing, Sun 60°, 3° and −3°. 1500 km and 9000 km |
| `lro` | `lro-mission` | Main camera, LROC WAC and NAC, by day and at the terminator |
| `bennu-mission` | `osiris-rex` | Main camera, OCAMS PolyCam and MapCam |

**What this set does not have**

- No shipped catalog has Earth relief. `scripts/build-earth-ground.sh` builds one from Copernicus GLO-30 and one morning of
  Sentinel-2 pictures. It is a local product. The highest Sun that day is 45°, not overhead.
- Those Sentinel-2 pictures are stretched for display, so the ground is brighter than its reflectance, and at 10 m a pixel
  it is smooth from standing height.
- The terrain catalogs show LRO's Narrow Angle Camera far more closely than the Moon's imagery resolves, so its view is blurred.
- Everything here is drawn in software. It says nothing about a real GPU or a phone.

## Photographs to hold beside them

For looks only. None of them states a calibrated brightness, and their exposure is the photographer's.

| Scene | Photograph | Known conditions |
| --- | --- | --- |
| Gale, low Sun | [PIA19400](https://photojournal.jpl.nasa.gov/catalog/PIA19400), Curiosity Mastcam | Sol 956, 15 April 2015. Colour close to what eyes see, slightly less sensitive to blue. White balance not stated |
| Jezero, low Sun | [PIA24935](https://www.jpl.nasa.gov/images/pia24935-mastcam-zs-first-martian-sunset/), Perseverance Mastcam-Z | Sol 257, 9 November 2021. Low dust, so muted colour |
| Titan, standing | [PIA07232](https://science.nasa.gov/photojournal/first-color-view-of-titans-surface/), Huygens | 14 January 2005. Colour approximated from reflection spectra |
| Moon with a black sky | [Looking over the limb](https://www.lroc.asu.edu/images/895), LROC; [processing](https://svs.gsfc.nasa.gov/4408) | 12 October 2015, 134 km over Compton. NAC with WAC colour |
| Bennu | [Mosaic](https://science.nasa.gov/resource/bennu-mosaic), PolyCam | 2 December 2018, 24 km, phase angle 50°. Stretch not stated |
| Earth's limb | [ISS023-E-57948](https://science.nasa.gov/earth/earth-observatory/sunset-from-the-international-space-station-44267) and [ISS049-E-49442](https://www.nasa.gov/image-article/fiery-south-atlantic-sunset) | 25 May 2010, Nikon D3; and Nikon D4 at 240 mm. Exposure not stated |
| Death Valley | [USGS](https://www.usgs.gov/media/images/dantes-view), [NPS](https://www.nps.gov/places/dantes-view.htm) | Time and exposure not stated |

No Cassini photograph of Titan's limb with stated conditions has been found yet.

## Exposure in motion

`MOTION=1` pans, tilts, zooms and plays at normal speeds, 60 steps a second. Largest rate of the automatic exposure over Earth, Gale and Jezero, in stops a second:

| Sun | Pan to the horizon away from the Sun | Tilt to the zenith | Zoom in | Play 1× | Play 60× | Play 600× |
| --- | --- | --- | --- | --- | --- | --- |
| 45° to 85° | 0.1 | 0.7 | 0.1 | 0 | 0 | 0.02 |
| 14° | 0.6 | 1.7 | 0.5 | 0 | 0.01 | 2.2 |
| 3° | 0.8 | 3.4 | 0.6 | 0 | 0.1 | 2.8 |
| −3° | 0.8 | 5.4 | 1.3 | 0 | 0.3 | 2.8 |

The exposure turns around at most twice in one movement, except in one case: on Earth with the Sun at −3°, it changes
direction five times (swings above 0.1 stop, between 5.5 and 6.9) during a 3-second tilt to the zenith. That can show as
pumping; its cause has not been looked into. The highest tilt rates at 3° and −3° are Earth's; Mars stays at or below 2.9.
Under a low Sun, tilting or zooming can be seen to change the brightness. At 600× night falls in seconds, and the picture is brightened against it. These are computed steps, not a
recording, so they say nothing about dropped frames.

## Stage log

- Stage 2, 84aee5e6: first set.
- Stage 3, geometry, d5bcb3be: the horizon band of Titan is gone; haze lies in front of models and rings; the limb is exact.
