#!/usr/bin/env python3
"""Ask Cosmolabe for a synthetic exposure from Python and read what comes back.

Standard library only. The request goes in on stdin; the picture and the JSON
beside it come back as files, and one JSON object on stdout says how it went.

    python3 examples/capture-host/capture_host.py exposure.png

See docs/capture.md.
"""
import hashlib
import json
import struct
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]

REQUEST = {
    "version": 1,
    "mode": "instrument",
    "catalog": str(ROOT / "apps/viewer/test-catalogs/fixtures/capture/spheres.json"),
    "exposure": {"utc": "2026-03-20T12:00:00.000Z"},
    "target": "Anchor",
    "camera": {"widthPx": 512, "heightPx": 512, "fovDeg": [30, 30]},
    "pose": {
        "source": "explicit",
        "frame": "J2000",
        "center": "Anchor",
        "positionKm": [10000, 0, 0],
        "cameraToFrame": [0.5, -0.5, -0.5, 0.5],
    },
    "ids": {"request": "example-1"},
}


class CaptureFailed(Exception):
    """No picture was written; `exit_code` and `missing` say why (docs/capture.md)."""

    def __init__(self, exit_code, error):
        super().__init__(f"{error['code']}: {error['message']}")
        self.exit_code = exit_code
        self.missing = error["missing"]


def capture(request, out, *flags):
    """Run one capture. Returns the PNG's bytes and the JSON beside it."""
    run = subprocess.run(
        ["node", str(ROOT / "scripts/capture.mjs"), request["mode"], "--request", "-", "--out", str(out), *flags],
        input=json.dumps(request),
        stdout=subprocess.PIPE,  # progress on stderr stays visible
        text=True,
    )
    result = json.loads(run.stdout)
    if run.returncode != 0:
        raise CaptureFailed(run.returncode, result["error"])
    png = Path(result["image"]["path"]).read_bytes()
    record = json.loads(Path(result["sidecar"]).read_text(encoding="utf-8"))
    if hashlib.sha256(png).hexdigest() != record["image"]["sha256"]:
        raise RuntimeError("the picture is not the one its JSON describes")
    return png, record


def main():
    out = Path(sys.argv[1] if len(sys.argv) > 1 else "exposure.png")
    try:
        png, record = capture(REQUEST, out, "--overwrite")
    except CaptureFailed as failure:
        print(failure, failure.missing, file=sys.stderr)
        return failure.exit_code
    width, height = struct.unpack(">II", png[16:24])
    print(json.dumps({
        "size": [width, height],
        "kind": record["kind"],
        "status": record["status"],
        "epoch": record["epoch"]["actual"]["utc"],
        "ids": record["ids"],
        "limitations": len(record["limitations"]),
    }))
    return 0


if __name__ == "__main__":
    sys.exit(main())
