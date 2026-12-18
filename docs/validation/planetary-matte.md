# Matte planetary surfaces

![Gale above Jezero. Stock Three.js specular on the left and the matte surface on the right.](planetary-matte.jpg)

At the reported Gale permalink and a low view of Wright Brothers Field at Jezero, Chrome drew the Mars cube terrain. The Gale frame contained neither the fallback globe nor the local Dingo Gap reconstruction. The terrain used its cube-mesh normals and the configured orbital imagery stacks. Gale used Viking, Gale CTX and Curiosity HiRISE. Jezero used Viking, global CTX, Jezero CTX and Jezero HiRISE. Both catalogs declare the imagery as legacy `unknown`, which uses the existing relighting path. [Gale product and registration notes](curiosity-gale/source-registration.md) · [Jezero product notes](ingenuity-jezero/)

The browser comparison holds the pose, epoch, exposure and imagery stack fixed. Restoring only Three.js's standard specular term brings back the broad silver highlight in the Gale screenshot. Removing aerial perspective independently changes the long sightlines at Gale and has a smaller effect at Jezero. It leaves the matte terrain free of the silver highlight. Peak and mean values below are absolute red-channel differences in 8-bit image levels, including sky pixels.

| Ground view | Specular peak / mean | Frame changed by ≥3 levels | Mean with aerial perspective removed |
| --- | ---: | ---: | ---: |
| Gale, reported pose at ET 445536684.858101 | 49 / 6.13 | 46.4% | 3.57 |
| Gale, camera rotated 0.2 rad at fixed Sun | 49 / 6.34 | 46.4% | 3.67 |
| Jezero, 60 m above the target and 200 m south | 27 / 5.12 | 78.1% | 0.70 |
| Jezero, camera rotated 0.2 rad at fixed Sun | 27 / 5.25 | 78.7% | 0.69 |

The Gale sweep drew the static matte globe at 25,000 km Mars-center range and returned to matte streamed terrain with zero uncovered base imagery blocks. On an Apple M4 Max with Chrome ANGLE Metal, nine-frame GPU medians for standard → matte were 3.83 → 1.88 ms for the reported pose, 4.53 → 4.53 ms for the rotated Gale pose, and 3.22 → 3.37 ms at Jezero. These are whole-frame timings from one run. The spread between poses and sampling order limit conclusions about the material's isolated GPU cost.

Six rendered triangle samples at each primary pose had slopes up to 21° from the local ellipsoid normal at Gale and 5° at Jezero. At those sampled points the interpolated shading normals were within 2.3° and 1.3° of their triangle normals respectively. Broad, shallow relief remains where those source surfaces are flat. A normal map derived from a finer, co-registered DEM could recover sub-triangle slopes that the source actually resolves. The 1 m Gale mosaic grid spacing alone gives no guarantee of that detail at Dingo Gap. [Gale DEM window and source limits](curiosity-gale/source-registration.md)

The matte policy defaults to the Mars and Moon globes, existing lunar terrain with a recognized Moon frame, and Mars cube, quantized-mesh and ellipsoid-imagery terrain. Select `surfaceMaterial: "standard"` or `"matte"` on a catalog's Globe geometry and its `terrain` separately when the surface calls for an override. DSK plate geometry supplies shape and normals alone. Those generated materials retain their existing response pending surface-specific reflectance evidence. Site reconstructions and vehicle models use their own material paths. The matte hook acts before imagery compositing, shadows and aerial perspective.

The WebGL camera sweep measured equal matte radiance at both angles and a measurable change with standard specular. A fixed-camera Sun sweep changed the matte reflectance patch from 0.038 to 0.075 linear red as the slope became more directly illuminated. Its baked counterpart remained at 0.120. The Copernicus browser test passed the fixed-Sun comparisons and Flood invariance. The Shackleton captures exercised Original, Simulated, Flood, terrain shadows and the vehicle Sun filter. The MoonFall runner stopped at its orbital High/Off equality assertion on both this branch and the main renderer modules with the same 0.89% pixel difference. The two frames used different imagery levels, and each frame matched its counterpart on main pixel for pixel. [Lunar lighting checks](../lunar-imagery-lighting.md)

Curiosity Mastcam photographs show where slopes, rocks and loose material dominate the ground. The Apollo 17 boulder photograph provides a separate example of low-angle surface relief under direct Sun. They are qualitative references taken from different poses and under different lighting. [Curiosity Mastcam at Dingo Gap](https://science.nasa.gov/resource/curiosity-mars-rover-approaches-dingo-gap-mastcam-view/) · [Apollo 17 surface photograph](https://nssdc.gsfc.nasa.gov/imgcat/html/object_page/a17_h_146_22294.html)

Run the browser comparison from the repository root. It keeps the two ground A/B pairs and writes pose, draw-path, normal and timing measurements to the output directory.

```sh
npm --prefix apps/viewer run dev -- --host 127.0.0.1 --port 5296
node scripts/test-planetary-matte.mjs http://127.0.0.1:5296 /tmp/planetary-matte
npm run test:illumination:webgl
npm run test:terrain-shadow:webgl
```
