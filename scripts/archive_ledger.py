"""When a ledger record of scripts/build-archive-kernels.py may be reused (#486 review).

A record is reused only while it still describes the current inventory entry
and reduction policy: the same source (URL, size and, where the inventory
records one, hash), the same publication mode and tolerance, the same output
name and reducer version, and an output file whose size and sha256 match the
record. Anything else is stale and the file is processed again. Older records
without a reducer version are accepted when everything else matches, so a
verified dataset does not have to be rebuilt.

scripts/lib/archive-ledger.mjs applies the same rules when publishing.
Standard library only, so it can be tested without SpiceyPy.
"""
import hashlib
import json
from pathlib import Path

# Bump when scripts/ck_thinning.py changes what a reduction produces.
REDUCER_VERSION = 1
CHUNK = 1 << 20


def derived_name(name, family):
    stem, ext = name.rsplit(".", 1)
    tag = "merged" if family.get("thinArcsec") in (None, 0) else f"thin{family['thinArcsec']:g}as"
    return f"{stem}.{tag}.{ext}"


def expected(entry, family):
    """Publication mode, tolerance and output name the current policy gives `entry`."""
    if family is None or family.get("publish") == "native":
        return {"publish": "native", "toleranceArcsec": 0, "output": entry["name"]}
    tolerance = family.get("thinArcsec") or 0
    return {"publish": "thinned" if tolerance else "merged", "toleranceArcsec": tolerance,
            "output": derived_name(entry["name"], family)}


def mismatch(rec, entry, family):
    """Why `rec` no longer describes `entry` under the current policy; None when it does."""
    if rec.get("valid") is False:
        return "the recorded output failed validation"
    if rec.get("url") != entry["url"]:
        return "the source URL changed"
    if rec.get("bytes") != entry.get("bytes"):
        return "the source size changed"
    if entry.get("sha256") and rec.get("sha256") != entry["sha256"]:
        return "the source hash changed"
    want = expected(entry, family)
    if rec.get("publish") != want["publish"]:
        return f"the publication mode changed ({rec.get('publish')} to {want['publish']})"
    if want["publish"] != "native":
        if (rec.get("toleranceArcsec") or 0) != want["toleranceArcsec"]:
            return f"the reduction tolerance changed ({rec.get('toleranceArcsec') or 0} to {want['toleranceArcsec']} arcsec)"
        if rec.get("reducer") not in (None, REDUCER_VERSION):
            return f"the reducer changed (version {rec.get('reducer')} to {REDUCER_VERSION})"
    if (rec.get("output") or {}).get("name") != want["output"]:
        return "the output name changed"
    return None


def file_sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(CHUNK), b""):
            digest.update(block)
    return digest.hexdigest()


def output_mismatch(rec, out_dir):
    """Why the output file on disk is not the one `rec` recorded; None when it is."""
    folder = "native" if rec["publish"] == "native" else "derived"
    path = Path(out_dir) / folder / rec["output"]["name"]
    if not path.exists():
        return "the output file is missing"
    if path.stat().st_size != rec["output"]["bytes"]:
        return "the output file size differs from the record"
    if file_sha256(path) != rec["output"]["sha256"]:
        return "the output file hash differs from the record"
    return None


def latest_records(lines):
    """The newest ledger record per file name (later lines supersede earlier ones)."""
    latest = {}
    for line in lines:
        if line.strip():
            rec = json.loads(line)
            latest[rec["name"]] = rec
    return latest


def reusable(ledger_lines, inventory, out_dir):
    """Records that can be reused as they are, and why each other recorded file is stale."""
    families = {f["id"]: f for f in inventory["families"]}
    entries = {e["name"]: e for e in inventory["files"]}
    done, stale = {}, {}
    for name, rec in latest_records(ledger_lines).items():
        entry = entries.get(name)
        if entry is None:
            continue
        reason = mismatch(rec, entry, families.get(entry.get("family"))) or output_mismatch(rec, out_dir)
        if reason:
            stale[name] = reason
        else:
            done[name] = rec
    return done, stale
