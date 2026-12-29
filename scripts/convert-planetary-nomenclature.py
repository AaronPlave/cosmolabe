#!/usr/bin/env python3
"""Bounded offline KML/KMZ point-placemark -> planetary GeoJSON catalog converter.

This intentionally does not claim that a KML point describes a feature boundary,
terrain height, or a precisely surveyed location. Only one Point per Placemark
is supported. The resulting catalog uses the existing geographicLayers contract.
No network access, dependencies, or ingestion service is needed.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
from pathlib import Path, PurePosixPath
import re
import sys
import xml.etree.ElementTree as ET
from xml.parsers import expat
import zipfile

MAX_ARCHIVE_BYTES = 32 * 1024 * 1024
MAX_XML_BYTES = 16 * 1024 * 1024
MAX_ARCHIVE_FILES = 128
MAX_PLACEMARKS = 50_000
MAX_FIELDS = 64
MAX_FIELD_CHARS = 2048
# Leave headroom under the geographic loader's 2 MiB decoded/source budget.
MAX_GEOJSON_BYTES = 1_800_000
MAX_CATALOG_GEOJSON_BYTES = 7_500_000  # loader caps all sources in a catalog at 8 MiB
MAX_FEATURES_PER_FILE = 4_000


def local(tag: str) -> str:
    return tag.rsplit('}', 1)[-1]


def children(el: ET.Element, tag: str) -> list[ET.Element]:
    return [c for c in el if local(c.tag) == tag]


def child_text(el: ET.Element, tag: str) -> str:
    for c in children(el, tag):
        return (c.text or '').strip()
    return ''


def input_kml(path: Path) -> bytes:
    if path.stat().st_size > MAX_ARCHIVE_BYTES:
        raise ValueError('Input exceeds the 32 MiB file limit')
    if path.suffix.lower() == '.kml':
        data = path.read_bytes()
    elif path.suffix.lower() == '.kmz':
        with zipfile.ZipFile(path) as archive:
            members = archive.infolist()
            if len(members) > MAX_ARCHIVE_FILES:
                raise ValueError('KMZ has too many archive entries')
            for info in members:
                name = PurePosixPath(info.filename.replace('\\', '/'))
                if name.is_absolute() or '..' in name.parts or info.filename.startswith('\\'):
                    raise ValueError('Unsafe KMZ member path')
                if (info.external_attr >> 16) & 0o170000 == 0o120000:
                    raise ValueError('KMZ symlinks are unsupported')
                if info.file_size > MAX_XML_BYTES or (info.file_size > 0 and info.file_size > max(1, info.compress_size) * 150):
                    raise ValueError('Oversized or suspicious KMZ member')
            candidates = [i for i in members if not i.is_dir() and i.filename.lower().endswith('.kml')]
            if len(candidates) != 1:
                raise ValueError('KMZ must contain exactly one KML document')
            data = archive.read(candidates[0])
    else:
        raise ValueError('Expected .kml or .kmz input')
    if len(data) > MAX_XML_BYTES:
        raise ValueError('KML exceeds the 16 MiB XML limit')
    validate_xml(data)
    return data


def validate_xml(data: bytes) -> None:
    """Expat detects declarations after decoding, including UTF-16 input."""
    parser = expat.ParserCreate()
    def reject(*_args):
        raise ValueError('DTD and entity declarations are not allowed in KML')
    parser.StartDoctypeDeclHandler = reject
    parser.EntityDeclHandler = reject
    parser.ExternalEntityRefHandler = reject
    depth = 0
    elements = 0
    def start(_name, _attributes):
        nonlocal depth, elements
        depth += 1
        elements += 1
        if depth > 64 or elements > 300_000:
            raise ValueError('KML exceeds the XML depth/element limit')
    def end(_name):
        nonlocal depth
        depth -= 1
    parser.StartElementHandler = start
    parser.EndElementHandler = end
    try:
        parser.Parse(data, True)
    except expat.ExpatError as exc:
        raise ValueError(f'Invalid KML XML: {exc}') from exc


def source_fields(placemark: ET.Element) -> dict[str, str]:
    result: dict[str, str] = {}
    for node in placemark.iter():
        tag = local(node.tag)
        if tag not in ('SimpleData', 'Data'):
            continue
        name = node.attrib.get('name', '').strip()
        if not name or len(name) > 128 or len(result) >= MAX_FIELDS:
            continue
        value = child_text(node, 'value') if tag == 'Data' else (node.text or '').strip()
        if value:
            result[name] = value[:MAX_FIELD_CHARS]
    return result


def lookup(fields: dict[str, str], keys: tuple[str, ...]) -> str:
    by_name = {re.sub(r'[^a-z0-9]', '', k.lower()): v for k, v in fields.items()}
    for key in keys:
        value = by_name.get(re.sub(r'[^a-z0-9]', '', key.lower()), '').strip()
        if value:
            return value
    return ''


def point_position(pm: ET.Element, domain: str) -> list[float] | None:
    # MultiGeometry/LineString/Polygon are not reduced to invented centroids.
    geometries = [node for node in pm.iter() if local(node.tag) in ('Point', 'LineString', 'Polygon', 'MultiGeometry', 'Model', 'Track', 'MultiTrack')]
    if len(geometries) != 1 or local(geometries[0].tag) != 'Point':
        return None
    raw = child_text(geometries[0], 'coordinates').split()
    if len(raw) != 1:
        return None
    coords = raw[0].split(',')
    if len(coords) not in (2, 3):
        return None
    try:
        lon, lat = map(float, coords[:2])
    except ValueError:
        return None
    if not all(map(math.isfinite, (lon, lat))) or abs(lat) > 90:
        return None
    if (domain == '0..360' and not 0 <= lon <= 360) or (domain == '-180..180' and not -180 <= lon <= 180):
        return None
    # Keep declared source convention verbatim; the loader owns conversion.
    # Do not pass KML Z: it may represent zero, ellipsoid height, or another
    # altitude mode, and the geographic importer requires an explicit datum.
    return [lon, lat]


def load_decisions(path: Path | None) -> dict:
    """Reviewed choices for one body's archive: which of several records to keep,
    which IDs to leave out, and how well the points match the drawn map."""
    if path is None:
        return {}
    data = json.loads(path.read_text(encoding='utf-8'))
    if not isinstance(data, dict) or set(data) - {'note', 'sourceSha256', 'keep', 'omit', 'registration'}:
        raise ValueError('Decisions file may only hold note, sourceSha256, keep, omit and registration')
    if set(data.get('keep', {})) & set(data.get('omit', {})):
        raise ValueError('An ID cannot be both kept and omitted')
    return data


def to_features(xml: bytes, domain: str, decisions: dict | None = None) -> tuple[list[dict], dict[str, int]]:
    decisions = decisions or {}
    keep, omit = decisions.get('keep', {}), decisions.get('omit', {})
    validate_xml(xml)
    try:
        root = ET.fromstring(xml)
    except ET.ParseError as exc:
        raise ValueError(f'Invalid KML XML: {exc}') from exc
    if local(root.tag) != 'kml':
        raise ValueError('Expected a KML root element')
    placemarks = (node for node in root.iter() if local(node.tag) == 'Placemark')
    features: list[dict] = []
    skipped = {'unnamed': 0, 'non_point_or_invalid_coordinate': 0, 'duplicate': 0, 'longitude_domain_mismatch': 0}
    if omit:
        skipped['omitted_by_decision'] = 0
    by_id: dict[str, dict] = {}
    used: set[str] = set()
    for count, pm in enumerate(placemarks, 1):
        if count > MAX_PLACEMARKS:
            raise ValueError('KML exceeds the placemark limit')
        fields = source_fields(pm)
        name = (child_text(pm, 'name') or lookup(fields, ('Feature_Name', 'Feature Name', 'Name'))).strip()
        if not name:
            skipped['unnamed'] += 1
            continue
        if len(name) > 512:
            skipped['unnamed'] += 1
            continue
        coords = point_position(pm, domain)
        if coords is None:
            other = '-180..180' if domain == '0..360' else '0..360'
            skipped['longitude_domain_mismatch' if point_position(pm, other) is not None else 'non_point_or_invalid_coordinate'] += 1
            continue
        kind = lookup(fields, ('Feature_Type', 'Feature Type', 'Type', 'FeatureClass'))
        # USGS Placemark IDs are row numbers, whereas its Feature URL is durable.
        link_id = re.fullmatch(r'https?://planetarynames\.wr\.usgs\.gov/Feature/(\d+)/?', lookup(fields, ('link',)))
        official_id = lookup(fields, ('Feature_ID', 'Feature ID', 'Gazetteer_ID', 'Gazetteer ID', 'ID')) or (link_id[1] if link_id else pm.attrib.get('id', '').strip())
        fallback = hashlib.sha256(json.dumps([name, kind, coords], ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()[:20]
        place_id = f'gazetteer:{official_id}' if official_id and len(official_id) <= 128 else f'gazetteer:anchor:{fallback}'
        if place_id in omit:
            skipped['omitted_by_decision'] += 1
            used.add(place_id)
            continue
        if place_id in keep and coords != keep[place_id]['coordinates']:
            skipped['duplicate'] += 1
            continue
        if place_id in keep:
            used.add(place_id)
        props = {
            'name': name, 'placeKind': 'nomenclature',
            'coordinateRole': 'source-placemark-anchor',
            'sourceFields': fields,
        }
        if kind:
            props['featureClass'] = kind
        feature = {'type': 'Feature', 'id': place_id, 'properties': props, 'geometry': {'type': 'Point', 'coordinates': coords}}
        if place_id in by_id:
            # An exact copy is harmless. Different records under one ID need a
            # reviewed choice: file order says nothing about which is current.
            if by_id[place_id] != feature:
                raise ValueError(f'{place_id} ({name}) has several different records; choose one in a --decisions file')
            skipped['duplicate'] += 1
            continue
        by_id[place_id] = feature
        features.append(feature)
    unused = (set(keep) | set(omit)) - used
    if unused:
        raise ValueError(f'Decisions name records the archive does not hold: {sorted(unused)}')
    return features, skipped


def serialized(features: list[dict]) -> bytes:
    return (json.dumps({'type': 'FeatureCollection', 'features': features}, ensure_ascii=False, separators=(',', ':')) + '\n').encode('utf-8')


def chunks(features: list[dict]) -> list[bytes]:
    # Compute incremental size in O(n). Re-serializing the entire accumulated
    # feature list on every iteration is quadratic for full-body gazetteers.
    groups: list[bytes] = []
    current: list[dict] = []
    size = len(serialized([]))
    empty = size
    total_bytes = 0
    for feature in features:
        feature_size = len(json.dumps(feature, ensure_ascii=False, separators=(',', ':')).encode('utf-8'))
        candidate = size + (1 if current else 0) + feature_size
        if candidate > MAX_GEOJSON_BYTES or len(current) >= MAX_FEATURES_PER_FILE:
            if not current:
                raise ValueError(f'Feature {feature["id"]} exceeds the per-layer size budget')
            payload = serialized(current)
            groups.append(payload)
            total_bytes += len(payload)
            current = []
            size = empty
            candidate = size + feature_size
        if candidate > MAX_GEOJSON_BYTES:
            raise ValueError(f'Feature {feature["id"]} exceeds the per-layer size budget')
        current.append(feature)
        size = candidate
    if current:
        payload = serialized(current)
        groups.append(payload)
        total_bytes += len(payload)
    if len(groups) > 16 or total_bytes > MAX_CATALOG_GEOJSON_BYTES:
        raise ValueError('Nomenclature exceeds the viewer catalog budget (16 layers/8 MiB); split into separate body/region catalogs')
    return groups


def parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('input', type=Path, help='Downloaded per-body point-placemark .kml or .kmz')
    p.add_argument('--output-catalog', type=Path, required=True, help='Write catalog descriptor and adjacent GeoJSON chunks here')
    p.add_argument('--body', required=True, help='Body name in the scene (for example Mars or Moon)')
    p.add_argument('--latitude', required=True, choices=['planetocentric', 'planetographic'])
    p.add_argument('--longitude-direction', required=True, choices=['east', 'west'])
    p.add_argument('--longitude-domain', required=True, choices=['0..360', '-180..180'])
    shape = p.add_mutually_exclusive_group(required=True)
    shape.add_argument('--sphere-radius-km', type=float)
    shape.add_argument('--ellipsoid-radii-km', type=float, nargs=3, metavar=('A', 'B', 'C'))
    p.add_argument('--frame', help='Verified physical body-fixed frame (for example MOON_ME_DE421); never inferred from the body name')
    p.add_argument('--layer-id', help='Stable dataset identity; default uses body and input filename')
    p.add_argument('--attribution', default='User-supplied KML/KMZ placemarks')
    p.add_argument('--decisions', type=Path, help='JSON file with reviewed record choices and registration for this archive')
    p.add_argument('--source-url', default='', help='Download URL for provenance (not fetched)')
    return p


def convert(args: argparse.Namespace) -> dict:
    if args.input.resolve() == args.output_catalog.resolve() or (args.output_catalog.exists() and args.input.samefile(args.output_catalog)):
        raise ValueError('Input and output paths overlap')
    if not args.body.strip() or not args.attribution.strip():
        raise ValueError('Body and attribution cannot be empty')
    if args.sphere_radius_km is not None:
        r = args.sphere_radius_km
        if not math.isfinite(r) or r <= 0:
            raise ValueError('Radius must be positive and finite')
        shape = {'kind': 'sphere', 'radiusKm': r}
    else:
        a, b, c = args.ellipsoid_radii_km
        if not all(math.isfinite(v) and v > 0 for v in (a, b, c)) or a != b or c > a:
            raise ValueError('Only oblate ellipsoids [a,a,c] are supported by the current importer')
        shape = {'kind': 'ellipsoid', 'radiiKm': [a, b, c]}
    data = input_kml(args.input)
    decisions = load_decisions(getattr(args, 'decisions', None))
    if decisions.get('sourceSha256') not in (None, hashlib.sha256(args.input.read_bytes()).hexdigest()):
        raise ValueError('The decisions file was reviewed for a different archive')
    features, skipped = to_features(data, args.longitude_domain, decisions)
    if skipped['longitude_domain_mismatch']:
        raise ValueError(f"Longitude domain mismatch: {skipped['longitude_domain_mismatch']} placemarks outside {args.longitude_domain}; verify --longitude-domain before converting")
    if not features:
        raise ValueError(f'No usable point placemarks; skipped={skipped}')
    output = args.output_catalog
    prefix = args.layer_id or f'{args.body.lower()}:{args.input.stem.lower().replace(" ", "-")}'
    if not prefix.strip():
        raise ValueError('layer-id must not be empty')
    # Logical references are independent of transport-layer chunk boundaries.
    for feature in features:
        feature['properties']['placeRef'] = f'{prefix}/{feature["id"]}'
    parts = chunks(sorted(features, key=lambda f: f['id']))
    names = [f'{output.stem}-{i + 1:03}.geojson' for i in range(len(parts))]
    for name in names:
        if (output.parent / name).resolve() == output.resolve():
            raise ValueError('Output paths overlap')
        if (output.parent / name).resolve() == args.input.resolve() or ((output.parent / name).exists() and args.input.samefile(output.parent / name)):
            raise ValueError('Input and output paths overlap')
    catalog = {
        'name': f'{args.body} nomenclature ({args.input.stem})',
        'geographicCoordinates': {
            'latitude': args.latitude, 'longitudeDirection': args.longitude_direction,
            'longitudeDomain': args.longitude_domain, 'referenceShape': shape,
        },
        'geographicLayers': [{
            'id': f'{prefix}:{i + 1:03}', 'name': f'{args.body} places ({i + 1}/{len(parts)})',
            'body': args.body, 'source': name, 'display': {'visible': False},
            'provenance': {
                'attribution': args.attribution, 'sourceUrl': args.source_url,
                'sourceFile': args.input.name, 'sourceSha256': hashlib.sha256(args.input.read_bytes()).hexdigest(),
                'converter': 'cosmolabe:191:v2', 'geometrySemantics': 'point-anchor-not-feature-boundary',
                **({'registration': decisions['registration']} if 'registration' in decisions else {}),
            },
        } for i, name in enumerate(names)],
    }
    if getattr(args, 'frame', None) is not None:
        if not args.frame.strip():
            raise ValueError('frame must not be empty')
        catalog['geographicCoordinates']['frame'] = args.frame.strip()
    output.parent.mkdir(parents=True, exist_ok=True)
    # Prepare everything before writing; don't overwrite a catalog with a bad archive.
    for name, data in zip(names, parts):
        (output.parent / name).write_bytes(data)
    output.write_text(json.dumps(catalog, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    return {'features': len(features), 'chunks': len(parts), 'skipped': skipped, 'catalog': str(output)}


def main() -> int:
    try:
        result = convert(parser().parse_args())
        print(json.dumps(result, indent=2))
        if sum(result['skipped'].values()):
            print('Warning: some KML placemarks were skipped; inspect skipped counts.', file=sys.stderr)
        return 0
    except (OSError, ValueError, zipfile.BadZipFile) as exc:
        print(f'nomenclature conversion failed: {exc}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
