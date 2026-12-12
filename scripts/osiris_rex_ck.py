"""Thin reconstructed J2000 bus Type 3 CKs at native interpolation knots.

NAIF CK Required Reading describes the Type 3 layout and interpolation:
https://naif.jpl.nasa.gov/pub/naif/toolkit_docs/C/req/ck.html#Data%20Type%203
"""
import numpy as np
import spiceypy as spice
from spiceypy.utils.exceptions import NotFoundError

BUS = -64000
DISPLAY_BUS = -64980
CLOCK = -64
ARCSEC = 180 * 3600 / np.pi


def bus_segments(source):
    handle = spice.dafopr(str(source))
    try:
        spice.dafbfs(handle)
        while spice.daffna():
            bounds, ids = spice.dafus(spice.dafgs(), 2, 6)
            if ids[0] != BUS:
                continue
            if tuple(ids[1:4]) != (1, 3, 1):
                raise ValueError(f"Expected J2000 CK type 3 with rates: {source}")
            first, last = map(int, ids[4:])
            raw = spice.dafgda(handle, first, last)
            intervals, count = map(int, raw[-2:])
            records = raw[:7 * count].reshape(count, 7)
            ticks = raw[7 * count:8 * count]
            offset = 8 * count + (count - 1) // 100
            starts = np.searchsorted(ticks, raw[offset:offset + intervals])
            if not np.array_equal(ticks[starts], raw[offset:offset + intervals]):
                raise ValueError(f"Invalid interpolation intervals: {source}")
            yield bounds, ticks, records, np.r_[starts, count]
    finally:
        spice.dafcls(handle)


def interpolate(left, right, t):
    a, b = left[..., :4], right[..., :4]
    dot = np.sum(a * b, axis=-1)
    b = np.where((dot < 0)[..., None], -b, b)
    angle = np.arccos(np.minimum(1, abs(dot)))
    t = t[..., None]
    angle = angle[..., None]
    q = (1 - t) * np.sinc((1 - t) * angle / np.pi) * a + t * np.sinc(t * angle / np.pi) * b
    q /= np.linalg.norm(q, axis=-1, keepdims=True)
    return q, left[..., 4:] + t * (right[..., 4:] - left[..., 4:])


def angular_error(q, actual):
    # Chord length between unit quaternions with the closer sign.
    diff = np.where((np.sum(q * actual, axis=-1) < 0)[..., None], q + actual, q - actual)
    return 4 * np.arcsin(np.minimum(1, np.linalg.norm(diff, axis=-1) / 2)) * ARCSEC


def thin_interval(ticks, records, tolerance, rate_tolerance, protected):
    if len(ticks) < 3:
        return np.arange(len(ticks))
    keep = np.zeros(len(ticks), dtype=bool)
    keep[[0, -1]] = True
    # Bound each fitting span before testing every archived record and every
    # half-step between records. Preserve raw records near catalog exposures.
    keep[::4096] = True
    for start, end in protected:
        if start <= ticks[-1] and end >= ticks[0]:
            a = max(0, np.searchsorted(ticks, start) - 1)
            b = min(len(keep), np.searchsorted(ticks, end, side="right") + 1)
            keep[a:b] = True
    middle_ticks = (ticks[:-1] + ticks[1:]) / 2
    middle_q, _ = interpolate(records[:-1], records[1:], (middle_ticks - ticks[:-1]) / np.diff(ticks))

    def fit(a, b):
        if b <= a + 1:
            return
        dt = ticks[b] - ticks[a]
        q, rates = interpolate(records[a], records[b], (ticks[a + 1:b] - ticks[a]) / dt)
        error = angular_error(q, records[a + 1:b, :4])
        rate_error = np.linalg.norm(rates - records[a + 1:b, 4:], axis=-1)
        if np.max(error) <= tolerance and np.max(rate_error) <= rate_tolerance:
            q, _ = interpolate(records[a], records[b], (middle_ticks[a:b] - ticks[a]) / dt)
            if np.max(angular_error(q, middle_q[a:b])) <= tolerance:
                return
        mid = (a + b) // 2
        keep[mid] = True
        fit(a, mid)
        fit(mid, b)

    bounds = np.flatnonzero(keep)
    for a, b in zip(bounds[:-1], bounds[1:]):
        fit(a, b)
    return np.flatnonzero(keep)


def write_bus(handle, source, tolerance, rate_tolerance, protected, output_id=DISPLAY_BUS):
    raw = kept = 0
    for bounds, ticks, records, starts in bus_segments(source):
        parts = []
        for a, b in zip(starts[:-1], starts[1:]):
            parts.append(a + thin_interval(ticks[a:b], records[a:b], tolerance, rate_tolerance, protected))
        indices = np.concatenate(parts)
        compact_ticks, compact = ticks[indices], records[indices]
        spice.ckw03(handle, *bounds, output_id, "J2000", True, source.name[:40], len(indices),
                    compact_ticks, compact[:, :4].copy(), compact[:, 4:].copy(), len(parts), ticks[starts[:-1]])
        raw += len(ticks)
        kept += len(indices)
    if not raw:
        raise ValueError(f"No bus pointing in {source}")
    return raw, kept


def write_exact_bus(handle, source, windows):
    """Overlay native knots across nominated optical intervals."""
    for _, ticks, records, starts in bus_segments(source):
        for a, b in zip(starts[:-1], starts[1:]):
            clock, samples = ticks[a:b], records[a:b]
            for begin, end in windows:
                if end < clock[0] or begin > clock[-1]:
                    continue
                left = max(0, np.searchsorted(clock, begin) - 1)
                right = min(len(clock), np.searchsorted(clock, end, side="right") + 1)
                c, r = clock[left:right], samples[left:right]
                spice.ckw03(handle, c[0], c[-1], BUS, "J2000", True, "Native " + source.name[:33], len(c),
                            c, r[:, :4].copy(), r[:, 4:].copy(), 1, c[:1])


def validate_bus(compact, sources, tolerance, rate_tolerance, protected):
    """Compare re-furnished data against canonical source order with held-out epochs."""
    rng = np.random.default_rng(426)
    probes = []
    for source in sources:
        for _, ticks, records, starts in bus_segments(source):
            for a, b in zip(starts[:-1], starts[1:]):
                begin, end = ticks[a], ticks[b - 1]
                probes.extend((np.nextafter(begin, -np.inf), begin, end, np.nextafter(end, np.inf)))
                probes.extend(rng.uniform(begin, end, 48))
                # Include neighboring samples around the fastest rotations,
                # even when random timing falls mostly in quiet pointing.
                if b > a + 1:
                    rates = np.linalg.norm(records[a:b, 4:], axis=1)
                    fastest = a + np.argpartition(rates, -min(6, len(rates)))[-6:]
                    left = np.maximum(a, fastest - 1)
                    right = np.minimum(b - 1, fastest + 1)
                    probes.extend(ticks[fastest])
                    probes.extend((ticks[left] + ticks[fastest]) / 2)
                    probes.extend((ticks[fastest] + ticks[right]) / 2)
    probes = np.unique(np.r_[probes, np.asarray(protected).ravel()])

    def sample(ident):
        values = {}
        for tick in probes:
            try:
                matrix, rates, _ = spice.ckgpav(ident, tick, 0, "J2000")
                values[tick] = (spice.m2q(matrix), rates)
            except NotFoundError:
                pass
        return values

    for source in sources:
        spice.furnsh(str(source))
    try:
        reference = sample(BUS)
    finally:
        for source in reversed(sources):
            spice.unload(str(source))
    spice.furnsh(str(compact))
    try:
        candidate = sample(DISPLAY_BUS)
    finally:
        spice.unload(str(compact))
    if reference.keys() != candidate.keys():
        raise ValueError("Written CK changed source availability at a probe")
    q, r = map(np.array, zip(*reference.values()))
    qc, rc = map(np.array, zip(*candidate.values()))
    max_angle = float(np.max(angular_error(qc, q)))
    max_rate = float(np.max(np.linalg.norm(rc - r, axis=1)))
    if max_angle > tolerance or max_rate > rate_tolerance:
        raise ValueError(f"Written CK exceeded tolerances: {max_angle} arcsec, {max_rate} rad/s")
    print(f"Verified {len(probes)} CK probes ({len(reference)} covered): "
          f"{max_angle:.4f} arcsec and {max_rate:.3g} rad/s maximum errors")


def coverage_et(source, ident=DISPLAY_BUS):
    window = spice.ckcov(str(source), ident, True, "INTERVAL", 0, "SCLK")
    coverage = []
    for start, end in zip(window[::2], window[1::2]):
        lo, hi = spice.sct2e(CLOCK, start), spice.sct2e(CLOCK, end)
        # Floating round trips at exact ticks can land a tick fraction
        # outside an interval. Use the first and last searchable ETs.
        while spice.sce2c(CLOCK, lo) < start:
            lo = np.nextafter(lo, np.inf)
        while spice.sce2c(CLOCK, hi) > end:
            hi = np.nextafter(hi, -np.inf)
        if lo <= hi:
            coverage.append({"start": float(lo), "end": float(hi)})
    return coverage
