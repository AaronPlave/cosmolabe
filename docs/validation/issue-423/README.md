# Issue #423: registered OSIRIS base map on 67P

67P in the Rosetta demo now draws a spacecraft-derived base map by default. It
is the same DSK the scene already used (`ROS_CG_K200_OSPGDLR_N_V1`, DLR SPG
SHAP4S, 199,998 plates) with a UV atlas and a 4096² texture built offline from
68 OSIRIS NAC images. No second surface is drawn, no observation has to be
selected, and plate order, positions and normals are unchanged, so picking and
physical queries see exactly the surface they saw before.

![Held-out OSIRIS NAC frame (left) and the viewer at that frame's camera and time (right)](holdout-2015-07-04.jpg)

*Left: OSIRIS NAC `N20150704T183343774ID50F22`, not used in the mosaic. Right:
the viewer at that image's fitted camera position, pointing and time
(2015-07-04T18:35:00 UTC), NAC field of view 2.2°, body-fixed camera mode. The
lighting is the viewer's own; the outline and the lit cliffs line up.*

![1 km above the surface: shape only (left), base map (right)](close-1km-shape-vs-basemap.jpg)

## Source audit

| Candidate | Result |
| --- | --- |
| ESA Cosmographia ROS models (`spiftp.esac.esa.int/cosmographia/missions/ROS/models/`) | 67P meshes (`ROS_CG_K098…`, `ROS_CG_M003…`) carry no texture; the textures there are spacecraft maps. |
| PDS SBN `RO-C-MULTI-5-67P-SHAPE-V2.0` | Shape models only (SPC, SPG, DSK, a 586 MB STL). The catalog DSK is its SHAP4S 200k model. |
| PDS SBN `RO-C-VIRTIS-5-67P-MAPS-V1.0`, `AL01_GLB_*` | Real single-scattering albedo at 550 nm on a 0.5° lat/lon grid, but at most 64% of the grid per month (92% north, 36% south), coarse, and a lat/lon grid cannot address a concave bilobed surface. Not used. |
| PDS SBN OSIRIS NAC level 5 `RO-C-OSINAC-5-*-67P-M*-GEO-V1.0` | **Used.** Calibrated radiance (W m⁻² sr⁻¹ nm⁻¹) plus per-pixel distance, angles, facet index and body-fixed X/Y/Z in `67P/C-G_CK`, computed on DLR SPG SHAP7 (4M facets). |
| ESA PSA (`archives.esac.esa.int`) | Returned HTTP 403 to automated clients from both environments tried. Not needed once SBN was reachable. |
| Zenodo 8319117 (optical-navigation dataset) | A third-party repackage of NAVCAM/NAC frames. Not needed. |
| SBMT, Sketchfab | SBMT's data server needs a login; Sketchfab 67P models are outreach/hobby meshes without stated registration. Not used. |

No verified, registered global texture or textured mesh for 67P was found, so
the base map is built here from the archive products above.

Only images whose HISTORY says `GEO_SHAPE_MODEL = "cg-dlr_spg-shap7-v1.0_4Mfacets.ver"`
are used: each dataset's `ERRATA.TXT` says data with any other geometry are
unreliable. Every download is checked against that dataset's
`index/checksum.tab` MD5. Products are full-frame (2048²) orange filter
(`F22`/`F82`, ~649 nm).

**Credit:** ESA/Rosetta/MPS for OSIRIS Team MPS/UPD/LAM/IAA/SSO/INTA/UPM/DASP/IDA,
via the NASA PDS Small Bodies Node. Redistribution terms of a derived texture
have not been confirmed with ESA or the OSIRIS team; confirm them before
treating the asset as freely redistributable.

## Method

Scripts live in [scripts/small-body-basemap/](../../../scripts/small-body-basemap/).

1. **Atlas** (`atlas.py`). xatlas unwraps the catalog DSK at 4096², 4-texel
   padding. 99,996 DSK vertices become 120,787 atlas vertices (seams only); the
   build asserts every atlas plate maps back to the same DSK plate, corner for
   corner. 60.5% of the texture is surface: 10,150,444 texels, about 2 m each.
2. **Camera** (`project.py`). Each image's 3×4 projection is fitted (DLT) to
   8,000 of its own X/Y/Z backplane pixels. Residual: 0.00 px RMS and 99th
   percentile on every image (the backplanes are an exact pinhole of the
   distortion-corrected level-3+ frame).
3. **Visibility.** A texel takes a value from an image only if its range from
   the fitted camera is within 20 m of the image's DISTANCE backplane at that
   pixel (it is the first surface hit), its normal faces the camera
   (cos e > 0.3) and the Sun (cos i > 0.2), and a ray toward the Sun misses the
   DSK (SPICE `dskxv`, 3 m lift). Cast shadows are therefore not baked in as dark
   albedo.
4. **Value.** `radiance · r_h² / LS(i, e) / 10^(−0.4 · 0.047 · α)`: Lommel–Seeliger
   disk function and a linear phase law of 0.047 mag/deg (Fornasier et al. 2015,
   A&A 583, A30). This is **relative normalized reflectance, not albedo**. Relief
   finer than the DSK plates (~20 m) keeps the source images' shading, because
   normalization uses plate normals.
5. **Composite** (`composite.py`). Weight `(cos i · cos e)² / gsd²`, faded over
   64 px toward each footprint edge. Per-image gains are balanced on overlaps
   (6 iterations, geometric mean 1). They span 0.69–1.40 and track phase angle
   and season (2014 low-phase frames ≈1.1, 2016 high-phase frames ≈0.75–0.9): the
   simple phase law under-corrects, and some of the change may be real surface
   evolution after perihelion.
6. **Display scale.** The texture stores relative reflectance with its median at
   0.36 linear, sRGB-encoded 8-bit grey: the same brightness the uniform DSK
   colour had. Real 67P geometric albedo is about 0.06. Texels no image covers
   are flat median grey; chart gutters are dilated from neighbours.

Image choice: `survey.py` reads the headers of months M06–M08, M14, M17–M23 by
HTTP range request; `select_images.py` greedily picks 40 images for
resolution-weighted lit coverage, then two `--fill` passes (16 + 12 images) aim
at texels the bake left uncovered, scored on lighting and view angle only. The
three held-out frames in `67p-holdout.txt` were excluded from every pass.

## Registration and shape

- **Render vs physical shape:** none. The texture is drawn on the catalog DSK itself.
- **Archive geometry (SHAP7) vs catalog DSK (SHAP4S)**, line-of-sight range
  difference over 2.9 M front-facing texels of `N20140816T205914548ID50F22`:
  median −0.1 m, interquartile −1.8…+1.1 m, |Δ| median 1.4 m, 90th percentile
  5.0 m. 96.4% agree within 20 m; the rest are occlusions, correctly rejected. No
  scale or frame bias.
- **Held-out frames.** `validate.py` renders the mosaic into each held-out
  frame's own camera and FFT-cross-correlates high-passed render and image:

  | Held-out frame | Pixel scale | Peak offset | Peak correlation | Pixels compared |
  | --- | ---: | ---: | ---: | ---: |
  | `N20140901T071253531ID50F22` | 1.01 m | (−1, 1) px = 1.4 m | 0.263 | 492,071 |
  | `N20150704T183343774ID50F22` | 3.20 m | (−1, 0) px = 3.2 m | 0.407 | 919,627 |
  | `N20160127T182758958ID50F22` | 1.29 m | (0, 0) px = 0.0 m | 0.355 | 605,178 |

  Every peak is within one source pixel of zero offset. Correlation is moderate
  because the real frames keep their own cast shadows and phase brightening.
- **Viewer frames.** The viewer's sub-solar point for 2015-07-04T18:35 in the
  body frame was (−27.45°, 235.2°); the image label says (−27.44°, 235.6°)
  (22 s of clock drift during the check).

## Coverage

84.8% of the surface has image data (`build-stats.json`). The rest is flat
median grey, not invented detail.

| Planetocentric latitude | Share of surface | Covered |
| --- | ---: | ---: |
| −90…−60° | 3.0% | 9.0% |
| −60…−30° | 11.6% | 43.2% |
| −30…0° | 28.5% | 83.1% |
| 0…30° | 33.7% | 97.6% |
| 30…60° | 19.9% | 99.0% |
| 60…90° | 3.3% | 99.2% |

North of the equator 98.2%; south 67.1%. Best available pixel scale per texel:
median 0.94 m, 10th percentile 0.79 m, 90th percentile 5.1 m (the southern fill
comes from 2015 frames at 300–700 km, about 6–8 m per pixel). Remaining gaps are
deep-south terrain that the validated-geometry images in M06–M23 do not show lit,
and concavities hidden from every chosen view.

## Cost

| | |
| --- | --- |
| `basemap.jpg` | 3.47 MB, 4096² grey JPEG q90 |
| `uv-atlas.bin.gz` | 1.46 MB (3.37 MB raw) |
| Extra transfer | ~4.9 MB, beside the 3.5 MB DSK already loaded |
| JPEG decode | 43 ms (`createImageBitmap`, Apple M4 Max, Chrome) |
| GPU memory (estimate, not measured) | the browser uploads grey JPEG as RGBA8: 64 MB + mipmaps ≈ 85–89 MB |
| Frame time | 16.7 ms median / 16.9 ms p95 both with and without the texture: vsync-bound at 60 Hz on this GPU, so no cost is resolvable here |
| Build | ~45 s atlas, ~30 s per image (download 144 MB + project), ~10 s composite; ~2.7 GB peak RSS |

A single static texture is enough at the distances the demo's viewpoints use.
From 40 m (the Philae viewpoints) a 2 m texel is coarse, but at those distances
the art models dominate the view. The obvious reduction, if GPU memory matters
on smaller devices, is a single-channel or KTX2/Basis texture (≈11–22 MB),
which needs no change to the atlas. Mesh LOD or texture streaming are not needed
for this result.

## Reproduce

```sh
scripts/small-body-basemap/build-67p-basemap.sh /path/to/work   # ~10 GB, ~40 min
```

It writes `apps/viewer/test-catalogs/models/67p/{basemap.jpg,uv-atlas.bin.gz,build-stats.json}`.
To check registration: `validate.py WORK/atlas.npz WORK/img_mosaic_rel.npy <held-out .img> out.png`
on the frames in `67p-holdout.txt`. xatlas is pinned (0.0.11): a different
unwrap changes both outputs together, and they must ship as a pair.

## Format: `CLUV` v1

Little-endian: `"CLUV"`, `u32 version = 1`, `u32 nVerts`, `u32 nPlates`, then
`u32 vmap[nVerts]` (atlas vertex → DSK vertex), `u16 uv[2·nVerts]` (0…65535 →
0…1, `v` running down image rows; the texture is uploaded with `flipY = false`),
`u32 index[3·nPlates]` over atlas vertices, in DSK plate order. The renderer
rejects an atlas whose plate count or corners do not match the DSK and draws the
shaded shape instead.

## Not done

- Deep-south coverage (−90…−60°: 9%). A survey of M24–M35 or of images with the
  `…-spc-v2.0.ver` geometry (excluded by the errata) could add some.
- A better photometric model (#206) would shrink the gain spread and the
  remaining brightness steps between seasons.
- No runtime toggle; omit `baseMap`/`uvAtlas` from the catalog for the shape-only
  surface.
- Phobos/Deimos (#356) and other bodies can use the same scripts with their own
  DSK and image source; only `project.py` reads OSIRIS-specific labels.
