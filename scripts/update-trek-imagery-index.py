#!/usr/bin/env python3
"""Snapshot Trek map-product inventories and their advertised services."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from http.client import HTTPException
import json
from pathlib import Path
import re
from urllib.error import URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import urlopen

ROOT = "https://trek.nasa.gov"
DIRECTORY = ROOT + "/tiles/apidoc/config/"
OUTPUT = Path(__file__).resolve().parents[1] / "apps/viewer/src/imagery-providers/trek-index"
BODIES = "bennu callisto ceres europa ganymede io mars mercury phobos ryugu titan venus vesta".split()
ICY_MOONS = "dione iapetus mimas phoebe rhea tethys".split()
CALLISTO = ROOT + "/callisto/TrekServices/api/products/callisto/"
TILE_PATH = re.compile(r"/tiles/([A-Za-z]+)/(EQ|NP|SP)/[\w.-]+", re.ASCII)
PAGE_SIZE = 100


def fetch(url):
    if urlsplit(url).netloc != "trek.nasa.gov":
        raise ValueError("Expected a NASA Trek metadata URL")
    with urlopen(url, timeout=20) as response:
        raw = response.read(16 * 1024 * 1024 + 1)
    if len(raw) > 16 * 1024 * 1024:
        raise ValueError("Trek metadata exceeded the byte budget")
    return json.loads(raw)


def pages(url, filters):
    records = []
    total = None
    while total is None or len(records) < total:
        offset = len(records)
        response = fetch(url + "?" + urlencode({**filters, "start": offset, "rows": PAGE_SIZE}))["response"]
        docs = response["docs"]
        if response["start"] != offset or (not docs and offset < response["numFound"]):
            raise ValueError(f"Unexpected Trek pagination at {url}")
        if total is not None and response["numFound"] != total:
            raise ValueError(f"Trek inventory changed during pagination at {url}")
        total = response["numFound"]
        records.extend(docs)
        if len(records) > total:
            raise ValueError(f"Unexpected Trek product count at {url}")
    return records


def index_base(body):
    return ROOT + ("/TrekServices/ws/index/bennu/" if body == "bennu" else f"/{body}/TrekServices/ws/index/")


def trim(doc):
    fields = ("item_UUID", "productLabel", "title", "description", "productCat1", "productCat2",
              "productType", "mission", "instrument", "ProducerFullName", "resolution", "resolutionUnit",
              "trekProjection", "dataProjection", "trekBbox", "bbox", "serviceTypes", "thumbnailURLDir")
    kept = {field: doc[field] for field in fields if field in doc}
    kept["description"] = str(kept.get("description") or "")[:512]
    return kept


def resolve(body, doc):
    result = trim(doc)
    uuid = doc["item_UUID"]
    url = CALLISTO + "services/" + uuid if body == "callisto" else index_base(body) + "getLayerServices?" + urlencode({"uuid": uuid})
    try:
        services = fetch(url)["response"]["docs"]
    except (HTTPException, URLError, OSError, ValueError, KeyError):
        result["serviceStatus"] = "unresolved"
        return result
    return attach_services(body, result, [row for row in services if row.get("item_UUID") == uuid])


def attach_services(body, result, services):
    protocols = sorted({row["protocol"] for row in services if row.get("protocol")})
    rasters = []
    for row in services:
        endpoint = urlsplit(row.get("endPoint") or "")
        path = endpoint.path.rstrip("/")
        tile = TILE_PATH.fullmatch(path)
        if (row.get("protocol") == "WMTS" and (row.get("wmts_mode") or row.get("mode")) == "rest"
                and endpoint.scheme == "https" and endpoint.netloc == "trek.nasa.gov"
                and tile and tile[1].lower() == body and row.get("layerId")):
            rasters.append((tile[2] != "EQ", path, row["layerId"], row.get("serviceType", "")))
    if rasters:
        _, path, layer, service_type = min(rasters)
        result.update(tilePath=path, layerId=layer, serviceType=service_type)
    elif protocols:
        result["serviceStatus"] = "unsupported"
    else:
        result["serviceStatus"] = "unresolved"
    if protocols:
        result["protocols"] = protocols
    return result


def inventory(body, config, grouped):
    filters = {"facetKeys": "itemType", "facetValues": "product"}
    if body == "callisto":
        eq = pages(CALLISTO + "EQ/product/", {})
        polar = pages(CALLISTO + "NP/product/", {})
        return eq + polar, f"Callisto frontend EQ ({len(eq)}) and combined polar ({len(polar)}) product endpoints"
    if body in ICY_MOONS:
        return grouped[body], "Grouped Icy Moons WMTS directory"
    base = index_base(body)
    if body == "titan":
        proj = config[body]["projections"]["equirectangular"]
        return pages(base + "eq/listVisibleLayers", {"proj": proj}), "Titan portal visible layers (excludes raw observation archive)"
    eq = pages(base + "eq/searchItems", filters)
    polar = []
    if body in {"mars", "mercury", "vesta"}:
        proj = config[body]["projections"]["northpole"]
        polar = pages(base + "polar/searchItems", {**filters, "proj": proj})
    return eq + polar, f"Trek product search EQ ({len(eq)})" + (f" and combined polar ({len(polar)})" if polar else "")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--date", required=True, type=date.fromisoformat, help="UTC snapshot date as YYYY-MM-DD")
    parser.add_argument("--body", action="append", choices=BODIES + ICY_MOONS, help="Refresh only the selected bodies")
    args = parser.parse_args()
    config = fetch(DIRECTORY + "config.json")
    grouped = {body: [] for body in ICY_MOONS}
    for group in fetch(DIRECTORY + "icymoonLayerList.json").values():
        for doc in group["layers"]:
            for service in doc["services"]:
                path = urlsplit(service.get("endPoint") or "").path.rstrip("/")
                tile = TILE_PATH.fullmatch(path)
                if not tile or tile[1].lower() not in grouped:
                    continue
                label = path.rsplit("/", 1)[-1]
                item = {**doc, "item_UUID": f"{tile[2]}/{label}", "itemType": "product"}
                item["bbox"] = ",".join(str(doc["bounding"][key]) for key in ("leftbc", "bottombc", "rightbc", "topbc"))
                grouped[tile[1].lower()].append(item)
                break

    OUTPUT.mkdir(exist_ok=True)
    with ThreadPoolExecutor(max_workers=10) as workers:
        for body in args.body or sorted(BODIES + ICY_MOONS):
            raw, source = inventory(body, config, grouped)
            unique = {doc["item_UUID"]: doc for doc in raw if doc.get("itemType") == "product"}
            if body in ICY_MOONS:
                docs = [attach_services(body, trim(doc), doc["services"]) for doc in unique.values()]
            else:
                docs = list(workers.map(lambda doc: resolve(body, doc), unique.values()))
            encoded = ",\n".join(json.dumps(doc, ensure_ascii=False, separators=(",", ":")) for doc in docs)
            header = json.dumps({"date": str(args.date), "source": source, "upstreamRecords": len(raw)}, ensure_ascii=False)
            target = OUTPUT / f"{body}.json"
            temporary = target.with_suffix(".tmp")
            temporary.write_text(header[:-1] + ',"products":[\n' + encoded + '\n]}\n', encoding="utf-8")
            temporary.replace(target)
            print(f"{body}: {len(docs)} indexed, {sum('tilePath' in doc for doc in docs)} REST WMTS", flush=True)


if __name__ == "__main__":
    main()
