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

ROOT = Path(__file__).resolve().parents[1]
CATALOG = ROOT / "apps/viewer/test-catalogs"
OUTPUT = CATALOG / "kernels/osiris-rex"
SOURCES = Path(__file__).with_name("osiris-rex-kernels.json")
NAIF = "https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/"
TARGET = -64
J2000 = 1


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


def build_spk(cache, spec, paths):
    path = cache / "osiris-rex-viewer.bsp"
    path.unlink(missing_ok=True)
    handle = spice.spkopn(str(path), "OD samples for the Cosmolabe OSIRIS-REx catalog", 0)
    previous = None
    try:
        for name, start, end, center in spec["orbit"]:
            start = spice.str2et(start)
            end = spice.str2et(end)
            source = paths[name]
            source_name = source.name
            tag_start = spice.str2et("2020-10-20T17:20:00")
            edges = {start, end, *(t for segment in segments(source, TARGET) for t in segment if start < t < end)}
            if "od294" in name and start < tag_start < end:
                edges.add(tag_start)
            edges = sorted(edges)
            spice.furnsh(str(source))
            maximum = np.zeros(2)
            try:
                for i, (begin, stop) in enumerate(zip(edges, edges[1:])):
                    # SPICE gives the segment with highest priority at a shared
                    # boundary. Evaluate each outgoing segment from its own side.
                    if i > 0:
                        begin = np.nextafter(begin, stop)
                    stop = np.nextafter(stop, begin)
                    duration = 300 if center == 2101955 else 3600
                    if "od294" in name and begin >= tag_start:
                        duration = 20
                    tolerance = (0.0005, 0.00015) if center == 2101955 else (0.01, 0.0005)
                    epochs, states, worst = sample_states(begin, stop, center, duration, *tolerance)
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
    finally:
        spice.ckcls(handle)
    compress(path, OUTPUT / (path.name + ".gz"))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cache", type=Path)
    args = parser.parse_args()
    args.cache.mkdir(parents=True, exist_ok=True)
    OUTPUT.mkdir(parents=True, exist_ok=True)
    spec = json.loads(SOURCES.read_text())
    paths = {path: fetch(args.cache, path, sha) for path, sha in spec["sha256"].items()}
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


if __name__ == "__main__":
    main()
