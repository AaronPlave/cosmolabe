#!/usr/bin/env python3
"""Fetch and reduce an archive inventory's kernels, one source file at a time (#457).

Generic over missions: the inventory (scripts/build-archive-inventory.mjs)
names every file, its order and its family; the family says whether it is
published natively or reduced (scripts/ck_thinning.py). Each reduced source is
downloaded, hashed, reduced, validated against itself through CSPICE and then
deleted, so the archive never has to sit on disk. Native files are kept.

Every processed file appends one line to the ledger: source URL, size, hash,
segment table (bounds, byte ranges and data hashes, for later native
retrieval), output identity, retained knots and error statistics. A rerun reuses a file's newest ledger
line only while it still matches the inventory entry, the reduction policy and
the output on disk (scripts/archive_ledger.py); anything stale is processed
again and reported.

  python scripts/build-archive-kernels.py --inventory inv.json --out-dir out \
      [--families bus,solar-array] [--workers 8] [--limit 3] [--only name,...]

Needs SpiceyPy and NumPy.
"""
import argparse
import hashlib
import json
import os
from concurrent.futures import ProcessPoolExecutor, as_completed
from pathlib import Path
import sys
import time
import urllib.request

import spiceypy as spice

sys.path.insert(0, str(Path(__file__).parent))
from ck_thinning import reduce_ck, validate  # noqa: E402
from archive_ledger import REDUCER_VERSION, derived_name, file_sha256, reusable  # noqa: E402

CHUNK = 1 << 20


def download(url, dest, expect_bytes):
    """Stream `url` to `dest`, returning its sha256. Retries; checks the length."""
    for attempt in range(1, 6):
        try:
            digest = hashlib.sha256()
            size = 0
            tmp = dest.with_suffix(dest.suffix + ".part")
            with urllib.request.urlopen(url, timeout=120) as res, open(tmp, "wb") as f:
                while True:
                    block = res.read(CHUNK)
                    if not block:
                        break
                    f.write(block)
                    digest.update(block)
                    size += len(block)
            if expect_bytes is not None and size != expect_bytes:
                raise IOError(f"{url}: {size} bytes, expected {expect_bytes}")
            tmp.rename(dest)
            return digest.hexdigest()
        except Exception:  # noqa: BLE001 -- retried, then raised
            if attempt == 5:
                raise
            time.sleep(5 * attempt)


_FRAMES_LOADED = False


def worker_init(text_kernels):
    global _FRAMES_LOADED
    for path in text_kernels:
        spice.furnsh(str(path))
    _FRAMES_LOADED = True


def frame_name(code):
    name = spice.frmnam(code)
    if not name:
        raise ValueError(f"No frame name for {code}: is the frame kernel in the inventory?")
    return name


def checked(entry, sha, path):
    """`sha`, after checking it against the inventory's source hash where it records one (a mismatch is deleted)."""
    if entry.get("sha256") and sha != entry["sha256"]:
        path.unlink(missing_ok=True)
        raise IOError(f"{entry['url']}: sha256 {sha} differs from the inventory's {entry['sha256']}")
    return sha


def process(entry, family, out_dir, scratch):
    name = entry["name"]
    native_dir = out_dir / "native"
    derived_dir = out_dir / "derived"
    if family is None or family["publish"] == "native":
        dest = native_dir / name
        # A file already here is reused only when the inventory's own hash
        # proves it is this source; its size alone could bless corrupted or
        # older bytes under the current URL. Otherwise it is downloaded afresh.
        if entry.get("sha256") and dest.exists() and dest.stat().st_size == entry["bytes"] \
                and file_sha256(dest) == entry["sha256"]:
            sha = entry["sha256"]
        else:
            if dest.exists():
                dest.unlink()
            sha = checked(entry, download(entry["url"], dest, entry["bytes"]), dest)
        return {"name": name, "url": entry["url"], "bytes": entry["bytes"], "sha256": sha,
                "family": entry.get("family"), "publish": "native", "output": {"name": name, "bytes": entry["bytes"], "sha256": sha}}
    source = scratch / name
    t0 = time.time()
    sha = checked(entry, download(entry["url"], source, entry["bytes"]), source)
    t1 = time.time()
    output = derived_dir / derived_name(name, family)
    if output.exists():
        output.unlink()
    tolerance = family.get("thinArcsec")
    comment = [
        f"Reduced from {entry['url']}",
        f"Source sha256 {sha}, {entry['bytes']} bytes.",
        ("Type 2 records merged exactly." if tolerance in (None, 0) else
         f"Type 3 knots thinned to within {tolerance} arcsec of the native interpolation."),
        ("Lossy derivative of reconstructed attitude: see Cosmolabe #457." if tolerance else
         "Lossless derivative of reconstructed attitude: see Cosmolabe #457."),
    ]
    report, stats = reduce_ck(source, output, frame_name, tolerance, comment=comment)
    t2 = time.time()
    check = validate(source, output, report)
    t3 = time.time()
    source.unlink()
    bound = tolerance or 0
    worst = (check["arcsec"] or {}).get("max", 0)
    ok = check["availabilityMismatches"] == 0 and worst <= bound + 1e-9
    return {"name": name, "url": entry["url"], "bytes": entry["bytes"], "sha256": sha, "family": entry["family"],
            "publish": "thinned" if tolerance else "merged", "toleranceArcsec": tolerance or 0, "reducer": REDUCER_VERSION,
            "segments": report, "model": stats, "cspice": check, "valid": bool(ok),
            "output": {"name": output.name, "bytes": output.stat().st_size, "sha256": file_sha256(output)},
            "seconds": {"download": round(t1 - t0, 1), "reduce": round(t2 - t1, 1), "validate": round(t3 - t2, 1)}}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--inventory", required=True)
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--families")
    ap.add_argument("--only")
    ap.add_argument("--limit", type=int)
    ap.add_argument("--workers", type=int, default=6)
    args = ap.parse_args()
    inventory = json.loads(Path(args.inventory).read_text())
    families = {f["id"]: f for f in inventory["families"]}
    out_dir = Path(args.out_dir).resolve()
    scratch = out_dir / "scratch"
    for d in ("native", "derived", "scratch"):
        (out_dir / d).mkdir(parents=True, exist_ok=True)
    ledger_path = out_dir / "ledger.jsonl"
    done = {}
    if ledger_path.exists():
        done, stale = reusable(ledger_path.read_text().splitlines(), inventory, out_dir)
        for name, reason in sorted(stale.items()):
            print(f"reprocessing {name}: {reason}", flush=True)

    # Text kernels first: frame names for reduced segments' reference frames.
    text = [e for e in inventory["files"] if e["kind"] not in ("SPK", "CK", "BPCK", "DSK")]
    for e in text:
        if e["name"] not in done:
            rec = process(e, None, out_dir, scratch)
            with open(ledger_path, "a") as f:
                f.write(json.dumps(rec) + "\n")
            done[e["name"]] = rec
    text_paths = [out_dir / "native" / e["name"] for e in text]

    want = set(args.families.split(",")) if args.families else None
    only = set(args.only.split(",")) if args.only else None
    todo = [e for e in inventory["files"] if e["name"] not in done
            and (want is None or e.get("family") in want or e["kind"] not in ("SPK", "CK"))
            and (only is None or e["name"] in only)]
    if args.limit:
        todo = todo[:args.limit]
    print(f"{len(done)} done, {len(todo)} to process with {args.workers} workers", flush=True)
    failures = 0
    with ProcessPoolExecutor(args.workers, initializer=worker_init, initargs=(text_paths,)) as pool:
        futures = {pool.submit(process, e, families.get(e.get("family")), out_dir, scratch): e for e in todo}
        for n, fut in enumerate(as_completed(futures), 1):
            e = futures[fut]
            try:
                rec = fut.result()
            except Exception as err:  # noqa: BLE001 -- reported, the run goes on
                failures += 1
                print(f"[{n}/{len(todo)}] FAILED {e['name']}: {err}", flush=True)
                continue
            with open(ledger_path, "a") as f:
                f.write(json.dumps(rec) + "\n")
            if not rec.get("valid", True):
                failures += 1
            out = rec["output"]
            extra = ""
            if rec["publish"] != "native":
                kept = sum(s["kept"] for s in rec["segments"])
                total = sum(s["records"] for s in rec["segments"])
                worst = (rec["cspice"]["arcsec"] or {}).get("max", 0)
                extra = (f" kept {kept}/{total} ({kept / total:.4f}), cspice max {worst:.3f}\" "
                         f"{'ok' if rec['valid'] else 'INVALID'} {rec['seconds']}")
            print(f"[{n}/{len(todo)}] {e['name']} -> {out['name']} {out['bytes'] / 1e6:.1f} MB{extra}", flush=True)
    print(f"finished, {failures} failures", flush=True)
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
