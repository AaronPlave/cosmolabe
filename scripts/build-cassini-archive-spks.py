#!/usr/bin/env python3
"""Generate a candidate Cassini coverage manifest using native CSPICE SPKSUB.

Use SpiceyPy 8.0.2 (CSPICE N0067). Supply the pinned archive's extras/mk
and data trees as local inputs. Keep the generated SPKs outside Git.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import date
from graphlib import TopologicalSorter
from hashlib import file_digest
import json
import os
from pathlib import Path
import re
from shutil import copyfileobj
from tempfile import TemporaryDirectory
from urllib.request import urlopen

import spiceypy as spice

ROOT = Path(__file__).resolve().parent.parent
CATALOGS = ROOT / "apps/viewer/test-catalogs"
ARCHIVE = "https://naif.jpl.nasa.gov/pub/naif/pds/data/co-s_j_e_v-spice-6-v1.0/cosp_1000"
EXTRACT = {"180927AP_RE_90165_18018.bsp", "sat427.bsp"}
PAD = 2 * 86400
SAFE_TYPES = {2, 3, 17}
GEOMETRY = {"spk", "lsk", "pck", "fk", "sclk"}


def digest(path):
    with path.open("rb") as stream:
        return file_digest(stream, "sha256").hexdigest()


def download(url, path):
    if path.is_file():
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=path.parent) as temporary:
        staged = Path(temporary) / path.name
        with urlopen(url, timeout=120) as response, staged.open("wb") as out:
            copyfileobj(response, out)
        staged.replace(path)


def annual_inventory(directory, fetch=False):
    pins = json.loads(Path(__file__).with_name("cassini-annual-meta-kernels.json").read_text())
    for year, pin in pins.items():
        path = directory / pin["name"]
        if fetch:
            download(f"{ARCHIVE}/extras/mk/{path.name}", path)
        if digest(path) != pin["sha256"]:
            raise ValueError(f"{path}: annual meta-kernel hash differs from pin")
        data = path.read_text().split(r"\begindata")[1]
        paths = re.findall(r"'\$KERNELS/([^']+)'", data)
        yield int(year), {**pin, "paths": paths}


@contextmanager
def read_segments(path):
    handle = spice.dafopr(str(path))
    try:
        segments = []
        spice.dafbfs(handle)
        while spice.daffna():
            descriptor = spice.dafgs(5)
            bounds, integers = spice.dafus(descriptor, 2, 6)
            segments.append((descriptor, spice.dafgn(), (bounds.tolist(), integers[:4].tolist())))
        yield handle, segments
    finally:
        spice.dafcls(handle)


def coverage(segments):
    windows = []
    for start, end in sorted(seg[0] for seg in segments):
        if windows and start <= windows[-1][1]:
            windows[-1][1] = max(windows[-1][1], end)
        else:
            windows.append([start, end])
    return windows


def chains(segments):
    """Each (body, center, frame) chain with its merged windows: the facts a
    search's frame closure walks (#361). A set, not an order: the viewer
    assumes any of a file's overlapping segments may be the one SPICE uses."""
    grouped = {}
    for bounds, (target, center, frame, _) in segments:
        grouped.setdefault((target, center, frame), []).append((bounds, None))
    return [{"body": body, "center": center, "frame": frame, "windows": coverage(items)}
            for (body, center, frame), items in sorted(grouped.items())]


def extract(source, output, lo, hi, *, types_to_copy=SAFE_TYPES):
    """Clip Chebyshev segments with SPKSUB and copy type 17 at full coverage."""
    with read_segments(source) as (handle, segments):
        types = {desc[1][3] for _, _, desc in segments}
        if types - SAFE_TYPES:
            raise ValueError(f"{source}: unsupported extraction types {types - SAFE_TYPES}")
        with TemporaryDirectory(dir=output.parent) as temporary:
            # CSPICE limits SPK internal names to 60 characters.
            path = Path(temporary) / output.name
            out = spice.spkopn(str(path), output.name, 0)
            try:
                for descriptor, name, ((start, end), (_, _, _, kind)) in segments:
                    if kind not in types_to_copy:
                        continue
                    if kind != 17:
                        start, end = max(lo, start), min(hi, end)
                    if start <= end:
                        spice.spksub(handle, descriptor, name, start, end, out)
            finally:
                spice.spkcls(out)
            path.replace(output)
    with read_segments(output) as (_, segments):
        return [segment[2] for segment in segments]


def index_sources(data, annual):
    paths = dict.fromkeys(path for item in annual.values() for path in item["paths"] if path.startswith("spk/"))
    sources = {}
    for path in paths:
        file = data / path
        with read_segments(file) as (_, segments):
            descriptors = [segment[2] for segment in segments]
        sources[path] = {
            "bytes": file.stat().st_size,
            "sha256": digest(file),
            "coverage": coverage(descriptors),
            "types": sorted({fields[3] for _, fields in descriptors}),
            "bodies": sorted({fields[0] for _, fields in descriptors}),
            "spk": chains(descriptors),
        }
    return sources


def canonical_order(sources, annual, year_start):
    # Preserve precedence for every annual pair whose coverage can intersect
    # even in the light-time padding around January 1.
    graph = TopologicalSorter()
    for path in sources:
        graph.add(path)
    for year, item in annual.items():
        paths = [path for path in item["paths"] if path in sources]
        lo, hi = year_start[year] - PAD, year_start[year + 1] + PAD
        for index, later in enumerate(paths):
            for earlier in paths[:index]:
                if any(max(lo, a, c) <= min(hi, b, d)
                       for a, b in sources[earlier]["coverage"]
                       for c, d in sources[later]["coverage"]):
                    graph.add(later, earlier)
    return list(graph.static_order())


def build(args):
    annual = dict(annual_inventory(args.meta_kernels, args.fetch))
    if args.fetch:
        paths = sorted({path for item in annual.values() for path in item["paths"]
                        if path.split("/")[0] in GEOMETRY})
        def fetch_geometry(path):
            download(f"{ARCHIVE}/data/{path}", args.data / path)
        with ThreadPoolExecutor(max_workers=8) as pool:
            list(pool.map(fetch_geometry, paths))
    lsk = next(path for item in annual.values() for path in item["paths"] if path.startswith("lsk/"))
    spice.furnsh(str(args.data / lsk))
    boundary = lambda day: spice.str2et(day.isoformat() + "T00:00:00")
    year_start = {year: boundary(date(year, 1, 1)) for year in range(min(annual), max(annual) + 2)}
    sources = index_sources(args.data, annual)
    order = canonical_order(sources, annual, year_start)
    original = json.loads(args.v1.read_text())
    non_spks = [entry for entry in original["kernels"] if entry["kind"] != "SPK"]
    entries = []
    args.objects.mkdir(parents=True, exist_ok=True)
    for path in order:
        source = sources[path]
        name = Path(path).name
        if name not in EXTRACT:
            entries.append({
                **source, "name": name, "kind": "SPK", "residency": "temporal",
                "transferBytes": source["bytes"], "url": f"../naif/{ARCHIVE.split('/', 3)[3]}/data/{path}",
                "sourcePath": path,
            })
            continue
        def append_subset(output, descriptors, residency, extraction):
            size = output.stat().st_size
            entries.append({
                "name": output.name, "kind": "SPK", "sourcePath": path,
                "residency": residency, "url": os.path.relpath(output, args.out.parent),
                "bytes": size, "transferBytes": size, "sha256": digest(output),
                "coverage": coverage(descriptors), "extractionEt": extraction,
                "types": sorted({fields[3] for _, fields in descriptors}),
                "spk": chains(descriptors),
            })

        if 17 in source["types"]:
            # Daphnis uses a tiny complete type-17 solution with a distinct
            # target, so separating it cannot change intra-file precedence.
            with read_segments(args.data / path) as (_, segments):
                targets_by_type = {17: set(), 2: set(), 3: set()}
                for _, _, (_, (target, _, _, kind)) in segments:
                    targets_by_type[kind].add(target)
                if targets_by_type[17] & (targets_by_type[2] | targets_by_type[3]):
                    raise ValueError(f"{path}: complete and clipped segments share a target")
            output = args.objects / f"{Path(name).stem}.whole.bsp"
            descriptors = extract(args.data / path, output, None, None, types_to_copy={17})
            append_subset(output, descriptors, "baseline", None)
        for year in annual:
            # Include prelaunch trail padding.
            first = year_start[year] if year != min(annual) else boundary(date(year - 1, 1, 1))
            lo, hi = first - PAD, year_start[year + 1] + PAD
            output = args.objects / f"{Path(name).stem}.{year}.bsp"
            descriptors = extract(args.data / path, output, lo, hi, types_to_copy={2, 3})
            append_subset(output, descriptors, "temporal", [lo, hi])
        if args.measure:
            span = args.objects / f"{Path(name).stem}.full-span.bsp"
            extract(args.data / path, span, boundary(date(min(annual) - 1, 1, 1)) - PAD,
                    year_start[max(annual) + 1] + PAD)
            print(f"{name}: original {source['bytes']:,} bytes, mission span {span.stat().st_size:,} bytes")
    original["source"] = f"{ARCHIVE}/extras/mk/ (pinned annual meta-kernels)"
    original["spkArchive"] = {
        "annual": {year: {**item, "paths": [p for p in item["paths"] if p in sources]}
                   for year, item in annual.items()},
        "precedence": order,
        "sources": {path: {k: v for k, v in source.items() if k != "spk"} for path, source in sources.items()},
        "extraction": {"toolkit": spice.tkvrsn("TOOLKIT"), "command": "scripts/build-cassini-archive-spks.py (spiceypy.spksub)",
                       "type17": "retain complete segments", "padSeconds": PAD},
    }
    original["kernels"] = [dict(entry, order=i) for i, entry in enumerate(non_spks + entries)]
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(original, separators=(",", ":")) + "\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--meta-kernels", type=Path, required=True)
    parser.add_argument("--data", type=Path, required=True)
    parser.add_argument("--objects", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--v1", type=Path, default=CATALOGS / "cassini-mission.kernels.json")
    parser.add_argument("--fetch", action="store_true", help="Download pinned meta-kernels and their geometry inputs")
    parser.add_argument("--measure", action="store_true", help="Also extract a single mission-span subset per source")
    build(parser.parse_args())
