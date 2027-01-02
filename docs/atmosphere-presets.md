# Atmosphere presets

Where the built-in air settings come from. The numbers are in
[`AtmosphereMesh.ts`](../packages/three/src/AtmosphereMesh.ts). A catalog's `atmosphere`
overrides any of them.

**Only Earth's are from measurements.** Every other preset was tuned by eye.

## Conventions

- **Colour.** Each coefficient has three values, at 680, 550 and 440 nm. The renderer uses
  them directly as linear sRGB red, green and blue, as
  [Hillaire 2020](https://sebh.github.io/publications/egsr2020.pdf) and most real-time skies do.
  It is not a spectral calculation: a sunset can be a little too saturated.
- **Units.** Coefficients are per km at the ground.
- **Coefficient and optical depth.** For air that thins as `exp(-h / H)`, the optical depth
  straight up is `coefficient × H`. So `coefficient = depth / H`. For ozone, a triangle of
  half width `w`, the depth is `coefficient × w`.
- **Asymmetry** `g` is the mean cosine of the scattering angle. `miePhaseAsymmetry` has the
  opposite sign: `-0.709` means `g = 0.709`, forward.
- **Extinction and scattering.** `mieExtinctionCoeff` is all that haze takes out of a ray, and
  `mieCoeff` the part it scatters. Without the first, haze absorbs nothing.

## Earth

Clear air, on land, without clouds.

| Part | Setting | Optical depth straight up (680 / 550 / 440 nm) | Source |
| --- | --- | --- | --- |
| Molecules | 0.0058 / 0.013558 / 0.0331 per km, `H` = 8 km | 0.046 / 0.108 / 0.265 | `1.24062e-3 λ⁻⁴` per km, λ in µm. [Bruneton 2017](https://raw.githubusercontent.com/ebruneton/precomputed_atmospheric_scattering/master/atmosphere/demo/demo.cc) |
| Haze | 0.0533 per km, of which 0.0518 scattered, `H` = 1.2 km, `g` = 0.709 | 0.064, gray | OPAC "continental clean": depth 0.064, single-scattering albedo 0.972, asymmetry 0.709, at 550 nm and 80% humidity. Hess, Koepke & Schult 1998, *Bull. Amer. Meteor. Soc.* 79, 831–844, table 3 |
| Ozone | 0.00065 / 0.001881 / 0.000085 per km at 25 km, falling to 0 at 10 and 40 km | 0.010 / 0.028 / 0.001 | 300 Dobson units and cross sections of 1.209 / 3.5 / 0.1582 × 10⁻²⁵ m². Bruneton 2017 |
| Ground albedo | 0.1 | | Bruneton 2017 |
| Top of the air | 100 km | | Molecules are at 4 millionths of their density there |

Two approximations. Real haze scatters blue slightly more than red; here it is gray. The 1.2 km
scale height is Bruneton's, not OPAC's, which gives its layers separately. The OPAC numbers were
read from search extracts of the paper, not from the paper itself, and need one check against it.

### How much haze

Haze is the one part that varies from day to day.
[NASA](https://svs.gsfc.nasa.gov/30381) calls a depth under 0.1 crystal clear. These come from a
path tracer that shares no code with the renderer, for sunlight of 133.1 klx above the air:

| Haze depth | 0 | 0.03 | 0.05 | **0.064** | 0.1 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Zenith, Sun 60° (kcd/m²) | 1.6 | 2.4 | 3.1 | **3.5** | 4.6 |
| Zenith, Sun 30° | 1.1 | 1.3 | 1.4 | **1.5** | 1.8 |
| Zenith, Sun 14° | 0.80 | 0.89 | 0.99 | **1.0** | 1.1 |
| Zenith against an 18% card, Sun 60° | 0.26 | 0.40 | 0.50 | **0.58** | 0.76 |
| Skylight's share of light on the ground, Sun 60° | 7% | 10% | 12% | **13%** | 16% |
| The same, Sun 14° | 21% | 29% | 32% | **35%** | 43% |
| Red / green 3° above the sunset point, Sun −3° | 2.7 | 2.3 | 2.3 | **2.3** | 2.3 |
| Blue / green there | 0.45 | 0.45 | 0.52 | **0.63** | 0.79 |

More haze makes the noon sky brighter and paler, and gives the Sun a wider glow. The default is
the published clean-land value, not the one that gives the nicest picture. For other air, set
`mieExtinctionCoeff` and `mieCoeff` in the catalog.

### Why dusk used to be gray

The former preset absorbed 0.0027 per km of red in its ozone, about four times what ozone does.
A low Sun's light crosses a lot of ozone, so its orange was removed: red / green 10° above the
sunset point at −3° was 0.8, and is 1.6 with measured ozone. Haze was not the cause.

### A clear-sky fit that was not used

An earlier comparison put a clear zenith at 0.8 of an 18% card. It follows a fit to one-minute
measurements in Bratislava, `zenith = 54.65 × (diffuse / extraterrestrial illuminance) ×
sin(Sun elevation)` kcd/m². The likely origin is work by Kittler and Darula, but the publication
and its sky conditions could not be confirmed. For the same diffuse light it gives 1.5 to 3 times
the traced clear zenith, so it probably includes hazier skies. Nothing is calibrated to it.

### Checked against the path tracer

```sh
npm run build && node scripts/atmosphere-reference.mjs             # --aod 0.1 for other haze
```

Renderer luminance divided by the path tracer's:

| Looking | Sun 60° | 30° | 14° | 3° | 0° | −3° |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Straight up | 1.05 | 1.01 | 0.94 | 0.98 | 1.03 | 1.06 |
| 10° up, sunward | 0.92 | 0.98 | 0.92 | 0.93 | 0.92 | 0.94 |
| 10° up, away | 0.93 | 0.89 | 0.86 | 0.85 | 0.91 | 0.96 |
| 1° up, sunward | 0.82 | 0.94 | 0.97 | 0.90 | 0.79 | 0.66 |
| 1° up, away | 0.89 | 0.84 | 0.78 | 0.74 | 0.77 | 1.05 |
| Skylight on the ground | 0.97 | 0.93 | 0.91 | 0.89 | 0.97 | 0.95 |

The lowest degrees are up to a third too dark. The renderer treats light scattered more than once
as equal in all directions, and haze sends it forward. Without haze the same views are mostly
within 5%, and 21% off at worst. It is a limit of the method, and no coefficient was changed to hide it.

## The other planets

| Body | Origin |
| --- | --- |
| Mars | By eye. Dust dominates; its loading is unchanged until compared with ground and orbit pictures |
| Titan | By eye. An effective haze that keeps the established look from orbit. Its "Rayleigh" part is not molecular |
| Venus | By eye, after removing a red tint |
| Saturn | By eye. A quarter of the former haze, chosen by comparing pictures from the same camera so that the bands stay visible |
| Jupiter, Uranus, Neptune, Pluto, Triton | By eye, no source recorded |

Their colours and sky brightness are illustrations. Do not read an optical depth from them.
