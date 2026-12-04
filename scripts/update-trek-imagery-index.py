#!/usr/bin/env python3
"""Regenerate bounded NASA Trek discovery metadata for cross-origin restricted portals."""
import argparse
import json
import re
import tempfile
from pathlib import Path
from urllib.parse import urlencode, urlsplit
from urllib.request import urlopen

ROOT = "https://trek.nasa.gov"
DIRECTORY = ROOT + "/tiles/apidoc/config/"
OUTPUT = Path(__file__).resolve().parents[1] / "apps/viewer/src/imagery-providers/trek-index.json"
MAX_BYTES = 8 * 1024 * 1024
TILE_PATH = re.compile(r"(/tiles/([A-Za-z]+)/((?:EQ|NP|SP))/[\w.-]+)/thumbnail/", re.ASCII)
BODY_LIMITS = dict(mars=240, titan=16, vesta=24, ceres=16, mercury=64, europa=48, ganymede=16,
                   io=16, phobos=24, venus=32, bennu=24, ryugu=24)


def fetch(url):
    if urlsplit(url).netloc != "trek.nasa.gov":
        raise ValueError("Expected a NASA Trek metadata URL")
    with urlopen(url, timeout=20) as response:
        raw = response.read(MAX_BYTES + 1)
    if len(raw) > MAX_BYTES:
        raise ValueError("Trek metadata exceeded the byte budget")
    return json.loads(raw)


def products(url, limit, filters):
    result = []
    start = 0
    while start < limit:
        size = min(24, limit - start)
        response = fetch(url + "?" + urlencode({**filters, "start": start, "rows": size}))["response"]
        docs = response["docs"]
        if response["start"] != start or len(docs) > size:
            raise ValueError(f"Unexpected Trek pagination at {url}")
        if not docs:
            if start < response["numFound"]:
                raise ValueError(f"Missing Trek results at {url}")
            break
        result.extend(docs)
        start += len(docs)
        if start >= response["numFound"]:
            break
    return result


def trim(doc):
    fields = ("item_UUID", "productLabel", "title", "description", "productCat1", "productCat2",
              "productType", "mission", "instrument", "ProducerFullName", "resolution", "resolutionUnit",
              "trekProjection", "dataProjection", "trekBbox", "bbox", "serviceTypes")
    kept = {field: doc[field] for field in fields if field in doc}
    kept["description"] = str(kept.get("description") or "")[:512]
    thumbnail = urlsplit(doc.get("thumbnailURLDir") or "")
    tile = TILE_PATH.match(thumbnail.path) if thumbnail.netloc == "trek.nasa.gov" else None
    if tile:
        kept["tilePath"] = tile[1]
        kept["thumbnailURLDir"] = ROOT + thumbnail.path
    return kept


def prefer_rasters(docs, limit):
    """Keep the initial sample and replace less useful overflow with likely raster layers."""
    unique = {str(doc["item_UUID"]): trim(doc) for doc in docs if doc.get("itemType") == "product"}
    initial = list(unique.items())[:limit]
    overflow = list(unique.items())[limit:]

    def raster(entry):
        item = entry[1]
        categories = [item.get(field, "") for field in ("productCat1", "productCat2", "productType")]
        shaded = re.search(r"hill.?shad|shaded.?relief|colori[sz]ed|color.?slope", str(item.get("title") or ""), re.I)
        return ("/EQ/" in item.get("tilePath", "") and "Feature" not in (item.get("serviceTypes") or [])
                and (shaded or not any(isinstance(value, str) and re.fullmatch(
                    r"DEM|DTM|DSM|Elevation|Slope|ConfidenceRaw", value, re.I) for value in categories)))

    # Keep some unsupported entries so users can find and inspect their metadata.
    replacements = iter(entry for entry in overflow if raster(entry))
    unsupported = 0
    for i, entry in enumerate(initial):
        if not raster(entry):
            unsupported += 1
            if unsupported > max(4, limit // 4):
                initial[i] = next(replacements, entry)
    return dict(initial)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--date", required=True, help="UTC snapshot date as YYYY-MM-DD")
    args = parser.parse_args()
    from datetime import date
    date.fromisoformat(args.date)
    config = fetch(DIRECTORY + "config.json")
    bodies = {}
    for body, limit in BODY_LIMITS.items():
        base = ROOT + f"/{body}/TrekServices/ws/index"
        if body == "bennu":
            base = ROOT + "/TrekServices/ws/index/bennu"
        prefer = body in {"mars", "mercury"}
        docs = products(base + "/eq/searchItems", limit * (2 if prefer else 1),
                        {"facetKeys": "itemType", "facetValues": "product"})
        bodies[body] = prefer_rasters(docs, limit) if prefer else {
            doc["item_UUID"]: trim(doc) for doc in docs if doc.get("itemType") == "product"
        }
        if body in {"mars", "mercury", "vesta"}:
            polar = products(base + "/polar/searchItems", 24, {"facetKeys": "itemType", "facetValues": "product",
                             "proj": config[body]["projections"]["northpole"]})
            bodies[body].update({doc["item_UUID"]: trim(doc) for doc in polar if doc.get("itemType") == "product"})
    for group in fetch(DIRECTORY + "icymoonLayerList.json").values():
        for doc in group["layers"]:
            item = trim(doc)
            path = item.get("tilePath", "")
            if not path:
                raise ValueError("Icy Moons directory record is missing its product path")
            _, _, body, projection, label = path.split("/")
            # The directory reuses UUIDs across different bodies and products.
            item["item_UUID"] = f"{projection}/{label}"
            item["bbox"] = ",".join(str(doc["bounding"][key]) for key in ("leftbc", "bottombc", "rightbc", "topbc"))
            if any(s.get("protocol") == "WMTS" and s.get("mode") == "rest"
                   and s.get("endPoint", "").rstrip("/") == ROOT + path for s in doc["services"]):
                bodies.setdefault(body.lower(), {})[item["item_UUID"]] = item
    # Callisto's current frontend uses a separate product API. Retain the
    # published basemap records even when broader product search is unavailable.
    callisto = fetch(ROOT + "/callisto/configs/callisto_basemaps.json")
    bodies["callisto"] = {
        doc["uuid"]: {"item_UUID": doc["uuid"], "productLabel": doc["productLabel"],
                      "title": doc["productLabel"].replace("_", " "),
                      "tilePath": f'/tiles/Callisto/{doc["projection"]}/{doc["productLabel"]}'}
        for group in callisto["basemaps"].values() for doc in group
    }
    groups = []
    for body, docs in sorted(bodies.items()):
        encoded = ",\n".join(json.dumps(doc, ensure_ascii=False, separators=(",", ":")) for doc in docs.values())
        groups.append(json.dumps(body) + ":[\n" + encoded + "\n]")
        print(f"{body}: {len(docs)} records")
    contents = '{"date":' + json.dumps(args.date) + ',"bodies":{\n' + ",\n".join(groups) + "\n}}\n"
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=OUTPUT.parent, delete=False) as out:
        temporary = Path(out.name)
    try:
        temporary.write_text(contents, encoding="utf-8")
        temporary.chmod(0o644)
        temporary.replace(OUTPUT)
    finally:
        temporary.unlink(missing_ok=True)



if __name__ == "__main__":
    main()
