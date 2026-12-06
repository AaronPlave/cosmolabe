"""Survey OSIRIS NAC GEO (level 5) headers via HTTP range requests.

Usage: survey.py OUT.csv mNN [mNN ...]
Writes one row per orange-filter (F22/F82) image with viewing/solar geometry.
"""
import csv, re, sys, urllib.request
from concurrent.futures import ThreadPoolExecutor

ROOT = 'https://pdssbn.astro.umd.edu/holdings/'
PHASE = {**{m: 'prl' for m in range(5, 10)}, **{m: 'esc1' for m in range(10, 14)},
         **{m: 'esc2' for m in range(14, 18)}, **{m: 'esc3' for m in range(18, 22)},
         **{m: 'esc4' for m in range(22, 25)}, **{m: 'ext1' for m in range(25, 28)},
         **{m: 'ext2' for m in range(28, 31)}, **{m: 'ext3' for m in range(31, 36)}}
KEYS = ['START_TIME', 'TARGET_CENTER_DISTANCE', 'SUB_SPACECRAFT_LATITUDE', 'SUB_SPACECRAFT_LONGITUDE',
        'SUB_SOLAR_LATITUDE', 'SUB_SOLAR_LONGITUDE', 'PHASE_ANGLE', 'SPACECRAFT_SOLAR_DISTANCE',
        'GEO_SHAPE_MODEL', 'FILTER_NAME', 'EXPOSURE_DURATION']


def dataset(m):
    return f'ro-c-osinac-5-{PHASE[m]}-67p-m{m:02d}-geo-v1.0'


def get(url, rng=None):
    req = urllib.request.Request(url, headers={'Range': f'bytes={rng}'} if rng else {})
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.read()


def header(url):
    t = get(url, '0-49151').decode('latin-1')
    row = {'url': url}
    for k in KEYS:  # first occurrence; GEO_SHAPE_MODEL sits in the HISTORY block after the label
        mm = re.search(rf'^\s*{k}\s*=\s*"?([^"<\r\n]+)', t, re.M)
        row[k] = mm.group(1).strip() if mm else ''
    lines = re.findall(r'OBJECT\s*=\s*IMAGE\s.*?LINES\s*=\s*(\d+)', t, re.S)
    row['IMAGE_LINES'] = lines[0] if lines else ''
    return row


def main():
    out, months = sys.argv[1], [int(a.lstrip('m')) for a in sys.argv[2:]]
    urls = []
    for m in months:
        base = ROOT + dataset(m) + '/data/img/'
        names = re.findall(r'href="(n\d{8}t\d+id\d+f(?:22|82)\.img)"', get(base).decode(), re.I)
        urls += [base + n for n in sorted(set(names))]
        print(f'm{m:02d}: {len(set(names))} orange images', file=sys.stderr)
    with ThreadPoolExecutor(8) as ex:
        rows = list(ex.map(header, urls))
    with open(out, 'w', newline='') as f:
        w = csv.DictWriter(f, fieldnames=['url', *KEYS, 'IMAGE_LINES'])
        w.writeheader(); w.writerows(rows)


if __name__ == '__main__':
    main()
