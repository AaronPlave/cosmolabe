#!/usr/bin/env python3
"""Survey the equatorial WMTS capabilities in the checked-in Trek snapshot."""
import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPException
import json
import math
from pathlib import Path
import re
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
import xml.etree.ElementTree as XML

INDEX = Path(__file__).resolve().parents[1] / "apps/viewer/src/imagery-providers/trek-index.json"
ORIGIN = "http://localhost:5173"
MAX_XML_BYTES = 12 * 1024 * 1024
NASA = "https://trek.nasa.gov"
RASTER_FORMATS = {"image/png", "image/jpeg", "image/webp"}


def excluded(body, record):
    path = record.get("tilePath") or ""
    crs = record.get("trekProjection") or record.get("dataProjection") or ""
    if re.search(r"/(?:NP|SP)/|(?:northpole|southpole)$", path + " " + crs, re.I):
        return "polar"
    tags = [str(record.get(key) or "") for key in ("productCat1", "productCat2", "productType")]
    title = record["title"]
    rendered = re.search(r"hill.?shad|shaded.?relief|colori[sz]ed|color.?slope", " ".join([title, *tags]), re.I)
    scalar = any(re.fullmatch(r"DEM|DTM|DSM|Elevation|Slope|ConfidenceRaw", tag, re.I) for tag in tags)
    scalar |= bool(re.search(r"\b(?:DEM|DTM|DSM)(?:\s+(?:Global|\d+mpp))?$", title, re.I))
    scalar |= any(re.fullmatch(r"Gravity|Reflectivity|Emissivity", tag, re.I) for tag in tags) and not re.search(r"\bColor\b|Colorized", title, re.I)
    if scalar and not rendered:
        return "scalar"
    if "Feature" in (record.get("serviceTypes") or []):
        return "vector"
    if not re.fullmatch(rf"/tiles/{re.escape(body)}/EQ/[\w.-]+", path, re.I | re.ASCII):
        return "no REST path"
    return None


def audit(row):
    body, record = row
    reason = excluded(body, record)
    if reason:
        return body, reason
    path = record["tilePath"]
    request = Request(NASA + path + "/1.0.0/WMTSCapabilities.xml", headers={"Origin": ORIGIN})
    try:
        with urlopen(request, timeout=10) as response:
            if response.headers.get("Access-Control-Allow-Origin") not in {"*", ORIGIN}:
                return body, "capabilities missing CORS"
            raw = response.read(MAX_XML_BYTES + 1)
    except HTTPError as error:
        return body, f"capabilities HTTP {error.code}"
    except (HTTPException, URLError, OSError):
        return body, "capabilities transport failure"

    try:
        if len(raw) > MAX_XML_BYTES or b"<!DOCTYPE" in raw.upper():
            return body, "unsupported XML"
        root = XML.fromstring(raw)
        layer = next(node for node in root.findall(".//{*}Contents/{*}Layer")
                     if node.findtext("{*}Identifier") == path.rsplit("/", 1)[-1])
        matrices = next(node for node in root.findall(".//{*}Contents/{*}TileMatrixSet")
                        if node.findtext("{*}Identifier") == "default028mm")
        links = layer.findall("{*}TileMatrixSetLink/{*}TileMatrixSet")
        if not any(link.text == "default028mm" for link in links):
            return body, "unlinked matrix set"
        levels = matrices.findall("{*}TileMatrix")
        if not levels:
            return body, "empty matrix set"
        for matrix in levels:
            origin = tuple(map(float, matrix.findtext("{*}TopLeftCorner").split()))
            scale = float(matrix.findtext("{*}ScaleDenominator")) * 0.00028
            cols, rows, width, height = (float(matrix.findtext("{*}" + field))
                                         for field in ("MatrixWidth", "MatrixHeight", "TileWidth", "TileHeight"))
            if origin != (-180, 90) or any(abs(value - 6371000) > 50 for value in
                                         (scale * cols * width / (2 * math.pi), scale * rows * height / math.pi)):
                return body, "incompatible angular grid"
        formats = sorted({node.get("format") for node in layer.findall("{*}ResourceURL")
                          if node.get("resourceType") == "tile" and node.get("format") in RASTER_FORMATS})
        if not formats:
            return body, "no REST raster format"
        return body, f'{matrices.findtext("{*}SupportedCRS")} ({", ".join(formats)})'
    except (XML.ParseError, AttributeError, TypeError, ValueError, StopIteration):
        return body, "incompatible capabilities"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--body", action="append", help="Body to audit, repeat to select several")
    args = parser.parse_args()
    bodies = json.loads(INDEX.read_text())["bodies"]
    selected = {body.lower() for body in args.body or bodies}
    rows = [(body, record) for body, products in bodies.items() if body in selected for record in products]
    with ThreadPoolExecutor(max_workers=8) as workers:
        totals = {body: Counter() for body in bodies if body in selected}
        for body, result in workers.map(audit, rows):
            totals[body][result] += 1
    print(json.dumps(totals, indent=2))


if __name__ == "__main__":
    main()
