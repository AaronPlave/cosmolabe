"""Bounded reduction of reconstructed CKs, shared by every mission (#426, #457).

Type 3 (linearly interpolated quaternions): keep a subset of the native knots
so CSPICE's interpolation between the kept knots stays within an angular bound
of the native interpolation at every native knot and every native midpoint.
Kept knots carry their native quaternion and angular velocity unchanged;
interpolation interval starts, segment bounds, identifiers, reference frames
and segment order are preserved, so precedence and gaps are unchanged.

Type 2 (constant angular rate over each record): consecutive contiguous
records with identical quaternions and zero rate are merged. This is exact:
CSPICE gives the same answer at every epoch, and gaps between records stay.

NAIF CK Required Reading, data types 2 and 3:
https://naif.jpl.nasa.gov/pub/naif/toolkit_docs/C/req/ck.html
"""
import hashlib

import numpy as np
import spiceypy as spice
from spiceypy.utils.exceptions import NotFoundError

ARCSEC = 180 * 3600 / np.pi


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
    """Rotation angle between unit quaternions (closer sign), in arcseconds."""
    diff = np.where((np.sum(q * actual, axis=-1) < 0)[..., None], q + actual, q - actual)
    return 4 * np.arcsin(np.minimum(1, np.linalg.norm(diff, axis=-1) / 2)) * ARCSEC


def thin_interval(ticks, records, tolerance, rate_tolerance, protected):
    """Indices of the knots to keep within one type 3 interpolation interval."""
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


def model_errors(ticks, records, kept):
    """Angular (arcsec) and rate (rad/s) error of interpolating `kept` knots, at every native knot and midpoint."""
    kt, kr = ticks[kept], records[kept]
    queries = np.r_[ticks, (ticks[:-1] + ticks[1:]) / 2]
    native_mid, rate_mid = interpolate(records[:-1], records[1:], np.full(len(ticks) - 1, 0.5))
    truth = np.r_[records[:, :4], native_mid]
    truth_rate = np.r_[records[:, 4:], rate_mid]
    if len(kt) == 1:
        q, r = np.repeat(kr[:, :4], len(queries), 0), np.repeat(kr[:, 4:], len(queries), 0)
    else:
        i = np.clip(np.searchsorted(kt, queries, side="right") - 1, 0, len(kt) - 2)
        q, r = interpolate(kr[i], kr[i + 1], (queries - kt[i]) / (kt[i + 1] - kt[i]))
    return angular_error(q, truth), np.linalg.norm(r - truth_rate, axis=-1)


class Segment:
    """One CK segment as stored: descriptor, data and its native identity."""

    def __init__(self, handle, path, summary):
        bounds, ids = spice.dafus(summary, 2, 6)
        self.bounds = (float(bounds[0]), float(bounds[1]))
        self.inst, self.ref, self.type, self.av = map(int, ids[:4])
        self.first, self.last = map(int, ids[4:])
        self.name = None  # filled by segments()
        self.raw = spice.dafgda(handle, self.first, self.last)
        with open(path, "rb") as f:
            f.seek((self.first - 1) * 8)
            data = f.read((self.last - self.first + 1) * 8)
        self.byte_range = [(self.first - 1) * 8, self.last * 8]
        self.sha256 = hashlib.sha256(data).hexdigest()

    def type3(self):
        raw = self.raw
        intervals, count = map(int, raw[-2:])
        width = 7 if self.av else 4
        records = raw[:width * count].reshape(count, width)
        if not self.av:
            records = np.c_[records, np.zeros((count, 3))]
        ticks = raw[width * count:(width + 1) * count]
        offset = (width + 1) * count + (count - 1) // 100
        starts = np.searchsorted(ticks, raw[offset:offset + intervals])
        if not np.array_equal(ticks[starts], raw[offset:offset + intervals]):
            raise ValueError("Invalid interpolation intervals")
        return ticks, records, np.r_[starts, count]

    def type2(self):
        n = len(self.raw)
        count = next(c for c in range(1, n + 1) if 10 * c + (c - 1) // 100 == n)
        records = self.raw[:8 * count].reshape(count, 8)
        return self.raw[8 * count:9 * count], self.raw[9 * count:10 * count], records


def segments(path):
    """Every segment of a CK, in file order."""
    handle = spice.dafopr(str(path))
    out = []
    try:
        spice.dafbfs(handle)
        while spice.daffna():
            summary = spice.dafgs()
            seg = Segment(handle, path, summary)
            seg.name = spice.dafgn().strip()
            out.append(seg)
    finally:
        spice.dafcls(handle)
    return out


def percentiles(values):
    if len(values) == 0:
        return None
    v = np.asarray(values, dtype=float)
    return {"p50": float(np.percentile(v, 50)), "p95": float(np.percentile(v, 95)),
            "p99": float(np.percentile(v, 99)), "max": float(v.max()), "n": int(len(v))}


def reduce_ck(source, output, frame_name, tolerance_arcsec, protected=(), comment=()):
    """Write a reduced copy of `source`. Returns per-segment provenance and error statistics.

    `tolerance_arcsec` bounds type 3 thinning (thinned with a 10% margin);
    type 2 segments are merged exactly whatever the tolerance.
    """
    segs = segments(source)
    handle = spice.ckopn(str(output), output.name[:60], len(comment) * 80 + 4096)
    report, knot_errors, mid_errors, rate_errors = [], [], [], []
    try:
        for seg in segs:
            entry = {"inst": seg.inst, "ref": seg.ref, "type": seg.type, "av": bool(seg.av),
                     "bounds": list(seg.bounds), "byteRange": seg.byte_range, "sha256": seg.sha256, "name": seg.name}
            ref = frame_name(seg.ref)
            if seg.type == 3:
                if tolerance_arcsec is None:
                    raise ValueError(f"{source.name}: type 3 segment needs a thinning tolerance")
                ticks, records, starts = seg.type3()
                parts = []
                for a, b in zip(starts[:-1], starts[1:]):
                    kept = thin_interval(ticks[a:b], records[a:b], tolerance_arcsec * 0.9, np.inf, protected)
                    angle, rate = model_errors(ticks[a:b], records[a:b], kept)
                    n = b - a
                    knot_errors.append(angle[:n])
                    mid_errors.append(angle[n:])
                    rate_errors.append(rate)
                    parts.append(a + kept)
                idx = np.concatenate(parts)
                spice.ckw03(handle, *seg.bounds, seg.inst, ref, bool(seg.av), seg.name[:40], len(idx),
                            ticks[idx], records[idx, :4].copy(), records[idx, 4:].copy(),
                            len(parts), ticks[starts[:-1]])
                entry.update(records=int(len(ticks)), kept=int(len(idx)))
            elif seg.type == 2:
                start, stop, records = seg.type2()
                same = (np.all(records[1:] == records[:-1], axis=1) & (start[1:] == stop[:-1])
                        & np.all(records[1:, 4:7] == 0, axis=1))
                first = np.r_[True, ~same]
                last = np.r_[~same, True]
                spice.ckw02(handle, *seg.bounds, seg.inst, ref, seg.name[:40], int(first.sum()),
                            start[first], stop[last], records[first, :4].copy(), records[first, 4:7].copy(),
                            records[first, 7].copy())
                entry.update(records=int(len(start)), kept=int(first.sum()))
            else:
                raise ValueError(f"{source.name}: CK type {seg.type} is not supported")
            report.append(entry)
        if comment:
            spice.dafac(handle, list(comment))
    finally:
        spice.ckcls(handle)
    stats = {}
    if knot_errors:
        stats = {"knotsArcsec": percentiles(np.concatenate(knot_errors)),
                 "midpointsArcsec": percentiles(np.concatenate(mid_errors)),
                 "rateRadS": percentiles(np.concatenate(rate_errors))}
    return report, stats


def validate(source, output, report, seed=457, per_segment=24):
    """Compare CSPICE answers from the reduced file against the native file at held-out epochs.

    Probes: every segment bound and one tick either side, random epochs, the
    native knots around the fastest rotations and the midpoints next to them,
    random native midpoints, and the middle of every gap between type 2 records.
    Both files are queried at tolerance 0 in each segment's own reference frame.
    """
    rng = np.random.default_rng(seed)
    probes = {}
    for seg, entry in zip(segments(source), report):
        begin, end = seg.bounds
        ts = [begin, end, np.nextafter(begin, -np.inf), np.nextafter(end, np.inf), begin + 1, end - 1]
        ts += list(rng.uniform(begin, end, per_segment))
        if seg.type == 3:
            ticks, records, _ = seg.type3()
            if len(ticks) > 1:
                mids = (ticks[:-1] + ticks[1:]) / 2
                ts += list(rng.choice(mids, min(per_segment, len(mids)), replace=False))
                rates = np.linalg.norm(records[:, 4:], axis=1)
                fastest = np.argpartition(rates, -min(4, len(rates)))[-4:]
                ts += list(ticks[fastest]) + list(mids[np.minimum(fastest, len(mids) - 1)])
        else:
            start, stop, _ = seg.type2()
            gaps = np.flatnonzero(start[1:] > stop[:-1])
            ts += list((stop[gaps] + start[gaps + 1]) / 2)
            pick = rng.choice(len(start), min(per_segment, len(start)), replace=False)
            ts += list(start[pick]) + list(stop[pick]) + list((start[pick] + stop[pick]) / 2)
        for t in ts:
            probes.setdefault((seg.inst, seg.ref), set()).add(float(t))

    def sample(path):
        spice.furnsh(str(path))
        try:
            out = {}
            for (inst, ref), ts in probes.items():
                for t in ts:
                    try:
                        cmat, av, _ = spice.ckgpav(inst, t, 0, spice.frmnam(ref))
                        out[(inst, t)] = (spice.m2q(cmat), av)
                    except NotFoundError:
                        out[(inst, t)] = None
            return out
        finally:
            spice.unload(str(path))

    native, reduced = sample(source), sample(output)
    availability = sum(1 for k in native if (native[k] is None) != (reduced[k] is None))
    pairs = [(native[k], reduced[k]) for k in native if native[k] is not None and reduced[k] is not None]
    angle = angular_error(np.array([p[1][0] for p in pairs]), np.array([p[0][0] for p in pairs])) if pairs else []
    return {"probes": len(native), "covered": len(pairs), "availabilityMismatches": availability,
            "arcsec": percentiles(angle)}
