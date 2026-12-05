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

INDEX = Path(__file__).resolve().parents[1] / "apps/viewer/src/imagery-providers/trek-index"
ORIGIN = "http://localhost:5173"
MAX_XML_BYTES = 12 * 1024 * 1024
NASA = "https://trek.nasa.gov"
RASTER_FORMATS = {"image/png", "image/jpeg", "image/webp"}
REGISTERED = {
    "callisto": {"IAU2000::50400"}, "dione": {"::60400"}, "europa": {"EPSG::104915"},
    "ganymede": {"OGC:2:84"}, "io": {"IAU2000::50100"}, "mars": {"EPSG::104905"},
    "mercury": {"IAU2000::19900"}, "mimas": {"::60100"}, "rhea": {"::60500"},
    "tethys": {"::60300"}, "titan": {"IAU2000::60600", "EPSG::104943"}, "venus": {"EPSG::104902"},
}
SURFACE_MAPPING_PENDING = {"bennu", "phobos", "vesta", "ryugu", "phoebe"}
METADATA_CRS = {"titan": "IAU2000::60600", "ganymede": "IAU2015::50300"}


def excluded(body, record):
    path = record.get("tilePath") or ""
    crs = record.get("trekProjection") or record.get("dataProjection") or ""
    if re.search(r"/(?:NP|SP)/|(?:northpole|southpole|::504(?:30|35))$", path + " " + crs, re.I):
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
        protocols = record.get("protocols") or []
        return "unsupported service (" + ", ".join(protocols) + ")" if protocols else "unresolved service"
    if body in SURFACE_MAPPING_PENDING:
        return "surface mapping pending"
    if body not in REGISTERED:
        return "body registration pending"
    if body in METADATA_CRS and crs != "urn:ogc:def:crs:" + METADATA_CRS[body]:
        return "body-specific source metadata missing"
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
                     if node.findtext("{*}Identifier") == record["layerId"])
        matrices = next(node for node in root.findall(".//{*}Contents/{*}TileMatrixSet")
                        if node.findtext("{*}Identifier") == "default028mm")
        links = layer.findall("{*}TileMatrixSetLink/{*}TileMatrixSet")
        if not any(link.text == "default028mm" for link in links):
            return body, "unlinked matrix set"
        levels = matrices.findall("{*}TileMatrix")
        if not levels:
            return body, "empty matrix set"
        reference_radius = None
        for matrix in levels:
            origin = tuple(map(float, matrix.findtext("{*}TopLeftCorner").split()))
            scale = float(matrix.findtext("{*}ScaleDenominator")) * 0.00028
            cols, rows, width, height = (float(matrix.findtext("{*}" + field))
                                         for field in ("MatrixWidth", "MatrixHeight", "TileWidth", "TileHeight"))
            pixel_width, pixel_height = cols * width, rows * height
            radii = (scale * pixel_width / (2 * math.pi), scale * pixel_height / math.pi)
            reference_radius = radii[0] if reference_radius is None else reference_radius
            if origin != (-180, 90) or not math.isfinite(reference_radius) or abs(reference_radius - 6371000) > 50:
                return body, "incompatible angular grid"
            for radius, pixels in zip(radii, (pixel_width, pixel_height)):
                error = abs(radius / reference_radius - 1)
                if not math.isfinite(error) or error > 5e-8 or error * pixels > 0.125:
                    return body, "incompatible angular grid"
        formats = sorted({node.get("format") for node in layer.findall("{*}ResourceURL")
                          if node.get("resourceType") == "tile" and node.get("format") in RASTER_FORMATS})
        if not formats:
            return body, "no REST raster format"
        crs = matrices.findtext("{*}SupportedCRS")
        if crs not in {"urn:ogc:def:crs:" + suffix for suffix in REGISTERED[body]}:
            return body, "unregistered CRS (" + str(crs) + ")"
        return body, f'{crs} ({", ".join(formats)})'
    except (XML.ParseError, AttributeError, TypeError, ValueError, StopIteration):
        return body, "incompatible capabilities"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--body", action="append", help="Body to audit, repeat to select several")
    args = parser.parse_args()
    selected = set(args.body or ())
    bodies = {path.stem: json.loads(path.read_text()) for path in sorted(INDEX.glob("*.json"))
              if not selected or path.stem in selected}
    rows = [(body, doc) for body, index in bodies.items() for doc in index["products"]]
    with ThreadPoolExecutor(max_workers=10) as workers:
        totals = {body: Counter() for body in bodies}
        for body, result in workers.map(audit, rows):
            totals[body][result] += 1
    summaries = {}
    for body, index in bodies.items():
        products = index["products"]
        status = Counter(doc.get("serviceStatus", "REST WMTS") for doc in products)
        summaries[body] = {"source": index["source"], "upstreamRecords": index["upstreamRecords"],
                           "indexed": len(products), "services": status,
                           "compatibleRasters": sum(count for label, count in totals[body].items() if label.startswith("urn:")),
                           "compatibility": totals[body]}
    print(json.dumps(summaries, indent=2))


if __name__ == "__main__":
    main()
