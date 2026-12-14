#!/usr/bin/env python3
"""Measure a Cassini streaming candidate and v1 against original native CSPICE."""
import argparse
from collections import defaultdict
import importlib.util
import json
from math import atan2, dist, hypot
from pathlib import Path
import random
from statistics import median

import spiceypy as spice
from spiceypy.utils.exceptions import SpiceyError

builder_spec = importlib.util.spec_from_file_location(
    "cassini_builder", Path(__file__).with_name("build-cassini-archive-spks.py"))
builder = importlib.util.module_from_spec(builder_spec)
builder_spec.loader.exec_module(builder)

# SPK geometry in inertial and body-fixed frames. Instrument pointing requires
# comparing the selected CK solutions separately.
QUERIES = [(str(body), "0", "J2000", "NONE") for body in (
    *range(1, 11), 199, 299, 301, 399, 499, 599, 699, 799, 899, 999,
    *range(601, 610), 610, 611, 612, 613, 614, 632, 634, 635, 649, 653, -82)]
QUERIES += [(str(body), "-82", frame, correction) for body in (399, 599, 699, 601, 602, 606, 608)
            for frame, correction in (("J2000", "NONE"), ("J2000", "CN+S"), ("IAU_SATURN", "LT+S"))]
ENCOUNTERS = (
    "1999-08-18T03:28:00", "2000-12-30T10:05:00", "2004-07-01T02:48:00",
    "2005-07-14T19:55:00", "2007-09-10T14:16:00", "2015-10-28T15:22:00",
    "2017-09-15T10:15:00",
)
GEOMETRY = builder.GEOMETRY
TOLERANCE = (1e-8, 1e-11)  # km, km/s
MAJOR_BODIES = (10, 399, 301, 499, 599, 699, 601, 602, 603, 604, 605, 606, 608, 653, -82)
RAY_CASES = (
    ("Iapetus flyby", "2007-09-10T14:15:48", "608"),
    ("Titan T3", "2005-02-15T06:57:53", "606"),
    ("Enceladus E21", "2015-10-28T15:22:42", "602"),
    ("ISS N1467454230", "2004-07-02T09:45:24.608", "606"),
)


def state(query, et):
    body, observer, frame, correction = query
    try:
        return spice.spkezr(body, et, frame, correction, observer)[0].tolist()
    except SpiceyError as error:
        return error.short


def report_v1(reference, observed, names, errors, extremes):
    et, query, expected = reference
    actual = observed[2]
    if isinstance(expected, str) or isinstance(actual, str):
        if expected != actual:
            outcome = (actual if isinstance(actual, str) else "state", expected if isinstance(expected, str) else "state")
            errors["all"][outcome] += 1
            if query == ("653", "0", "J2000", "NONE"):
                errors["Daphnis"][outcome] += 1
        return
    pos, vel = dist(expected[:3], actual[:3]), dist(expected[3:], actual[3:])
    for label, value in (("position", pos), ("velocity", vel)):
        if value > extremes.get(label, (-1,))[0]:
            extremes[label] = (value, et, query)
    if query[1:] == ("0", "J2000", "NONE"):
        names[query[0]].append(pos)


def report_rays(data, annual, v1, manifest_path, runtime_reference):
    # The seam samples straddle the UTC transition. Jupiter's center has a
    # genuine gap at SOI even though Cassini's state is available there.
    cases = [
        *RAY_CASES,
        ("Before 2008 seam", "2007-12-31T23:59:59", "606"),
        ("After 2008 seam", "2008-01-01T00:00:01", "606"),
        ("Daphnis", "2007-09-10T14:15:48", "653"),
        ("Jupiter center gap at SOI", "2004-07-01T02:48:00", "599"),
    ]
    spice.kclear()
    lsk = next(path for path in annual[1997]["paths"] if path.startswith("lsk/"))
    spice.furnsh(str(data / lsk))
    epochs = [spice.str2et(utc) for _, utc, _ in cases]
    samples = []
    print("Cassini-relative J2000 CN+S (v1 vs archive):")
    for (label, utc, target), et in zip(cases, epochs):
        paths = annual[int(utc[:4])]["paths"]
        spice.kclear()
        for path in paths:
            if path.split("/")[0] in GEOMETRY:
                spice.furnsh(str(data / path))
        geometric = state((target, "-82", "J2000", "NONE"), et)
        query = (target, "-82", "J2000", "CN+S")
        expected = state(query, et)
        samples.append(dict(label=label, utc=utc, et=et, target=target, geometric=geometric, apparent=expected))
        spice.kclear()
        for path in stream_paths(v1, manifest_path, data, et):
            spice.furnsh(str(path))
        actual = state(query, et)
        if isinstance(expected, str) or isinstance(actual, str):
            archive = expected if isinstance(expected, str) else f"state at {hypot(*expected[:3]):.9g} km"
            print(f"  {label} {utc} {target}: {actual if isinstance(actual, str) else 'state'} -> "
                  f"{archive}")
            continue
        a = [value / hypot(*actual[:3]) for value in actual[:3]]
        b = [value / hypot(*expected[:3]) for value in expected[:3]]
        separation = 2 * atan2(dist(a, b), hypot(*(x + y for x, y in zip(a, b))))
        print(f"  {label} {utc} {target}: {hypot(*actual[:3]) - hypot(*expected[:3]):+.9g} km, "
              f"{separation:.9g} rad; archive range {hypot(*expected[:3]):.9g} km")
    if runtime_reference:
        runtime_reference.write_text(json.dumps(samples) + "\n")


def answer(loaded, paths, epochs):
    # Native CSPICE appends newly furnished files at highest precedence.
    # Keep the common prefix and re-furnish the changed suffix.
    shared = 0
    for previous, current in zip(loaded, paths):
        if previous != current:
            break
        shared += 1
    for path in reversed(loaded[shared:]):
        spice.unload(str(path))
    for path in paths[shared:]:
        spice.furnsh(str(path))
    loaded[:] = paths
    return [(epoch, query, state(query, epoch)) for epoch in epochs for query in QUERIES]


def stream_paths(manifest, manifest_path, data, et):
    # Required SPK working set of planResidency. Skip CK and IK because these
    # queries use inertial/body-fixed frames. Optional SPK residency is tested
    # separately by the full candidate pool.
    paths = []
    for kernel in manifest["kernels"]:
        if kernel["kind"].lower() not in GEOMETRY:
            continue
        if et is not None and kernel["residency"] == "temporal" and not any(
                start <= et + 86400 and end >= et - 86400 for start, end in kernel["coverage"]):
            continue
        url = kernel["url"]
        if "/data/" in url:
            paths.append(data / url.rsplit("/data/", 1)[1])
        else:
            paths.append((manifest_path.parent / url).resolve())
    return paths


def audit_precedence(candidate, manifest_path, data, annual, year_start):
    # A target's winning segment can change only at a descriptor boundary.
    # Compare each boundary and each interval in between, including targets
    # outside the numerical query list. Test the full optional resident pool.
    def descriptors(path):
        with builder.read_segments(path) as (_, segments):
            return [(bounds, name, fields) for _, name, (bounds, fields) in segments]

    def by_target(kernels, lo, hi):
        grouped = defaultdict(list)
        for source, segments in kernels:
            for (start, end), name, fields in segments:
                if start < hi and end >= lo:
                    grouped[fields[0]].append((max(start, lo), min(end, hi), (source, name, fields)))
        return grouped

    def selected(segments, et):
        return next((identity for lo, hi, identity in reversed(segments) if lo <= et <= hi), None)

    spks = [kernel for kernel in candidate["kernels"] if kernel["kind"] == "SPK"]
    original_paths = {path for item in annual.values() for path in item["paths"] if path.startswith("spk/")}
    if {kernel["sourcePath"] for kernel in spks} != original_paths:
        raise ValueError("Candidate SPK source inventory differs from the pinned annual archive")
    originals = {source: descriptors(data / source) for source in sorted(original_paths)}
    derived = [(kernel["sourcePath"], originals[kernel["sourcePath"]] if kernel["url"].startswith("../naif/")
                else descriptors(manifest_path.parent / kernel["url"])) for kernel in spks]
    samples = 0
    for year, item in annual.items():
        lo, hi = year_start[year], year_start[year + 1]
        reference = by_target(((source, originals[source]) for source in item["paths"] if source in originals), lo, hi)
        actual = by_target(derived, lo, hi)
        for target in reference.keys() | actual.keys():
            expected, observed = reference[target], actual[target]
            edges = sorted({lo, hi} | {t for a, b, _ in expected + observed for t in (a, b)})
            epochs = edges[:-1] + [(a + b) / 2 for a, b in zip(edges, edges[1:])]
            for et in epochs:
                left, right = selected(expected, et), selected(observed, et)
                if left != right:
                    raise ValueError(f"{year}, target {target}, ET {et}: expected {left}, got {right}")
            samples += len(epochs)
    print(f"Precedence: {samples} target/epoch samples agree across all annual SPK intervals.", flush=True)


def compare(label, reference, actual, statistics, problems):
    (epoch, query, expected), observed = reference, actual[2]
    if isinstance(expected, str) or isinstance(observed, str):
        if expected != observed:
            problems[label]["coverage"] += 1
            if label != "v1" and problems[label]["coverage"] <= 4:
                print(label, epoch, query, expected, observed)
        return
    pos, vel = dist(expected[:3], observed[:3]), dist(expected[3:], observed[3:])
    stats = statistics[label]
    stats[0] = max(stats[0], pos)
    stats[1] = max(stats[1], vel)
    stats[2] += 1
    if query[1] == "-82" and query[3] != "NONE":
        old_range, new_range = hypot(*expected[:3]), hypot(*observed[:3])
        if 0 < old_range <= 100_000 and new_range:
            a = [value / old_range for value in expected[:3]]
            b = [value / new_range for value in observed[:3]]
            # Chord length is stable even for identical directions.
            separation = 2 * atan2(dist(a, b), hypot(*(x + y for x, y in zip(a, b))))
            stats[3] = max(stats[3], abs(old_range - new_range))
            stats[4] = max(stats[4], separation)
            stats[5] += 1
    if pos > TOLERANCE[0] or vel > TOLERANCE[1]:
        problems[label]["state"] += 1
        if label != "v1" and problems[label]["state"] <= 8:
            print(label, epoch, query, pos, vel)


def main(args):
    annual = dict(builder.annual_inventory(args.meta_kernels))
    v1 = json.loads(args.v1.read_text())
    candidate = json.loads(args.candidate.read_text())
    lsk = next(path for item in annual.values() for path in item["paths"] if path.startswith("lsk/"))
    spice.furnsh(str(args.data / lsk))
    start = {year: spice.str2et(f"{year}-01-01T00:00:00") for year in range(1997, 2019)}
    audit_precedence(candidate, args.candidate, args.data, annual, start)
    encounters = [spice.str2et(utc) for utc in ENCOUNTERS]
    rng = random.Random(459)
    statistics = defaultdict(lambda: [0, 0, 0, 0, 0, 0])
    problems = defaultdict(lambda: {"coverage": 0, "state": 0})
    v1_differences, v1_errors, v1_extremes = defaultdict(list), defaultdict(lambda: defaultdict(int)), {}
    reference_by_epoch = {}
    for year, item in annual.items():
        lo, hi = start[year], start[year + 1]
        epochs = {lo, lo + 1, hi - 1, *(rng.uniform(lo, hi) for _ in range(16))}
        epochs.update(et + delta for et in encounters for delta in (-60, 0, 60) if lo <= et + delta < hi)
        for kernel in candidate["kernels"]:
            if kernel["kind"] != "SPK":
                continue
            for window in kernel["coverage"]:
                epochs.update(et + dt for et in window for dt in (-1, 0, 1) if lo <= et + dt < hi)
        spice.kclear()
        paths = [args.data / path for path in item["paths"] if path.split("/")[0] in GEOMETRY]
        for sample in answer([], paths, sorted(epochs)):
            reference_by_epoch.setdefault(sample[0], []).append(sample)
    epochs = sorted(reference_by_epoch)
    labels = [
        ("v1", v1, args.v1, epochs),
        ("forward", candidate, args.candidate, epochs),
        ("reverse", candidate, args.candidate, reversed(epochs)),
        ("full-pool", candidate, args.candidate, epochs),
    ]
    for label, manifest, file, ordered in labels:
        spice.kclear()
        loaded = []
        for epoch in ordered:
            paths = stream_paths(manifest, file, args.data, None if label == "full-pool" else epoch)
            for reference, actual in zip(reference_by_epoch[epoch], answer(loaded, paths, [epoch])):
                compare(label, reference, actual, statistics, problems)
                if label == "v1":
                    report_v1(reference, actual, v1_differences, v1_errors, v1_extremes)
        pos, vel, count, range_error, angle, rays = statistics[label]
        print(f"{label}: {len(epochs)} epochs, {count} comparable states, "
              f"max {pos:.9g} km / {vel:.9g} km/s, {problems[label]}, "
              f"{rays} aberration-corrected close rays: max {range_error:.9g} km / {angle:.9g} rad", flush=True)
    for label, errors in v1_errors.items():
        print(f"V1 {label} coverage outcomes (v1 -> archive):", dict(errors))
    for quantity, (value, et, query) in v1_extremes.items():
        print(f"V1 worst {quantity}: {value:.12g}, {spice.et2utc(et, 'ISOC', 6)} UTC (ET {et:.9f}), {query}")
    print("V1 J2000 geometric displacement relative to the Solar System barycenter (median/max km):")
    for body in MAJOR_BODIES:
        values = v1_differences[str(body)]
        print(f"  {body}: {median(values):.9g} / {max(values):.9g} ({len(values)} comparable)" if values
              else f"  {body}: no comparable states")
    report_rays(args.data, annual, v1, args.v1, args.runtime_reference)
    return any(any(problems[label].values()) for label in ("forward", "reverse", "full-pool"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--meta-kernels", type=Path, required=True)
    parser.add_argument("--data", type=Path, required=True)
    parser.add_argument("--candidate", type=Path, required=True)
    parser.add_argument("--v1", type=Path, default=builder.CATALOGS / "cassini-mission.kernels.json")
    parser.add_argument("--runtime-reference", type=Path, help="Write a small native state fixture for the runtime check")
    raise SystemExit(main(parser.parse_args()))
