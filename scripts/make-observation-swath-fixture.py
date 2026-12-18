#!/usr/bin/env python3
"""Regenerate the small synthetic SPK used by observation-validation-swath.

Run with an interpreter that has spiceypy and numpy installed.
"""
from pathlib import Path

import numpy as np
import spiceypy as spice

CATALOGS = Path(__file__).resolve().parents[1] / "apps/viewer/test-catalogs"
OUT = CATALOGS / "fixtures/observation-validation/swath.bsp"


def write_segment(handle, body, center, name, start, stop, first, last):
    times = np.array([start, stop])
    velocity = (np.array(last) - np.array(first)) / (stop - start)
    states = np.array([[*first, *velocity], [*last, *velocity]])
    spice.spkw09(handle, body, center, "J2000", start, stop, name, 1, 2, states, times)


def main():
    spice.furnsh(str(CATALOGS / "kernels/naif0012.tls"))
    et = lambda clock: spice.str2et(f"2000-01-01T{clock}Z")
    OUT.unlink(missing_ok=True)
    handle = spice.spkopn(str(OUT), "Observation validation swath", 0)
    try:
        start, stop = et("11:50:00"), et("12:20:00")
        write_segment(handle, 301, 0, "Fixed Moon", start, stop, [0, 0, 0], [0, 0, 0])
        sun = [60_000_000, -30_000_000, 130_000_000]
        write_segment(handle, 10, 0, "Fixed light source", start, stop, sun, sun)
        write_segment(handle, -199, 301, "First leg", et("12:00:00"), et("12:02:50"),
                      [-450, 0, 1900], [-60, 0, 1900])
        # The spacecraft state is deliberately missing between the two legs.
        write_segment(handle, -199, 301, "Second leg", et("12:03:20"), et("12:06:30"),
                      [40, 0, 1900], [490, 0, 1900])
    finally:
        spice.spkcls(handle)


if __name__ == "__main__":
    main()
