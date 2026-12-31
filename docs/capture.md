# Capture

`scripts/capture.mjs` saves a scene, or a synthetic instrument exposure, as a PNG with a JSON record beside it. It opens the built viewer in a headless browser, waits until everything the view needs has loaded, takes one picture and exits. There is no second renderer: the pictures are the viewer's own. For many pictures, [a batch or a local service](#many-pictures) keeps the browser and the loaded scene, and gives the same pictures sooner.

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

## Many pictures

Starting the browser and loading the scene is most of a one-shot run. A batch and a service do it once for as many pictures as share a scene. Both take the requests above and make the same picture and JSON as the one-shot command.

### Batch

```sh
node scripts/capture.mjs batch --requests pictures.json [--overwrite] [--stop-on-failure]
```

```json
{ "version": 1, "captures": [
  { "out": "moon-1.png", "request": { "version": 1, "mode": "scene", "...": "as above" } },
  { "out": "moon-2.png", "request": { "version": 1, "mode": "instrument", "...": "as above" }, "fresh": true }
] }
```

Every request is checked before the browser starts. One bad request means exit code 2 and no pictures. Pictures are made in the order given, and a failed one does not stop the rest unless `--stop-on-failure` is set. `"fresh": true` loads the scene again for that picture. `--requests -` reads stdin.

Stdout has one JSON object per line: each picture's result with its `index`, then `{ "summary": { "captures", "written", "failed", "skipped" } }`. The exit code is 0 when every picture was written and 6 when some were not.

### Service

```sh
node scripts/capture.mjs serve [--name default] [--out-dir .] [--idle-timeout 1800]
node scripts/capture.mjs send --request exposure.json --out exposure.png
node scripts/capture.mjs status
node scripts/capture.mjs stop
```

`serve` runs in the foreground and prints one line of JSON when it is ready. It ends on `stop`, a signal, or 30 minutes without work, and nothing starts it but you. `send` takes the options of the one-shot command and gives the same output and exit codes. Interrupting it cancels its picture. `--name` runs services beside each other. Linux and macOS only; on Windows, use a batch.

The same thing for scripts and agents is HTTP with JSON on a Unix socket:

```sh
curl --unix-socket /tmp/cosmolabe-$(id -u)/default.sock http://service/captures \
  --data '{ "out": "exposure.png", "request": { "version": 1, "...": "as above" } }'
```

| Request | Body | Answer |
|---|---|---|
| `POST /captures` | `out`, `request`, and optionally `overwrite`, `fresh` and `cwd` | The picture's result, once it is written |
| `GET /status` | | What is drawn and waiting, the loaded scene, the browser's memory |
| `POST /stop` | | Answers when everything is closed |

A relative `out` starts from `--out-dir`, and a relative catalog path from `cwd` or, without one, from where the service was started. Errors are `{ "status": "failed", "error": { … } }` as on stdout. Dropping the connection cancels the picture and leaves no files.

**Who can use it.** The socket is in a folder that only your account can open, and `serve` refuses to start if that is not so. There is no network port and no option for one. Pictures are written only inside `--out-dir`, also when the path goes through a link. Anything running as you can use the service, and it reads the catalogs it is given with your permissions.

### When the loaded scene is reused

The scene stays loaded while the catalog and `chrome` are the same. Time, view, pose, size and instrument may differ. Before each picture, everything a request can change goes back to how it was after loading: clock, camera, tracking, selection, layers and the detector camera. The same readiness checks then run as for a one-shot picture.

It is loaded again, in a new page, when:

- the catalog or `chrome` differs, or a local catalog file or the built viewer has changed on disk;
- the last picture failed, timed out or was cancelled, or the browser died;
- the last request carried shared searches, profiles or measurements;
- the entry says `"fresh": true`;
- a file from another host failed to load, since it would stay missing;
- something of the last picture could not be put back. The page checks this each time;
- an earlier picture read from a new source, and the viewer cannot say whether the next one uses it. It can for images projected on a body, and for a globe covered by one imagery layer;
- it has made 200 pictures, or the browser holds 4 GB, checked between pictures.

One picture is drawn at a time and one scene is kept. A service holds 32 waiting requests and refuses more with exit code 7. `timeoutS` counts from when a picture's turn starts.

No kind of scene has to be reloaded every time. Reused pictures were compared with their one-shot pictures for a small scene, streamed Cassini across years of kernels, and streamed Moon terrain with imagery, shadows and grid. On one machine none had a pixel that differed by more than 2 of 255. Terrain therefore has the same tolerance as everything else: at most 1 pixel in 10,000 may differ by more than that.

### What it saves

`node scripts/benchmark-capture.mjs` draws every request twice: with the one-shot command, and with `send` to a service that keeps the scene. Both are timed from the command's start to its exit, and the memory of all of each browser's processes is sampled five times a second. The figures are medians of three later pictures at other times, each against its own one-shot; memory is the highest seen. On 4 CPU cores without a GPU (SwiftShader), 1600×900:

| Scene | One-shot | Reused | One-shot memory | Reused memory |
|---|---|---|---|---|
| Earth and Moon | 3.3 s | 1.4 s | 0.44 GB | 0.56 GB |
| Streamed Cassini, 10 minutes apart | 15.2 s | 3.1 s | 1.85 GB | 1.50 GB |
| Streamed Cassini, years apart | 18.2 s | 8.3 s | 1.77 GB | 1.72 GB |
| Moon terrain with imagery | 39.4 s | 16.5 s | 0.81 GB | 0.90 GB |

Where the time goes, one-shot / reused, in seconds:

| Scene | Start browser | Load, or put back | Place clock and camera | Settle | Draw | Rest |
|---|---|---|---|---|---|---|
| Earth and Moon | 0.3 / 0 | 1.5 / 0.0 | 0.2 / 0.4 | 0.4 / 0.4 | 0.2 / 0.2 | 0.6 / 0.4 |
| Streamed Cassini, 10 minutes apart | 0.3 / 0 | 9.7 / 0.6 | 2.7 / 0.5 | 0.7 / 0.7 | 1.1 / 0.9 | 0.7 / 0.4 |
| Streamed Cassini, years apart | 0.3 / 0 | 9.8 / 0.7 | 4.3 / 4.6 | 0.9 / 0.9 | 1.9 / 1.6 | 0.7 / 0.4 |
| Moon terrain with imagery | 0.4 / 0 | 0.5 / 3.4 | 0.3 / 2.5 | 30.9 / 4.4 | 6.7 / 5.8 | 0.7 / 0.4 |

The first picture of a service takes as long as a one-shot. All of these pictures were complete, and none differed from its one-shot in any pixel by more than 2 of 255. The Cassini scenes need their models and textures from git-lfs.

Reuse saves the loading and what is already streamed, not the drawing. On GitHub's shared runners, where drawing on the CPU is several times slower, small pictures from a reused scene often took as long as one-shot ones.

## When a picture is written

By default everything the view needs must finish: catalog, kernels, models, textures, terrain at the catalog's target detail, and imagery as sharp as the view needs. Place names and terrain shadows are made for the view alone. Names get five seconds once the rest is there, and each is checked anew for that picture: one not checked in time is left out, and `limitations` says that some may be missing. Bodies outside the picture, or smaller than a pixel in it, do not count.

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
| 6 | | A batch ran, and some of its pictures were not written |
| 7 | `not-running`, `queue-full` | No service is running, or 32 requests already wait |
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
| `data` | What this picture was made from besides the catalogs, as `dataset`, `source` and `revision`: what loading the scene read, what the picture asked for, and what it drew from the scene's cache. The same for a one-shot picture and one from a reused scene |
| `viewer` | Commit the viewer was built from, and whether tracked files had been modified |
| `display` | [Exposure mode](exposure-policy.md) of the display, the stops used, and any compensation. An instrument capture reports its own view's |
| `browser` | Version and graphics renderer |
| `timingsMs` | Loading, waiting for streamed data, drawing, and the whole run |
| `limitations` | What the picture does not show |
| `session` | Only from a batch or service: `mode`, `sequence`, `scene` (`loaded` or `reused`), `sceneLoadedAt` and `earlierData`: what the scene has read since it was loaded and this picture was not made from, in the form of `data` |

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
- Drawing on the CPU makes detailed ground slow, because imagery and site meshes are prepared over many slow frames. With SwiftShader, a 1600×900 view of the Moon with imagery took 42 s, and an exposure close above the Dingo Gap mesh 178 s in an earlier version. Raise `--timeout` or `timeoutS` for these.
- Surface exploration and other cameras a view state cannot carry are not supported.

## Checks

`npm run test:capture` runs the browser checks: sizes, clock and viewpoints, sphere centres against computed pixels, a Cassini exposure against SPICE, streamed terrain and imagery, and every kind of failure. It then compares batches and services with one-shot pictures, and checks their failures, limits and clean-up. It needs `npm run build:capture`, the [test kernels](../kernels/README.md) and `textures/titan.dds`. CI keeps its pictures as the `capture-pictures` artifact. The benchmark is not in CI. With `--soak 210` it also draws 210 pictures from one catalog, switches catalogs 21 times and records memory.
