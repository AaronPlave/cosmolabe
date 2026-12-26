# Capture

`scripts/capture.mjs` saves a scene, or a synthetic instrument exposure, as a PNG with a JSON record beside it. It opens the built viewer in a headless browser, waits until everything the view needs has loaded, takes one picture and exits. There is no service and no second renderer: the pictures are the viewer's own.

```sh
npm ci
npx playwright install chromium   # once
npm run build:capture             # once, and after changing the code

node scripts/capture.mjs scene --catalog apps/viewer/test-catalogs/earth-moon.json \
  --utc 2024-07-04T00:00:00Z --viewpoint "Lunar Orbit" --out view.png
node scripts/capture.mjs scene --view-link '<link>' --out view.png
node scripts/capture.mjs instrument --request exposure.json --out exposure.png
node scripts/capture.mjs validate --request exposure.json
```

It needs Node 24. Set `CL_CHROMIUM` to use another Chromium than Playwright's. A plain Linux machine without a GPU works: Chromium then draws with SwiftShader on the CPU.

| Option | Meaning |
|---|---|
| `--request <file>` or `--request -` | The JSON request itself, from a file or stdin |
| `--out <file.png>` | The picture. Its JSON has the same name with `.json` |
| `--size 1600x900` | Scene size in pixels |
| `--chrome` | Include the viewer's panels |
| `--timeout 180` | Give up after this many seconds, loading included |
| `--allow-missing imagery` | Accept a gap: `imagery`, `terrain` or `assets`. Repeatable |
| `--overwrite` | Replace an existing picture and its JSON |

| A scene | A synthetic exposure | A Cassini exposure of Titan |
|---|---|---|
| ![Earth and the Moon's orbit](images/capture/scene.webp) | ![Coloured spheres at known places](images/capture/exposure.webp) | ![Titan through the Cassini narrow-angle camera](images/capture/cassini.webp) |

## Catalogs

A catalog is a file path or an `http(s)` address. Files are served to the browser on a private port of this machine for as long as the command runs. A catalog inside this repository can refer to anything in the repository, and managed data that is not here comes from its [published build](data-hosting.md), as in the development server (`DEV_DATA_MODE=local` turns that off). A catalog elsewhere can refer to files in its own directory and below. An address must allow cross-origin requests.

A git-lfs file that has not been pulled counts as missing, and the error names the `git lfs pull` that fetches it.

## Scene requests

The flags are shorthand for this:

```json
{
  "version": 1, "mode": "scene",
  "catalog": "apps/viewer/test-catalogs/earth-moon.json",
  "time": { "utc": "2024-07-04T00:00:00Z" },
  "view": { "viewpoint": "Lunar Orbit" },
  "image": { "widthPx": 1600, "heightPx": 900, "chrome": false },
  "timeoutS": 180
}
```

- `time` is `utc`, or `et` in seconds past J2000 (TDB). `utc` is a date that exists, to the millisecond at most, and may be a leap second that was really added. Anything else is refused, not rounded; use `et` for finer times. The clock is paused there. A viewpoint with a time of its own does not change it.
- `view` is a viewpoint of the catalog, or a [version 1 view state](view-state.md). `catalog` in the request decides which scene is loaded, whatever the state names.
- `allowMissing` lists the kinds `--allow-missing` takes. `ids` works as for an exposure.

`--view-link` takes the catalog, view and time out of a shared link. **The link's site is never opened.** Its catalog is the file of the same name in this repository, so a link to another site's catalog is refused; use `--request` for those. Add `--utc` when the link does not fix a time.

## Instrument requests

```json
{
  "version": 1, "mode": "instrument", "catalog": "scene.json",
  "exposure": { "utc": "2026-03-20T12:00:00.000Z" },
  "target": "Moon",
  "camera": { "widthPx": 1024, "heightPx": 1024, "focalLengthPx": [2000, 2000], "principalPointPx": [512, 512], "source": "ideal pinhole" },
  "pose": { "source": "explicit", "frame": "J2000", "center": "Moon", "positionKm": [10000, 0, 0], "cameraToFrame": [0.5, -0.5, -0.5, 0.5] },
  "ids": { "request": "req-17", "run": "run-3", "observation": "obs-42" }
}
```

The picture has exactly the detector's size, with no labels, outlines or panels.

**Conventions**, shared with [calibrated images](observation-image-projection.md): camera +Z points out of the lens, +X is image right and +Y is image down. Quaternions are scalar-first `[w, x, y, z]` and turn camera vectors into the named frame. Distances are kilometres. Pixel (0, 0) is the outer corner of the top-left pixel, so the centre of a 1024 px detector is 512. `fovDeg: [horizontal, vertical]` can replace `focalLengthPx` and `principalPointPx` for an ideal pinhole.

`pose.source` is one of:

| Source | Fields |
|---|---|
| `explicit` | `frame`, `center`, `positionKm`, `cameraToFrame`. Any frame the scene can resolve at the exposure |
| `spacecraft` | `frame`, `center`, `positionKm`, `bodyToFrame`, and `mounting`: `cameraToBody` with an optional `offsetKm`, both in body axes |
| `spice` | `observer`, `instrumentFrame`, optional `cameraToInstrument` and `abcorr` (`NONE`, `LT` or `LT+S`, the default), as [catalogs declare them](observation-image-projection.md#declaring-an-image-on-a-record). The catalog must load the kernels |
| `sensor` | `sensor`: a sensor of the catalog. The picture looks along its boresight with the instrument's +Y up. The JSON records where the pointing came from |

The pose is resolved once, at the exposure, and held. Moving the clock or receiving telemetry afterwards does not change it. The main camera stands at the same pose, because streamed terrain follows it.

These are refused, never guessed: a missing position or attitude, a sensor that could only be aimed at its target, lens distortion (`radialK1`, [#282](https://github.com/AaronPlave/cosmolabe/issues/282)) and line sensors (narrower than 1:16).

## When a picture is written

By default everything the view needs must finish: catalog, kernels, models, textures, terrain at the catalog's target detail, and imagery. Bodies outside the picture, or smaller than a pixel in it, do not count.

[Images projected on a body](observation-image-projection.md) must be drawn, not only loaded. One that is hidden, fully transparent or outside its time window does not count. One that failed, could not be placed, or is beyond the eight the viewer draws at once is missing imagery.

If something fails, there is no picture. With `--allow-missing`, a gap of that kind is accepted once it has failed for good, or when time runs out. The result is then `degraded` and `missing` lists the gaps. Missing kernels are never accepted.

The picture is written to a temporary file and renamed, and the JSON is put in place last. **If the JSON is there, the picture is complete.**

| Exit code | `error.code` | Meaning |
|---|---|---|
| 0 | | Picture and JSON written |
| 2 | `invalid-request` | The request is wrong, or the output already exists |
| 3 | `unavailable` | A catalog, body, viewpoint, kernel, pose or asset is not available |
| 4 | `timed-out` | Not finished in time |
| 5 | `draw-failed` | The browser or the drawing failed |
| 130 | `interrupted` | Stopped by a signal |

Stdout holds one JSON object: the result, or `{ "status": "failed", "error": { "code", "message", "missing" } }`. Progress goes to stderr.

## The JSON

| Field | Content |
|---|---|
| `version`, `status`, `kind` | 1; `complete` or `degraded`; `scene` or `synthetic-instrument` |
| `ids`, `request` | As given, with defaults filled in |
| `image` | File name, size and SHA-256 |
| `epoch` | Requested, and the actual one as ET and UTC |
| `pose`, `camera` | The resolved pose with its source, frame and light-time convention; the detector, or the scene camera |
| `catalog` | The requested catalog: its `path`, the `sha256` of the file, and `effectiveSha256`. `files` lists the same for it and each catalog it requires |
| `data` | What was read besides the catalogs, as `dataset`, `source` and `revision` |
| `viewer` | Commit the viewer was built from, and whether tracked files had been modified |
| `display` | [Exposure mode](exposure-policy.md) of the display |
| `browser` | Version and graphics renderer |
| `timingsMs` | Loading, waiting for streamed data, drawing, and the whole run |
| `limitations` | What the picture does not show |

`effectiveSha256` is the catalog as the browser got it. It differs from `sha256` when [managed data](data-hosting.md) comes from its published build: the catalog's paths are then replaced by that build's addresses.

An entry of `data` has one of these forms. A dataset that is partly here and partly not has two entries.

| `dataset` | `source` | `revision` |
|---|---|---|
| A dataset's id | `hosted` | The published build |
| A dataset's id | `local` | Name and SHA-256 of the local copy's manifest, or `unknown` when it has none, as with kernels |
| `null` | `local`, or another host's address | `unknown`: these files carry no version |

User names, query strings and fragments are removed from every address, so signed links and tokens are not kept.

## From a program

[examples/capture-host/capture_host.py](../examples/capture-host/capture_host.py) sends a request from Python on stdin and reads the picture and its JSON.

## Limits

- Instrument pictures are **synthetic and geometric**. They have no radiometry, noise or detector electronics. They use the Instrument View's drawing, so the Sun's disc and glare are missing ([#194](https://github.com/AaronPlave/cosmolabe/issues/194)).
- `LT` and `LT+S` place the target only. Other bodies are drawn where they were at the exposure.
- Bodies are drawn as meshes. A globe has 128 × 96 facets, so its limb is up to about 0.05 % of its radius inside the true one.
- Every machine draws with the full [device budget](device-budget.md), also one with little memory. If the browser runs out, the command fails with exit code 5.
- The same request repeats closely on the same machine. Other graphics hardware will not match pixel for pixel.
- Pictures are at most 8192 px on a side, and no larger than the browser can draw.
- Drawing on the CPU makes detailed ground slow, because terrain shadows and site meshes are prepared a little per frame. With SwiftShader, a low exposure over the shadowed Moon took 85 s and one close above the Dingo Gap mesh 178 s. Raise `--timeout` or `timeoutS` for these.
- Surface exploration and other cameras a view state cannot carry are not supported.

## Checks

`npm run test:capture` runs the browser checks: sizes, clock and viewpoints, sphere centres against computed pixels, a Cassini exposure against SPICE, streamed terrain and imagery, and every kind of failure. It needs `npm run build:capture`, the [test kernels](../kernels/README.md) and `textures/titan.dds`. CI keeps its pictures as the `capture-pictures` artifact.
