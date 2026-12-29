# Automatic archive discovery

`scripts/test-observation-auto-discovery.mjs` plays three real encounters in the Cassini Full Mission scene with live OPUS metadata, calibrated images and streamed kernels. No acquisition is authored in advance. Each scenario plays forward, plays back, seeks, hides, keeps an image and turns discovery off. "Drawn" is what the renderer reports it drew in a frame.

Two more scripts cover the list and the frame rate. `scripts/test-observation-auto-list.mjs` holds the clock still over LROC and Cassini products and watches the list for changes, then jumps from the list and the timeline and plays on. `scripts/profile-observation-auto-discovery.mjs` plays the Iapetus flyby at 30x with discovery off and on, and reports frame times, long tasks and CPU time by function. Both measure from outside the app, so they also run on older commits.

## Playback while images are prepared

Playing the Iapetus flyby of 10 September 2007 was uneven while images were prepared. Decoding was the largest cost found outside a browser. Turning one full-frame calibrated VICAR product into pixels took 480 to 530 ms in Node 22 on a four-core cloud machine, and it ran on the main thread, once for each image loaded. It sorted a million boxed numbers to find the brightness stretch. The same result now takes 24 to 38 ms, and in the browser it runs in a worker. Checking whether a product can be placed took about 0.2 ms, but a whole search's worth was asked for in one update every ten seconds, 10 ms for 60 products. At most four are now renewed per update.

The LRO thumbnails restarted on every 250 ms update, because each update handed the list new row objects. A thumbnail now starts again only for another product, and an update that changes nothing publishes nothing.

These are measurements of the code outside a browser. The browser comparison, with discovery on and off, has not been run yet.

## Final run, 25 December 2026, commit `23214cd1`

This run came before the changes above.

All three scenarios passed on the first attempt with the script as committed.

| | `moons` | `sky` | `e2` |
| --- | --- | --- | --- |
| Playback rate | 60x | 5x | 60x |
| Drawn forward | `n1467495142` on Mimas, `n1467495982` on Dione, `n1467496822` on Rhea | 10 on Enceladus | 6 on Enceladus |
| Drawn in reverse | the same three | 10 on Enceladus | 8 on Enceladus |
| Seek, and kept with discovery off | `n1467495142` | `n1604166875` | `n1500062262` |
| Most images drawn at once | 1 | 3 | 3 |
| Peak resident pixels | 16.8 MB | 33.6 MB | 16.8 MB |
| Peak depth maps | 8.4 MB | 25.2 MB | 25.2 MB |

- `sky` drew all six exposures filed under Sky in both directions, including `n1604167059`, which an earlier run missed.
- One press of Locate, in a fresh page with the camera still at Saturn, went to the imaged side of Rhea.
- The dev server did not reload the page.
- No pass had to be played again slower, so that part of the script has not been exercised live.
- `w1500063766` and `w1500063797` were not drawn in either direction in `e2`. OPUS lists Enceladus in both, and both stayed "Not checked", as in the earlier runs. Each shares its time with a narrow-angle exposure, which is checked first. Playback had probably passed the wide-angle one by then, but the cause was not confirmed.
- The limb offsets below were not measured again.

## Earlier runs, 24 December 2026

| | `moons` | `sky` | `e2` |
| --- | --- | --- | --- |
| Window (UTC) | 2004-07-02 21:00 to 22:00 | 2008-10-31 17:15 to 17:20 | 2005-07-14 19:30 to 20:10 |
| `f26755e7` | failed: Rhea not drawn | passed | passed |
| `5ffc60ca`, slower machine | passed at 20x | failed: `n1604167059` not drawn forward | passed |

The second row is from a copy of the script with a 600 s limit on product checks and a longer wait after each jump. The committed script failed there on all three scenarios, for reasons in the script and the machine that are given below. The figures are from that run.

| | `moons` | `sky` | `e2` |
| --- | --- | --- | --- |
| Drawn forward | `n1467495142` on Mimas, `n1467495982` on Dione, `n1467496822` on Rhea | 8 on Enceladus | 5 on Enceladus |
| Drawn in reverse | the same three | 10 on Enceladus | 9 on Enceladus |
| Seek, and kept with discovery off | `n1467495142` | `n1604166875` | `n1500062262` |
| Pointing | `04183_04185ra.bc` | `08302_08307ra.bc` | USGS 2019 control network |
| Most images drawn at once | 1 | 2 | 3 |
| Peak resident pixels | 11.2 MB | 33.6 MB | 16.8 MB |
| Peak depth maps | 8.4 MB | 16.8 MB | 25.2 MB |
| OPUS searches, whole run | 14 | 13 | 20 |
| Product checks, whole run | 5 | 22 | 22 |

Pointing in `sky` and `e2` is as recorded in the first run.

**Intended target.** OPUS files the six `sky` narrow-angle exposures from 17:16 to 17:19 under an intended target of Sky, and its surface geometry names Enceladus in each. The first run drew all six on Enceladus in both directions. The second drew all six in reverse and five forward. The clock passed the sixth, `n1604167059`, before its check had finished.

**Rhea.** The first run refused `co-iss-n1467496822` with "no surface intercept". The moon is 129 pixels in radius and centred 144 pixels from the detector centre, so the boresight and all the edge rays pass beside it. Bodies drawn on an ellipsoid were also tried at their apparent centre, but bodies drawn on a shape model were not. They now are, and the second run drew it on Rhea in both directions. The exposure's own kernels are a unit test.

**Slow machines.** Playback does not wait for the archive, so an exposure can go by before it is checked. The second machine drew 147 frames in the forward `moons` pass, against 855, and took about 28 s over each check. At 60x it drew nothing forward in `moons`, with this change or without. The script now plays such a pass again at a third of the rate, twice at most, and records what the faster pass missed.

**Camera.** A jump to Rhea or Enceladus lands on the reference ellipsoid and follows the surface when the shape model arrives, 3 to 8 s later and by up to 0.6 km. It happens with discovery off too. The script took this for discovery moving the camera. It now allows a hundredth of the range.

**Locate.** The first press on Rhea's image went to Rhea in general, because its shape model had not loaded. The image is now framed on the reference ellipsoid until it has.

The changes to the script and to Locate came after these runs, and the final run covers them except for the slower replay.

## Limb placement

The limb was fitted in the archive previews of the `moons` exposures and compared with the pose used to draw them, in both runs of 24 December, with the same result. Nothing is corrected by these measurements.

| Exposure | Body radius | Offset (sample, line) | Distance |
| --- | ---: | ---: | ---: |
| `n1467495142` Mimas, 21:08 | 23 px | −7.8, +17.2 | 19 px · 162 km |
| `n1467495982` Dione, 21:22 | 68 px | −20.8, +13.0 | 25 px · 203 km |
| `n1467496822` Rhea, 21:36 | 129 px | −34.5, +10.2 | 36 px · 213 km |

CSPICE outside the viewer places the three bodies within 4 pixels of the viewer's positions from the same attitude kernel. Changing the aberration correction moves them by at most 7 pixels and removes none of the offsets. In J2000 the largest part of each offset is along −Z, and it grows from 15 to 24 to 33 pixels over the 28 minutes. A slowly drifting error in the reconstructed attitude, of 0.11 to 0.22 mrad, would do that. No other cause was found, but this one is inferred. The [close-flyby validation](cassini-close-flyby-registration.md) measured 0.15 to 0.43 mrad for the same class of kernel. No ground-controlled pointing is published for these exposures. The scene therefore draws them where the attitude kernel puts them, and the image details say so.
