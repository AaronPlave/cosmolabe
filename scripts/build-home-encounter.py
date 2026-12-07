#!/usr/bin/env python3
"""Sample the predicted Europa Clipper homepage flyby offline.

Run scripts/fetch-europa-clipper-kernels.sh and install spiceypy, numpy and
Pillow before rebuilding. See docs/home-encounter.md for the source and recipe.
"""

import argparse
import hashlib
import json
import math
from pathlib import Path

import numpy as np
import spiceypy as spice

ROOT = Path(__file__).resolve().parents[1]
VIEWER = ROOT / "apps/viewer"
KERNELS = VIEWER / "test-catalogs/kernels"
OUT = VIEWER / "public/hero"
NAIF = "https://naif.jpl.nasa.gov/pub/naif"
TRAJECTORY = "ref_trj_241014_340903_21F31_MEGA_L241014_A300411_LP05_V7_scpse.bsp"
SOURCES = (
    ("naif0012.tls", f"{NAIF}/generic_kernels/lsk/naif0012.tls", "25a2fff30b0dedb4d76c06727b1895b1"),
    ("europa-clipper/ref_trj_scpse.bsp", f"{NAIF}/EUROPACLIPPER/kernels/spk/{TRAJECTORY}", "6227c6366cedf74c4f91088c370d9379"),
)

# NAIF target, centre, sampling interval (s), texture width.
BODIES = {
    "Jupiter": (599, 10, 60, 1024),
    "Europa Clipper": (-159, 599, 5, None),
    "Europa": (502, 599, 60, 2048),
    "Io": (501, 599, 60, 256),
    "Ganymede": (503, 599, 60, 256),
    "Callisto": (504, 599, 60, 256),
}


def state(body, center, et):
    return spice.spkez(body, et, "ECLIPJ2000", "NONE", center)[0]


def interpolation_error(rows, target, center):
    """Check the rounded samples used by the viewer at every quarter interval."""
    worst = 0.0
    for a, b in zip(rows, rows[1:]):
        dt = b[0] - a[0]
        p0, v0, p1, v1 = (np.array(part) for part in (a[1:4], a[4:], b[1:4], b[4:]))
        for t in (0.25, 0.5, 0.75):
            p = ((2*t**3 - 3*t**2 + 1)*p0 + (t**3 - 2*t**2 + t)*dt*v0
                 + (-2*t**3 + 3*t**2)*p1 + (t**3 - t**2)*dt*v1)
            worst = max(worst, float(np.linalg.norm(p - state(target, center, a[0] + t*dt)[:3])))
    return worst


def texture(name, width):
    return f"{name.lower()}-{width}.jpg"


def write_textures():
    from PIL import Image

    source = VIEWER / "test-catalogs/textures"
    for name, (_, _, _, width) in BODIES.items():
        if width is None:
            continue
        extension = "jpg" if name == "Jupiter" else "dds"
        with Image.open(source / f"{name.lower()}.{extension}") as original:
            image = original.convert("RGB").resize((width, width // 2), Image.Resampling.LANCZOS)
            image.save(OUT / texture(name, width), quality=82, optimize=True, progressive=True)


def apparent(et):
    observer = state(-159, 599, et)[:3]
    europa = state(502, 599, et)[:3] - observer
    jupiter = -observer
    return {
        "Europa": {
            "rangeKm": round(float(np.linalg.norm(europa)), 3),
            "radiusDeg": round(math.degrees(math.asin(1560.8 / np.linalg.norm(europa))), 4),
        },
        "Jupiter": {"rangeKm": round(float(np.linalg.norm(jupiter)), 3)},
        "separationDeg": round(math.degrees(spice.vsep(europa, jupiter)), 4),
    }


def build():
    sources = []
    for filename, url, expected in SOURCES:
        path = KERNELS / filename
        with path.open("rb") as file:
            digest = hashlib.file_digest(file, "md5").hexdigest()
        if digest != expected:
            raise SystemExit(f"{path}: MD5 {digest} != {expected}")
        spice.furnsh(str(path))
        sources.append({"name": url.rsplit("/", 1)[1], "url": url, "md5": digest})

    recipe = json.loads((ROOT / "docs/readme-video.json").read_text())
    # Start as Jupiter becomes visible at Europa's limb, then continue the approach geometry
    # past the end of the README sequence's 240-second simulation window.
    start = round(recipe["flybyWindow"][0] + 180, 6)
    end = start + 160
    opening = recipe["openingCamera"]
    look = -np.array(opening["position"])
    look /= np.linalg.norm(look)
    up = np.array(opening["up"])
    roll = math.radians(192)
    up = up * math.cos(roll) + np.cross(look, up) * math.sin(roll)

    bodies, errors = {}, {}
    for name, (target, center, step, width) in BODIES.items():
        # Pad the play window so both endpoints use interpolation.
        count = math.ceil((end - start + 10) / step)
        rows = [
            [round(float(et), 6), *np.round(state(target, center, et)[:3], 5).tolist(),
             *np.round(state(target, center, et)[3:], 8).tolist()]
            for et in np.linspace(start - 5, end + 5, count + 1)
        ]
        errors[name] = round(interpolation_error(rows, target, center), 7)
        bodies[name] = {"center": "Sun" if center == 10 else "Jupiter", "samples": rows}
        if width is not None:
            bodies[name]["texture"] = texture(name, width)
    return {
        "source": {"kind": "predicted", "kernels": sources},
        "frame": "EclipticJ2000",
        "units": "km, km/s, TDB seconds past J2000",
        "corrections": "geometric (no light time or aberration)",
        "window": {"start": start, "end": end, "startUtc": spice.et2utc(start, "ISOC", 3),
                   "endUtc": spice.et2utc(end, "ISOC", 3)},
        "geometry": {"start": apparent(start), "end": apparent(end)},
        "interpolation": {"maxErrorStoredKm": max(errors.values()), "maxErrorKmByBody": errors},
        "shot": {"direction": look.tolist(), "up": up.tolist(), "fovDeg": 55,
                 "rate": 20, "posterEt": start},
        "bodies": bodies,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--textures", action="store_true", help="also resize the catalog maps")
    parser.add_argument("--out", type=Path, default=OUT / "encounter.json")
    args = parser.parse_args()
    encounter = build()
    args.out.write_text(json.dumps(encounter, separators=(",", ":")) + "\n")
    if args.textures:
        write_textures()
    print(json.dumps({key: encounter[key] for key in ("window", "geometry", "interpolation")}, indent=2))


if __name__ == "__main__":
    main()
