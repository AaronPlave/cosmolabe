# Real-scene set for the display path (#212)

The same few real scenes, shot at every stage of [#497](https://github.com/AaronPlave/cosmolabe/pull/497): `main` at the
merge base with its own exposure, beside the branch with its default. Normal catalogs and settings, with stars,
antialiasing and bloom on. The numeric tests decide what is correct. These pictures show what a person sees.

```sh
POLICY=default node scripts/capture-exposure-scenes.mjs gale http://127.0.0.1:5184 --wait 300 --out DIR/main
MODES=automatic node scripts/capture-exposure-scenes.mjs gale http://127.0.0.1:5183 --wait 300 --cameras DIR/main/gale-default.json --out DIR/branch
```

`--cameras` takes time, position, direction and field of view from the other run's JSON, so both builds stand in the same place.

[`scene-set.yml`](../../../.github/workflows/scene-set.yml) shoots both builds and uploads the pictures, with a JSON of the
pose, time, field of view, exposure, terrain detail and what was still loading, as the artifacts `scene-set-*`. It runs when
the script, the workflow or this file changes. Add a line to the stage log to shoot a stage.

| Site | Catalog | Views |
| --- | --- | --- |
| `earth-ground` | `earth-gibs-daily`, with real relief and Sentinel-2 imagery added | 2 m above the flat ground east of Dante's View, Death Valley. Sun 45°, 14°, 3° and −3°, toward and away from it, also across and up at noon; −6°, −12° and −30° toward it. Then 1, 12, 100 and 400 km above it |
| `gale`, `jezero` | As shipped | Sun 14°, 3° and −3°, toward and away. Noon, −6°, −12° and −30° toward the Sun |
| `titan-cassini` | `cassini-soi` | Standing, Sun 60°, 3°, −3°, −6°, −12° and −30°. 1500 km and 9000 km |
| `lro` | `lro-mission` | Main camera, LROC WAC and NAC, by day and at the terminator |
| `bennu-mission` | `osiris-rex` | Main camera, OCAMS PolyCam and MapCam |
| `saturn` | `atmosphere-saturn-shadow` | Rings with their shadow and a moon's, limb, limb behind the rings, ring shadow up close, dark side, and from the cloud tops at noon and dusk |
| `space` | `earth-moon` | Beside Earth's day side, away from it, its night side, a crescent |

**What this set does not have**

- No shipped catalog has Earth relief. `scripts/build-earth-ground.sh` builds one from Copernicus GLO-30 and one morning of
  Sentinel-2 pictures. It is a local product. The highest Sun that day is 45°, not overhead.
- Those Sentinel-2 pictures are stretched for display, so the ground is brighter than its reflectance, and at 10 m a pixel
  it is smooth from standing height.
- The terrain catalogs show LRO's Narrow Angle Camera far more closely than the Moon's imagery resolves, so its view is blurred.
- CI draws in software. Stage 4 was also shot on an Apple M5 Pro through Metal; nothing here says anything about a phone.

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

`MOTION=1` pans, tilts, zooms and plays at normal speeds, 60 steps a second. Largest rate of the automatic exposure in the
Earth scene, in stops a second:

| Sun | Pan to the horizon away from the Sun | Tilt to the zenith | Zoom in | Play 1× | Play 60× | Play 600× |
| --- | --- | --- | --- | --- | --- | --- |
| 14° | 0.5 | 1.1 | 0.4 | 0 | 0.01 | 1.6 |
| 3° | 0.5 | 1.3 | 0.5 | 0 | 0.1 | 2.1 |
| −3° | 0.3 | 0.9 | 1.0 | 0 | 0.1 | 2.1 |
| −6° | 0.6 | 1.7 | 1.9 | 0 | 0.2 | 2.1 |

No movement turns the exposure around more than once (swings above 0.1 stop). Gale at −3° is as calm: 1.0 on a tilt.

`SEQUENCE=dusk` draws the movements, 30 pictures a second, and measures the pictures too. CI draws the tilt and a sunset at Gale, 10 a second. The 3-second tilt toward the zenith
over Earth's ground with the Sun at −3°, before and after the change of the meter:

| | Six rows of samples, 0.8 | 48 pairs, 0.6 |
| --- | --- | --- |
| Exposure, fastest | 4.8 stops a second | 0.9 |
| Exposure, changes of direction | 5 | 1 |
| Mean level of the picture, fastest | 79 levels a second | 28 |
| Mean level, changes of direction (above 2 levels) | 4 | 1 |

A sunset at Gale from −3° to −13° in 4 seconds (600×) gets darker all the way, with no change of direction in the exposure or the picture.
At 600× night falls in seconds, and the picture is brightened against it. These are computed steps and single pictures, not a
recording of a running viewer, so they say nothing about dropped frames.

## Stage log

- Stage 2, 84aee5e6: first set.
- Stage 3, geometry, d5bcb3be: the horizon band of Titan is gone; haze lies in front of models and rings; the limb is exact.
- After the review of stage 3: exposure follows 60% of a change in light and no longer pumps on a tilt; deeper twilight and night added.
- Stage 4, stars and Sun: stars have their true brightness, so none by day and many at night, where exposure opens to 15 stops and not 10; Saturn and open space added; the branch takes its cameras from main.
