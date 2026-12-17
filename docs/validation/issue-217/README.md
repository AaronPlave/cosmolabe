# Point Probe target geometry (#217, phase 1)

Captured from `test-catalogs/lro-moon` at 2025-01-15 00:00:00 UTC (DE440s,
`MOON_ME_DE421`, LRO reconstructed SPK) with the viewer dev server.

- `shackleton-Sun.jpg`: Shackleton rim (89.67° S, 129.78° E) → Sun: center
  elevation, azimuth, range, local solar time and hour angle.
- `shackleton-LRO.jpg`: the same point → LRO, below the reference horizon.
- `equator-details.jpg`: lunar equator (0°, 23.47° E) → Earth, with the drawn
  direction and the Details provenance (local up, orientation source,
  correction, light time, angular radius).

Screenshots illustrate the UI only. Numerical agreement is established by
`packages/core/src/__tests__/surface-target-spice.test.ts`.
