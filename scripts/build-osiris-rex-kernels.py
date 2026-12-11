#!/usr/bin/env python3
"""Build the compact OSIRIS-REx viewer kernels from pinned NAIF products.

Run with SpiceyPy and NumPy installed. The source cache may be outside the repo.
The viewer uses J2000 geometric states and the archived spacecraft clock.
"""
import argparse
import gzip
import hashlib
import json
from pathlib import Path
import shutil
import urllib.request

import numpy as np
import spiceypy as spice
from spiceypy.utils.exceptions import NotFoundError, SpiceSPKINSUFFDATA

from osiris_rex_ck import coverage_et, validate_bus, write_bus, write_exact_bus

ROOT = Path(__file__).resolve().parents[1]
CATALOG = ROOT / "apps/viewer/test-catalogs"
OUTPUT = CATALOG / "kernels/osiris-rex"
SOURCES = Path(__file__).with_name("osiris-rex-kernels.json")
NAIF = "https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/"
TARGET = -64
J2000 = 1
BENNU = 2101955
TAG_START = "2020-10-20T17:20:00"


def fetch(cache, path, sha256):
    dest = cache / Path(path).name
    if not dest.exists():
        with urllib.request.urlopen(NAIF + path, timeout=180) as response, dest.with_suffix(".part").open("wb") as output:
            shutil.copyfileobj(response, output)
        dest.with_suffix(".part").replace(dest)
    if hashlib.file_digest(dest.open("rb"), "sha256").hexdigest() != sha256:
        raise ValueError(f"Checksum mismatch for {dest}")
    return dest


def segments(path, target):
    handle = spice.dafopr(str(path))
    try:
        spice.dafbfs(handle)
        while spice.daffna():
            epochs, ids = spice.dafus(spice.dafgs(), 2, 6)
            if ids[0] == target:
                yield tuple(epochs)
    finally:
        spice.dafcls(handle)


def hermite_error(a, b, h, fraction, actual):
    t = fraction
    position = ((1 + 2*t)*(1-t)**2*a[:3] + t*(1-t)**2*h*a[3:]
                + t*t*(3-2*t)*b[:3] + t*t*(t-1)*h*b[3:])
    velocity = ((6*t*(1-t)/h)*(b[:3]-a[:3]) + (1-t)*(1-3*t)*a[3:] + t*(3*t-2)*b[3:])
    return np.linalg.norm(actual[:3]-position), np.linalg.norm(actual[3:]-velocity)


def sample_states(begin, end, center, max_step, position_tol, speed_tol):
    def truth(epoch):
        return spice.spkgeo(TARGET, epoch, "J2000", center)[0]

    probes = (0.125, 0.25, 0.5, 0.75, 0.875)
    epochs, states = [begin], [truth(begin)]
    maximum = np.zeros(2)

    def append_interval(start, stop, left, right):
        h = stop - start
        errors = [hermite_error(left, right, h, f, truth(start + f*h)) for f in probes]
        error = np.max(errors, axis=0)
        if error[0] <= position_tol and error[1] <= speed_tol:
            maximum[:] = np.maximum(maximum, error)
            epochs.append(stop)
            states.append(right)
        elif h > 0.01:
            middle = start + h/2
            value = truth(middle)
            append_interval(start, middle, left, value)
            append_interval(middle, stop, value, right)
        else:
            raise ValueError(f"Cannot approximate SPK at {spice.et2utc(start, 'ISOC', 6)}: {error}")

    for stop in np.linspace(begin, end, int(np.ceil((end-begin)/max_step))+1)[1:]:
        append_interval(epochs[-1], stop, states[-1], truth(stop))
    return np.array(epochs), np.array(states), maximum


def source_segment(epoch):
    try:
        _, descriptor, _ = spice.spksfs(TARGET, epoch, 41)
        return descriptor.tobytes()
    except NotFoundError:
        return None


def orbit_recipe(spec, paths):
    return [(paths[name], spice.str2et(start), spice.str2et(end), center)
            for name, start, end, center in spec["orbit"]]


def orbit_edges(source, start, end, tag_start):
    edges = {start, end, *(t for span in segments(source, TARGET) for t in span if start < t < end)}
    if "od294" in source.name and start < tag_start < end:
        edges.add(tag_start)
    return sorted(edges)


def boundary_owner(edge):
    """Assign the exact epoch to the interval whose winning source segment owns it."""
    exact = source_segment(edge)
    if exact is None:
        return None
    if exact == source_segment(np.nextafter(edge, np.inf)):
        return "right"
    if exact == source_segment(np.nextafter(edge, -np.inf)):
        return "left"
    raise ValueError(f"Source segment covers an isolated epoch at ET {edge}")


def tolerance(center):
    return (0.0005, 0.00015) if center == BENNU else (0.01, 0.0005)


def verify_spk(path, recipe, tag_start):
    edges = set()
    probes = set()
    for source, start, end, _ in recipe:
        boundaries = orbit_edges(source, start, end, tag_start)
        edges.update(boundaries)
        for begin, stop in zip(boundaries, boundaries[1:]):
            # Independent epochs away from the adaptive sampler's fit probes.
            probes.update(begin + f * (stop - begin) for f in np.linspace(0.017, 0.983, 127))
    for edge in edges:
        probes.update((edge - 0.001, np.nextafter(edge, -np.inf), edge,
                       np.nextafter(edge, np.inf), edge + 0.001))

    # Recipe precedence is resolved independently of the written segment bounds.
    groups = [[] for _ in recipe]
    uncovered = []
    for epoch in sorted(probes):
        winner = next((i for i in reversed(range(len(recipe))) if recipe[i][1] <= epoch <= recipe[i][2]), None)
        if winner is None:
            uncovered.append(epoch)
        else:
            groups[winner].append(epoch)
    expected = []
    for (source, _, _, center), epochs in zip(recipe, groups):
        spice.furnsh(str(source))
        try:
            for epoch in epochs:
                try:
                    expected.append((epoch, center, spice.spkgeo(TARGET, epoch, "J2000", center)[0]))
                except SpiceSPKINSUFFDATA:
                    uncovered.append(epoch)
        finally:
            spice.unload(str(source))

    spice.furnsh(str(path))
    try:
        maximum = np.zeros(2)
        for epoch, center, state in expected:
            delta = spice.spkgeo(TARGET, epoch, "J2000", center)[0] - state
            error = np.array([np.linalg.norm(delta[:3]), np.linalg.norm(delta[3:])])
            # Allow floating-point roundoff in the written Type 13 evaluation.
            if np.any(error > np.array(tolerance(center)) * 1.01):
                raise ValueError(f"Written SPK differs at ET {epoch}: {error} km and km/s")
            maximum = np.maximum(maximum, error)
        for epoch in uncovered:
            if source_segment(epoch) is not None:
                raise ValueError(f"Unexpected compact SPK coverage at ET {epoch}")
    finally:
        spice.unload(str(path))
    print(f"Re-furnished SPK: {len(expected)} states, {len(edges)} boundaries, "
          f"{len(uncovered)} uncovered probes; max {maximum[0]*1000:.3f} m, {maximum[1]*1000:.4f} m/s")


def build_spk(cache, spec, paths):
    path = cache / "osiris-rex-viewer.bsp"
    recipe = orbit_recipe(spec, paths)
    tag_start = spice.str2et(TAG_START)
    path.unlink(missing_ok=True)
    handle = spice.spkopn(str(path), "OD samples for the Cosmolabe OSIRIS-REx catalog", 0)
    previous = None
    try:
        for index, (source, start, end, center) in enumerate(recipe):
            source_name = source.name
            edges = orbit_edges(source, start, end, tag_start)
            spice.furnsh(str(source))
            maximum = np.zeros(2)
            try:
                owners = ["right", *(boundary_owner(edge) for edge in edges[1:-1]), "left"]
                if index + 1 < len(recipe) and recipe[index + 1][1] == end:
                    # The incoming recipe product owns a shared epoch.
                    owners[-1] = "right"
                for i, (begin, stop) in enumerate(zip(edges, edges[1:])):
                    if source_segment(begin + (stop - begin) / 2) is None:
                        previous = None
                        continue
                    if owners[i] != "right":
                        begin = np.nextafter(begin, stop)
                    if owners[i + 1] != "left":
                        stop = np.nextafter(stop, begin)
                    duration = 300 if center == BENNU else 3600
                    if "od294" in source_name and begin >= tag_start:
                        duration = 20
                    fit_tol = tuple(limit * 0.75 for limit in tolerance(center))
                    epochs, states, worst = sample_states(begin, stop, center, duration, *fit_tol)
                    maximum = np.maximum(maximum, worst)
                    if previous is not None and abs(begin - previous[0]) < 0.001:
                        current = spice.spkgeo(TARGET, begin, "J2000", 10)[0][:3]
                        print(f"  {spice.et2utc(begin, 'ISOC', 3)} OD boundary step {np.linalg.norm(current-previous[1])*1000:.2f} m")
                    previous = stop, spice.spkgeo(TARGET, stop, "J2000", 10)[0][:3]
                    spice.spkw13(handle, TARGET, center, "J2000", begin, stop, f"{source_name[:34]} {i}", 3, len(epochs), states, epochs)
            finally:
                spice.unload(str(source))
            print(f"{source_name}: checked {maximum[0]*1000:.3f} m, {maximum[1]*1000:.4f} m/s")
    finally:
        spice.spkcls(handle)
    verify_spk(path, recipe, tag_start)
    compress(path, OUTPUT / (path.name + ".gz"))


def compress(source, dest):
    with source.open("rb") as original, dest.open("wb") as raw, gzip.GzipFile(filename="", fileobj=raw, mode="wb", mtime=0) as out:
        shutil.copyfileobj(original, out)


def build_ck(cache, spec, paths):
    path = cache / "osiris-rex-viewer.bc"
    path.unlink(missing_ok=True)
    handle = spice.ckopn(str(path), "Reconstructed OSIRIS-REx pointing windows", 0)
    try:
        for name, ident, frame, start, end, step in spec["pointing"]:
            source = str(paths[name])
            clock = lambda t: spice.sce2c(TARGET, spice.str2et(t))
            start, end = clock(start), clock(end)
            coverage = spice.ckcov(source, ident, True, "INTERVAL", 0, "SCLK")
            spice.furnsh(source)
            try:
                for interval_start, interval_end in zip(coverage[::2], coverage[1::2]):
                    a, b = max(start, interval_start), min(end, interval_end)
                    if b <= a:
                        continue
                    count = int(np.ceil((spice.sct2e(TARGET, b)-spice.sct2e(TARGET, a))/step))+1
                    ticks = np.linspace(a, b, count)
                    quaternions = np.empty((count, 4))
                    rates = np.empty((count, 3))
                    for i, tick in enumerate(ticks):
                        matrix, angular_velocity, _ = spice.ckgpav(ident, tick, 0, frame)
                        quaternions[i] = spice.m2q(matrix)
                        rates[i] = angular_velocity
                    spice.ckw03(handle, a, b, ident, frame, True, Path(name).name[:40], count,
                                ticks, quaternions, rates, 1, ticks[:1])
            finally:
                spice.unload(source)
        by_source = {}
        for source, start, end in spec["opticalPointing"]:
            window = tuple(spice.sce2c(TARGET, spice.str2et(t)) for t in (start, end))
            by_source.setdefault(source, []).append(window)
        for name, windows in by_source.items():
            write_exact_bus(handle, paths[name], windows)
    finally:
        spice.ckcls(handle)
    compress(path, OUTPUT / (path.name + ".gz"))


def build_display_ck(cache, spec, paths):
    path = cache / "osiris-rex-display.bc"
    path.unlink(missing_ok=True)
    display = spec["displayPointing"]
    sources = [paths[name] for name in display["sources"]]
    protected = [tuple(spice.sce2c(TARGET, spice.str2et(t)) for t in (start, end))
                 for _, start, end in spec["opticalPointing"]]
    handle = spice.ckopn(str(path), "OSIRIS-REx compact display pointing", 0)
    try:
        for source in sources:
            raw, kept = write_bus(handle, source, display["maxArcsec"] * 0.9,
                                  display["maxRateRadS"] * 0.9, protected)
            print(f"{source.name}: retained {kept:,} of {raw:,} pointing records", flush=True)
    finally:
        spice.ckcls(handle)
    validate_bus(path, sources, display["maxArcsec"], display["maxRateRadS"], protected)
    output = OUTPUT / (path.name + ".gz")
    compress(path, output)
    coverage = coverage_et(path)
    (cache / "display-pointing-coverage.json").write_text(json.dumps(coverage, indent=2) + "\n")
    hours = sum(interval["end"] - interval["start"] for interval in coverage) / 3600
    print(f"Display CK: {hours:.1f} hours, {output.stat().st_size:,} compressed and {path.stat().st_size:,} decoded bytes")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cache", type=Path)
    parser.add_argument("--ck-only", action="store_true", help="Rebuild only the compact attitude kernels")
    args = parser.parse_args()
    args.cache.mkdir(parents=True, exist_ok=True)
    OUTPUT.mkdir(parents=True, exist_ok=True)
    spec = json.loads(SOURCES.read_text())
    needed = ({name for name, *_ in spec["pointing"] + spec["opticalPointing"]}
              | set(spec["displayPointing"]["sources"]) | {"sclk/orx_sclkscet_00093.tsc", "fk/orx_v14.tf"})
    paths = {path: fetch(args.cache, path, sha) for path, sha in spec["sha256"].items()
             if not args.ck_only or path in needed}
    if args.ck_only:
        spice.furnsh(str(CATALOG / "kernels/naif0012.tls"))
        spice.furnsh(str(paths["sclk/orx_sclkscet_00093.tsc"]))
        spice.furnsh(str(paths["fk/orx_v14.tf"]))
        build_ck(args.cache, spec, paths)
        build_display_ck(args.cache, spec, paths)
        return
    for path in ("kernels/naif0012.tls", "kernels/de440s.bsp"):
        spice.furnsh(str(CATALOG / path))
    for name in spec["copy"]:
        source = paths[name]
        if source.suffix in {".bc", ".bsp"}:
            compress(source, OUTPUT / (source.name + ".gz"))
        else:
            shutil.copyfile(source, OUTPUT / source.name)
    for name in ("sclk/orx_sclkscet_00093.tsc", "fk/orx_v14.tf", "spk/bennu_refdrmc_v1.bsp"):
        spice.furnsh(str(paths[name]))
    build_spk(args.cache, spec, paths)
    build_ck(args.cache, spec, paths)
    build_display_ck(args.cache, spec, paths)


if __name__ == "__main__":
    main()
