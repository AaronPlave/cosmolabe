#!/usr/bin/env python3
"""Convert the pinned Natural Earth 1:110m populated places to a place-name layer. Standard library only.
Usage: python3 scripts/prepare-natural-earth-places.py /path/to/ne_110m_populated_places_simple.geojson
"""
import hashlib
import json
from pathlib import Path
import sys

URL = 'https://raw.githubusercontent.com/nvkelso/natural-earth-vector/v5.1.1/geojson/ne_110m_populated_places_simple.geojson'
EXPECTED = '0dbd25c9ad8bd797ddf164b067f563be5c16be2c002254eb594862377963f9dc'
LAYER = 'earth:natural-earth:places'

raw = Path(sys.argv[1]).read_bytes()
assert hashlib.sha256(raw).hexdigest() == EXPECTED, 'Unexpected source file; review version changes explicitly'
features = []
for source in json.loads(raw)['features']:
    p = source['properties']
    capital = p['featurecla'] == 'Admin-0 capital'
    identity = f"ne:{p['ne_id']}"
    features.append({'type': 'Feature', 'id': identity, 'properties': {
        'name': p['name'], 'placeKind': 'populated-place', 'featureClass': 'Capital city' if capital else 'City',
        'placeRef': f'{LAYER}/{identity}',
        **({'aliases': [p['nameascii']]} if p['nameascii'] != p['name'] else {}),
        # Natural Earth ranks places 0 (most prominent) to 10.
        'labelImportance': 90 - 5 * p['scalerank'],
        'sourceFields': {k: p[k] for k in ['featurecla', 'scalerank', 'adm0name', 'adm1name', 'pop_max']},
    }, 'geometry': {'type': 'Point', 'coordinates': source['geometry']['coordinates']}})
assert len({f['id'] for f in features}) == len(features), 'Duplicate ne_id'

places = Path(__file__).resolve().parents[1] / 'apps/viewer/test-catalogs/places'
data = (json.dumps({'type': 'FeatureCollection', 'features': features}, ensure_ascii=False, separators=(',', ':')) + '\n').encode()
(places / 'earth-cities.geojson').write_bytes(data)
catalog = {
    'name': 'Earth cities (Natural Earth 1:110m)',
    'geographicCoordinates': {'latitude': 'planetographic', 'longitudeDirection': 'east', 'longitudeDomain': '-180..180',
                              'referenceShape': {'kind': 'ellipsoid', 'radiiKm': [6378.137, 6378.137, 6356.752314245]}},
    'geographicLayers': [{'id': LAYER, 'name': 'Earth cities', 'body': 'Earth', 'source': 'earth-cities.geojson', 'display': {'visible': False},
                          'provenance': {'attribution': 'Made with Natural Earth 5.1.1 (public domain)', 'sourceUrl': URL, 'sourceSha256': EXPECTED,
                                         'converter': 'scripts/prepare-natural-earth-places.py', 'geometrySemantics': 'point-anchor-not-feature-boundary'}}],
}
(places / 'earth-cities.json').write_text(json.dumps(catalog, indent=2) + '\n')
print(len(features), len(data), hashlib.sha256(data).hexdigest())
