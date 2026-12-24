# Automatic archive discovery

`scripts/test-observation-auto-discovery.mjs` plays three real encounters in the Cassini Full Mission scene with live OPUS metadata, calibrated images and streamed kernels. No acquisition is authored in advance. Each scenario plays forward, plays back, seeks, hides, keeps an image and turns discovery off. "Drawn" is what the renderer reports it drew in a frame.

## Run of 24 December 2026, commit `f26755e7`

| | `sky` | `moons` | `e2` |
| --- | --- | --- | --- |
| Window (UTC) | 2008-10-31 17:15 to 17:20 | 2004-07-02 21:00 to 22:00 | 2005-07-14 19:30 to 20:10 |
| Result | passed | **failed: Rhea not drawn** | passed |
| Drawn forward | 10 on Enceladus | `n1467495142` on Mimas, `n1467495982` on Dione | 7 on Enceladus |
| Drawn in reverse | 10 on Enceladus | the same two | 8 on Enceladus |
| Seek | `n1604166875` | `n1467495142` | `n1500062262` |
| Kept with discovery off | `n1604166875` | `n1467495142` | `n1500062262` |
| Pointing | `08302_08307ra.bc` | `04183_04185ra.bc` | USGS 2019 control network, then `05192_05197ra.bc` |
| Most images drawn at once | 3 | 1 | 3 |
| Peak resident pixels | 33.6 MB | 11.2 MB | 16.8 MB |
| Peak depth maps | 25.2 MB | 8.4 MB | 25.2 MB |
| OPUS searches, whole run | 13 | 16 | 20 |
| Product checks, whole run | 21 | 4 | 24 |

OPUS files the six `sky` narrow-angle exposures from 17:16 to 17:19 under an intended target of Sky, and its surface geometry names Enceladus in each. All six are drawn there, in both directions. A first attempt at `sky` stopped when the dev server reloaded the page after a fresh install. The run above is the second attempt on the same code.

**Rhea.** `co-iss-n1467496822` was refused with "no surface intercept". The moon is 129 pixels in radius and centred 144 pixels from the detector centre, so the boresight and all the edge rays pass beside it. Bodies drawn on an ellipsoid were also tried at their apparent centre, but bodies drawn on a shape model were not. They now are. The exposure's own kernels are a unit test. The live `moons` run has not been repeated since that change.

## Limb placement

The limb was fitted in the archive previews of the `moons` exposures and compared with the pose used to draw them. Nothing is corrected by these measurements.

| Exposure | Body radius | Offset (sample, line) | Distance |
| --- | ---: | ---: | ---: |
| `n1467495142` Mimas, 21:08 | 23 px | −7.8, +17.2 | 19 px · 162 km |
| `n1467495982` Dione, 21:22 | 68 px | −20.8, +13.0 | 25 px · 203 km |
| `n1467496822` Rhea, 21:36 | 129 px | −34.5, +10.2 | 36 px · 213 km |

CSPICE outside the viewer places the three bodies within 4 pixels of the viewer's positions from the same attitude kernel. Changing the aberration correction moves them by at most 7 pixels and removes none of the offsets. In J2000 the largest part of each offset is along −Z, and it grows from 15 to 24 to 33 pixels over the 28 minutes. A slowly drifting error in the reconstructed attitude, of 0.11 to 0.22 mrad, would do that. No other cause was found, but this one is inferred. The [close-flyby validation](cassini-close-flyby-registration.md) measured 0.15 to 0.43 mrad for the same class of kernel. No ground-controlled pointing is published for these exposures. The scene therefore draws them where the attitude kernel puts them, and the image details say so.
