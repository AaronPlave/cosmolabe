#!/usr/bin/env python3
"""Split each Ingenuity arc into its sampled flight and the parked interval after it (#349).

The reconstructed .xyzv files cover only each flight, but the catalog arc runs
on to the next flight, so between flights the scientific state was out of
coverage while the renderer held the last drawn position. The parked arc is a
FixedPoint at the flight's final reconstructed sample, in the same body-fixed
frame, and says it is estimated. Genuine gaps stay gaps.

Idempotent. Usage: python3 scripts/terrain/ingenuity_parked_arcs.py [catalog.json]
"""
import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CATALOG = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / 'apps/viewer/test-catalogs/ingenuity-jezero.json'
J2000 = datetime(2000, 1, 1, 12, tzinfo=timezone.utc)


# TDB - UTC = 32.184 s (TT - TAI) + 37 leap seconds, unchanged since 2017-01-01;
# the periodic TDB - TT term (under 2 ms) is below the catalog's millisecond times.
TDB_MINUS_UTC = 69.184


def iso(jd: float) -> str:
    """UTC string, as the catalog writes times, for one of the files' JD(TDB) epochs.

    Rounded down to the millisecond, so a parked arc starts inside the flight's coverage."""
    t = J2000 + timedelta(days=jd - 2451545.0, seconds=-TDB_MINUS_UTC)
    if t.year < 2017:
        raise SystemExit('TDB - UTC is only valid from 2017')
    return t.strftime('%Y-%m-%dT%H:%M:%S.') + f'{t.microsecond // 1000:03d}Z'


def last_sample(path: Path):
    rows = [line.split() for line in path.read_text().splitlines() if line.strip() and not line.startswith('#')]
    if not rows:
        raise SystemExit(f'{path}: no samples')
    return float(rows[-1][0]), [float(v) for v in rows[-1][1:4]]


def find(items, name):
    for item in items or []:
        if item.get('name') == name:
            return item
        nested = find(item.get('items'), name)
        if nested:
            return nested
    return None


text = CATALOG.read_text()
catalog = json.loads(text)
ingenuity = find(catalog['items'], 'Ingenuity')
if any(arc['trajectory'].get('type') == 'FixedPoint' for arc in ingenuity['arcs']):
    print('already split; unchanged')
    raise SystemExit(0)
compact = lambda value: json.dumps(value, separators=(',', ':'))
added = 0
for arc in ingenuity['arcs']:
    source = arc['trajectory'].get('source', '')
    if arc['trajectory'].get('type') != 'InterpolatedStates':
        continue
    jd, position = last_sample(CATALOG.parent / source)
    end = iso(jd)
    if end >= arc['endTime']:
        continue
    flight = int(source.rsplit('_', 1)[1].split('.')[0])
    parked = {
        'startTime': end,
        'endTime': arc['endTime'],
        'description': f'Parked after Flight {flight} at its estimated landing site (final reconstructed sample; not telemetry).',
        'trajectory': {'type': 'FixedPoint', 'position': position},
    }
    # The catalog keeps one compact arc per line: edit those lines in place.
    line = compact(arc)
    if text.count(line) != 1:
        raise SystemExit(f'arc for {source} not found once in the catalog text')
    indent = text[:text.index(line)].rsplit('\n', 1)[1]
    text = text.replace(line, compact({**arc, 'endTime': end}) + ',\n' + indent + compact(parked))
    added += 1
json.loads(text)
CATALOG.write_text(text)
print(f'added {added} parked arcs')
