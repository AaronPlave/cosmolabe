#!/usr/bin/env python3
"""
Build the home screen's flyby backdrop asset (issue #421): a short, sampled
ephemeris of one real Cassini encounter, cut from reconstructed SPICE kernels.

  apps/viewer/public/hero/encounter.json

The home screen (apps/viewer/src/lib/hero.ts) renders it with the ordinary
renderer and the ordinary `InterpolatedStates` trajectory (cubic Hermite on
position + velocity), so the page needs no SPICE, WASM or kernels to show it.

Every state is geometric (no light-time or aberration correction), in
ECLIPJ2000 (the viewer's world frame), km and km/s, at TDB seconds past J2000:
Saturn about the Sun, everything else about Saturn. The asset records the
kernels, the coverage, and the largest position error and apparent-angle error
of the interpolation, measured against SPICE at every interval midpoint (and
quarter points) of the window.

Also used to survey candidates (see docs/home-encounter.md):

  python3 scripts/build-home-encounter.py --survey

Rebuild:

  python3 -m venv .venv && .venv/bin/pip install spiceypy numpy
  .venv/bin/python scripts/build-home-encounter.py [--encounter dione-2015]

Kernels are downloaded from NAIF into kernels/home-encounter/ (ignored by Git)
and checked against the MD5 sums recorded here.
"""

import argparse
import hashlib
import json
import math
import os
import sys
import urllib.request

import numpy as np
import spiceypy as sp

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
KDIR = os.path.join(ROOT, "kernels", "home-encounter")
OUT = os.path.join(ROOT, "apps", "viewer", "public", "hero", "encounter.json")
NAIF = "https://naif.jpl.nasa.gov/pub/naif"

GENERIC = {
    "naif0012.tls": f"{NAIF}/generic_kernels/lsk/naif0012.tls",
    "pck00011.tpc": f"{NAIF}/generic_kernels/pck/pck00011.tpc",
}

# Mean radii (km) from pck00011, for apparent sizes in the survey and checks.
RADII = {
    "SATURN": 60268.0, "MIMAS": 198.2, "ENCELADUS": 252.1, "TETHYS": 531.0,
    "DIONE": 561.4, "RHEA": 763.5, "TITAN": 2575.0, "HYPERION": 135.0, "IAPETUS": 734.5,
}
MOONS = ["MIMAS", "ENCELADUS", "TETHYS", "DIONE", "RHEA", "TITAN", "HYPERION", "IAPETUS"]

# The surveyed encounters (closest approaches from the reconstructed SPKs).
# `window` is the stretch the backdrop plays, in seconds from closest approach.
ENCOUNTERS = {
    "dione-2015": {
        "title": "Cassini · Dione flyby · 17 August 2015",
        "target": "DIONE",
        "spk": "151102R_SCPSE_15222_15261.bsp",
        "spk_md5": "e5693a5bd3a562c4e54ff3ad5b0728c6",
        "ca": "2015-08-17T18:33:52",
        "window": [-62 * 60, -8 * 60],
        "shot": {"yawDeg": 0, "pitchDeg": -10, "rollDeg": 18, "fovDeg": 50, "rate": 80, "poster": -9 * 60},
    },
    "dione-2005": {
        "title": "Cassini · Dione flyby · 2005",
        "target": "DIONE",
        "spk": "051114R_SCPSE_05275_05293.bsp",
        "spk_md5": "f530947fdbff1f0f013ef645fd802e28",
        "ca": "2005-10-11T17:51:56",
        "window": [-40 * 60, -4 * 60],
        "shot": {"yawDeg": 0, "pitchDeg": 0, "rollDeg": 0, "fovDeg": 45, "rate": 60, "poster": -8 * 60},
    },
    "dione-2011": {
        "title": "Cassini · Dione flyby · 2011",
        "target": "DIONE",
        "spk": "120119R_SCPSE_11337_11357.bsp",
        "spk_md5": "30e6e8d271d8974e7635298432082f33",
        "ca": "2011-12-12T09:38:54",
        "window": [5 * 60, 40 * 60],
        "shot": {"yawDeg": 0, "pitchDeg": 0, "rollDeg": 0, "fovDeg": 45, "rate": 60, "poster": 8 * 60},
    },
    "rhea-2005": {
        "title": "Cassini · Rhea flyby · 2005",
        "target": "RHEA",
        "spk": "060111R_SCPSE_05320_05348.bsp",
        "spk_md5": "e2191a5404d6042d6000d13f54a2c93c",
        "ca": "2005-11-26T22:37:56",
        "window": [-40 * 60, -5 * 60],
        "shot": {"yawDeg": 0, "pitchDeg": 0, "rollDeg": 0, "fovDeg": 45, "rate": 60, "poster": -9 * 60},
    },
}

# Sample spacing (s): the spacecraft moves fastest relative to the scene, so it
# is sampled most densely; Saturn's heliocentric path is nearly a straight line.
STEP = {"CASSINI": 30.0, "MOON": 120.0, "SATURN": 600.0}
# Moons are left out if they never reach this apparent radius in the window
# (about half a pixel at a 45° field on a 1440-pixel-wide screen), or are never
# within FIELD_DEG of Saturn, so never in the frame. Hyperion is always left
# out: the renderer would draw it as a sphere, and it is never above a pixel.
MIN_APPARENT_RADIUS_DEG = 0.015
FIELD_DEG = 60.0

# Texture maps (equirectangular JPEGs) cut from the viewer's own library maps
# (Cosmographia's, apps/viewer/test-catalogs/textures/*.dds, via Git LFS), at
# the size each moon needs on screen: the flyby target at 2048 px, the rest small.
TEXTURE_SRC = os.path.join(ROOT, "apps", "viewer", "test-catalogs", "textures")
TEXTURE_OUT = os.path.join(ROOT, "apps", "viewer", "public", "hero")
TARGET_TEXTURE_WIDTH = 2048
TEXTURE_WIDTH = {"MIMAS": 256, "ENCELADUS": 256, "TETHYS": 512, "DIONE": 512, "RHEA": 256, "TITAN": 256, "IAPETUS": 256}


def fetch(name, url, md5=None):
    os.makedirs(KDIR, exist_ok=True)
    path = os.path.join(KDIR, name)
    if not os.path.exists(path):
        print(f"fetch {url}", file=sys.stderr)
        urllib.request.urlretrieve(url, path + ".part")
        os.replace(path + ".part", path)
    digest = hashlib.md5(open(path, "rb").read()).hexdigest()
    if md5 and digest != md5:
        raise SystemExit(f"{name}: md5 {digest} != {md5}")
    return path, digest


def state(target, et, center):
    s, _ = sp.spkezr(target, et, "ECLIPJ2000", "NONE", center)
    return np.array(s)


def angle(a, b):
    return math.degrees(sp.vsep(a, b))


def hermite(t0, s0, t1, s1, t):
    dt = t1 - t0
    u = (t - t0) / dt
    h00 = 2 * u**3 - 3 * u**2 + 1
    h10 = u**3 - 2 * u**2 + u
    h01 = -2 * u**3 + 3 * u**2
    h11 = u**3 - u**2
    return h00 * s0[:3] + h10 * dt * s0[3:] + h01 * s1[:3] + h11 * dt * s1[3:]


def samples(target, center, t0, t1, step):
    n = max(1, math.ceil((t1 - t0) / step))
    ets = [t0 + (t1 - t0) * i / n for i in range(n + 1)]
    return ets, [state(target, et, center) for et in ets]


def check(target, center, ets, states, observer_of):
    """Largest interpolation error in km, and as an angle (deg) seen from the
    spacecraft, at the quarter, half and three-quarter points of every interval."""
    worst_km, worst_deg = 0.0, 0.0
    for i in range(len(ets) - 1):
        for f in (0.25, 0.5, 0.75):
            et = ets[i] + f * (ets[i + 1] - ets[i])
            truth = state(target, et, center)[:3]
            got = hermite(ets[i], states[i], ets[i + 1], states[i + 1], et)
            err = float(np.linalg.norm(got - truth))
            worst_km = max(worst_km, err)
            rng = float(np.linalg.norm(observer_of(target, center, et, truth)))
            if rng > 0:
                worst_deg = max(worst_deg, math.degrees(err / rng))
    return worst_km, worst_deg


def survey(kdir):
    """Print the geometry of each candidate's window: apparent radii, separation,
    phase angles, ring-plane elevations of the spacecraft and the Sun."""
    for key, enc in ENCOUNTERS.items():
        fetch(enc["spk"], f"{NAIF}/CASSINI/kernels/spk/{enc['spk']}")
        sp.furnsh(os.path.join(KDIR, enc["spk"]))
        ca = sp.str2et(enc["ca"])
        tgt = enc["target"]
        print(f"\n{key}: {enc['title']}  CA {enc['ca']}  window {enc['window'][0]/60:+.1f}..{enc['window'][1]/60:+.1f} min")
        print("   t(min)  moonR  satR   sep  occ  moonPh satPh  scRingEl sunRingEl  moonRate(deg/min)")
        lo, hi = enc["window"]
        for dt in np.linspace(lo, hi, 9):
            et = ca + dt
            m = state(tgt, et, "CASSINI")[:3]
            m2 = state(tgt, et + 60, "CASSINI")[:3]
            s = state("SATURN", et, "CASSINI")[:3]
            pole = sp.pxform("IAU_SATURN", "ECLIPJ2000", et)[:, 2].copy()
            sun_s = state("SUN", et, "SATURN")[:3]
            sun_m = state("SUN", et, tgt)[:3]
            mr = math.degrees(math.asin(min(1, RADII[tgt] / np.linalg.norm(m))))
            sr = math.degrees(math.asin(RADII["SATURN"] / np.linalg.norm(s)))
            sep = angle(m, s)
            print(f"  {dt/60:+7.1f} {mr:6.2f} {sr:5.2f} {sep:6.1f}  {'yes' if sep < mr + sr else ' - '}  "
                  f"{angle(sun_m, -m):6.1f} {angle(sun_s, -s):5.1f}  {90-angle(-s, pole):+7.1f} {90-angle(sun_s, pole):+8.1f}"
                  f"   {angle(m, m2):6.2f}")
        sp.unload(os.path.join(KDIR, enc["spk"]))


def build(key):
    enc = ENCOUNTERS[key]
    spk_path, spk_md5 = fetch(enc["spk"], f"{NAIF}/CASSINI/kernels/spk/{enc['spk']}", enc["spk_md5"])
    sp.furnsh(spk_path)
    ca = sp.str2et(enc["ca"])
    # Refine closest approach to the second.
    tgt = enc["target"]
    lo, hi = ca - 600, ca + 600
    for _ in range(60):
        a, b = lo + (hi - lo) / 3, hi - (hi - lo) / 3
        if np.linalg.norm(state(tgt, a, "CASSINI")[:3]) < np.linalg.norm(state(tgt, b, "CASSINI")[:3]):
            hi = b
        else:
            lo = a
    ca = (lo + hi) / 2
    t0, t1 = ca + enc["window"][0], ca + enc["window"][1]
    # A little margin either side, so the endpoints are interpolated, not held.
    t0m, t1m = t0 - STEP["CASSINI"], t1 + STEP["CASSINI"]

    def observer_of(target, center, et, pos):
        # Position of the sampled body relative to the spacecraft.
        if target == "CASSINI":
            return state(center, et, "CASSINI")[:3] * -1  # range to the centre body
        sc = state("CASSINI", et, center)[:3]
        return pos - sc

    def observer_of_saturn(target, center, et, pos):
        return pos - state("CASSINI", et, "SUN")[:3]

    bodies = {}
    errors = {}

    def add(name, target, center, step, obs):
        ets, states = samples(target, center, t0m, t1m, step)
        km, deg = check(target, center, ets, states, obs)
        errors[name] = {"maxKm": round(km, 7), "maxArcsec": round(deg * 3600, 5)}
        bodies[name] = {
            "center": center.capitalize() if center != "SUN" else "Sun",
            "naif": sp.bods2c(target),
            "samples": [[round(et, 3)] + [round(float(v), 4) for v in s[:3]] + [round(float(v), 7) for v in s[3:]]
                        for et, s in zip(ets, states)],
        }

    add("Saturn", "SATURN", "SUN", STEP["SATURN"], observer_of_saturn)
    add("Cassini", "CASSINI", "SATURN", STEP["CASSINI"], observer_of)
    omitted = {}
    textures = {}
    for moon in MOONS:
        biggest, nearest = 0.0, 180.0
        for et in np.linspace(t0, t1, 41):
            v = state(moon, et, "CASSINI")[:3]
            biggest = max(biggest, math.degrees(math.asin(min(1, RADII[moon] / np.linalg.norm(v)))))
            nearest = min(nearest, angle(v, state("SATURN", et, "CASSINI")[:3]))
        why = ("no globe shape" if moon == "HYPERION" else
               f"under {MIN_APPARENT_RADIUS_DEG} deg radius" if biggest < MIN_APPARENT_RADIUS_DEG else
               f"over {FIELD_DEG:g} deg from Saturn" if nearest > FIELD_DEG and moon != tgt else None)
        if why:
            omitted[moon.capitalize()] = {"maxRadiusDeg": round(biggest, 4), "minSaturnSeparationDeg": round(nearest, 1), "reason": why}
            continue
        add(moon.capitalize(), moon, "SATURN", STEP["MOON"], observer_of)
        width = TARGET_TEXTURE_WIDTH if moon == tgt else TEXTURE_WIDTH[moon]
        textures[moon.capitalize()] = f"{moon.lower()}-{width}.jpg"
        bodies[moon.capitalize()]["texture"] = textures[moon.capitalize()]

    # Rounding the stored values to 0.1 m and 0.1 mm/s adds a further error
    # well below the interpolation error; re-check the stored values directly.
    worst = 0.0
    for name, b in bodies.items():
        target = name.upper()
        center = "SUN" if b["center"] == "Sun" else "SATURN"
        recs = b["samples"]
        for i in range(len(recs) - 1):
            r0, r1 = np.array(recs[i][1:]), np.array(recs[i + 1][1:])
            et = (recs[i][0] + recs[i + 1][0]) / 2
            got = hermite(recs[i][0], r0, recs[i + 1][0], r1, et)
            worst = max(worst, float(np.linalg.norm(got - state(target, et, center)[:3])))

    # Apparent geometry at the window's ends, for the record and the tests.
    def apparent(et):
        out = {}
        for name in ["Saturn", tgt.capitalize()]:
            v = state(name.upper(), et, "CASSINI")[:3]
            out[name] = {"rangeKm": round(float(np.linalg.norm(v)), 1),
                         "radiusDeg": round(math.degrees(math.asin(RADII[name.upper()] / np.linalg.norm(v))), 3)}
        out["separationDeg"] = round(angle(state("SATURN", et, "CASSINI")[:3], state(tgt, et, "CASSINI")[:3]), 3)
        out["targetPhaseDeg"] = round(angle(state("SUN", et, tgt)[:3], state("CASSINI", et, tgt)[:3]), 2)
        return out

    lsk_path, lsk_md5 = fetch("naif0012.tls", GENERIC["naif0012.tls"])
    asset = {
        "title": enc["title"],
        "target": tgt.capitalize(),
        "frame": "EclipticJ2000",
        "units": "km, km/s, TDB seconds past J2000",
        "corrections": "geometric (no light time or aberration)",
        "closestApproach": {"et": round(ca, 3), "utc": sp.et2utc(ca, "ISOC", 3),
                            "altitudeKm": round(float(np.linalg.norm(state(tgt, ca, "CASSINI")[:3])) - RADII[tgt], 1)},
        "window": {"start": round(t0, 3), "end": round(t1, 3),
                   "startUtc": sp.et2utc(t0, "ISOC", 0), "endUtc": sp.et2utc(t1, "ISOC", 0)},
        "geometry": {"start": apparent(t0), "end": apparent(t1)},
        "source": {
            "kind": "reconstructed",
            "kernels": [
                {"name": enc["spk"], "md5": spk_md5, "url": f"{NAIF}/CASSINI/kernels/spk/{enc['spk']}"},
                {"name": "naif0012.tls", "md5": lsk_md5, "url": GENERIC["naif0012.tls"]},
            ],
            "generator": "scripts/build-home-encounter.py",
        },
        "interpolation": {"method": "cubic Hermite (position + velocity)", "stepSeconds": STEP,
                          "maxErrorStoredKm": round(worst, 6), "maxError": errors},
        "omitted": omitted,
        "shot": {k: v for k, v in enc["shot"].items() if k != "poster"} | {"posterEt": round(ca + enc["shot"]["poster"], 3)},
        "bodies": bodies,
    }
    sp.unload(spk_path)
    return asset


def build_textures(textures):
    """Equirectangular JPEGs from the library's DDS maps (same orientation as
    the library's, which the renderer already maps correctly)."""
    from PIL import Image
    for name in textures:
        moon, width = name[:-4].rsplit("-", 1)
        out = os.path.join(TEXTURE_OUT, name)
        src = Image.open(os.path.join(TEXTURE_SRC, f"{moon}.dds")).convert("RGB")
        src.resize((int(width), int(width) // 2), Image.LANCZOS).save(out, quality=80 if int(width) >= 1024 else 88, optimize=True, progressive=True)
        print(f"wrote {out} ({os.path.getsize(out)} bytes)")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--encounter", default="dione-2015", choices=sorted(ENCOUNTERS))
    ap.add_argument("--survey", action="store_true")
    ap.add_argument("--out", default=OUT)
    ap.add_argument("--textures", action="store_true", help="also (re)write the moons' texture maps")
    args = ap.parse_args()
    for name, url in GENERIC.items():
        sp.furnsh(fetch(name, url)[0])
    if args.survey:
        survey(KDIR)
        return
    asset = build(args.encounter)
    with open(args.out, "w") as f:
        json.dump(asset, f, separators=(",", ":"))
        f.write("\n")
    print(json.dumps({k: asset[k] for k in ("title", "closestApproach", "window", "geometry", "interpolation", "omitted")}, indent=1))
    print(f"wrote {args.out} ({os.path.getsize(args.out)} bytes)")
    if args.textures:
        build_textures([b["texture"] for b in asset["bodies"].values() if "texture" in b])


if __name__ == "__main__":
    main()
