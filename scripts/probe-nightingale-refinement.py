#!/usr/bin/env python3
"""Prototype one conforming Nightingale replacement in the shared Bennu mesh.

Requires NumPy, SciPy and SpiceyPy, and the raw registered NASA SVS local v20
and global v21 GLBs. The optional output can use pack-irregular-mesh.mjs.
"""
import argparse
import json
from pathlib import Path
import struct

import numpy as np
from scipy.spatial import cKDTree

from importlib import import_module

# Share the native SVS accessor and independent plate-ray check.
geometry = import_module("verify-osiris-rex-geometry")


def coordinates(vertices, axes, radius):
    c = vertices @ axes
    return c[:, :2] * (radius / c[:, 2:3])


def subdivide(vertices, faces, axes, radius, limit):
    """Split a shared edge once and reuse its midpoint on both incident faces."""
    xy = coordinates(vertices, axes, radius)
    inside = (np.max(np.abs(xy), axis=1) < limit) & (vertices @ axes[:, 2] > 0)
    sides = faces[:, [[0, 1], [1, 2], [2, 0]]]
    marked = inside[sides].all(axis=-1)
    actual = sides[marked]
    edges, lookup = np.unique(np.sort(actual, axis=1), axis=0, return_inverse=True)
    midpoint = np.full(marked.shape, -1, dtype=np.int64)
    midpoint[marked] = len(vertices) + lookup
    unsplit = ~marked.any(axis=1)
    full = marked.all(axis=1)
    boundary = ~(full | unsplit)
    a, b, c = faces[full].T
    ab, bc, ca = midpoint[full].T
    fans = []
    centers = vertices[faces[boundary]].mean(axis=1)
    first_center = len(vertices) + len(edges)
    for i, (tri, mid) in enumerate(zip(faces[boundary], midpoint[boundary])):
        border = [v for a, b in zip(tri, mid) for v in (a, b) if v >= 0]
        fans.extend((first_center + i, a, b) for a, b in zip(border, border[1:] + border[:1]))
    result = [faces[unsplit], np.c_[a, ab, ca], np.c_[ab, b, bc], np.c_[ca, bc, c], np.c_[ab, bc, ca]]
    if fans:
        result.append(np.array(fans))
    return np.vstack([vertices, vertices[edges].mean(axis=1), centers]), np.vstack(result).astype(np.uint32)


def surface_depth(points, vertices, faces, axes, radius):
    """Find the outermost source plate along rays from the shape origin."""
    uv = coordinates(vertices, axes, radius)
    xyz = vertices @ axes
    centers = uv[faces].mean(axis=1)
    tree = cKDTree(centers)
    depth = np.full(len(points), np.nan)
    def sample(indices, count):
        query = points[indices]
        _, near = tree.query(query, k=count)
        neighbors = faces[near]
        a, b, c = np.moveaxis(uv[neighbors], 2, 0)
        u, v, w = b - a, c - a, query[:, None, :] - a

        def cross(p, q):
            return p[..., 0] * q[..., 1] - p[..., 1] * q[..., 0]

        with np.errstate(divide="ignore", invalid="ignore"):
            denom = cross(u, v)
            beta, gamma = cross(w, v) / denom, cross(u, w) / denom
            alpha = 1 - beta - gamma
            inside = (np.minimum(np.minimum(alpha, beta), gamma) >= -1e-8) & (denom != 0)
            # Interpolation is linear in reciprocal depth under radial projection.
            inv_z = np.sum(np.stack([alpha, beta, gamma], axis=-1) / xyz[neighbors, 2], axis=-1)
            z = np.max(np.where(inside, 1 / inv_z, -np.inf), axis=1)
        depth[indices] = np.where(np.isfinite(z), z, np.nan)

    for start in range(0, len(points), 2048):
        sample(slice(start, start + 2048), 24)
    missing = np.flatnonzero(~np.isfinite(depth))
    for start in range(0, len(missing), 128):
        sample(missing[start:start + 128], 256)
    return depth


def write_glb(path, vertices, faces):
    v = np.asarray(vertices / 1000, dtype="<f4")
    f = np.asarray(faces, dtype="<u4")
    model = {
        "asset": {"version": "2.0"}, "scene": 0, "scenes": [{"nodes": [0]}],
        "nodes": [{"mesh": 0}], "meshes": [{"primitives": [{"attributes": {"POSITION": 0}, "indices": 1}]}],
        "buffers": [{"byteLength": v.nbytes + f.nbytes}],
        "bufferViews": [{"buffer": 0, "byteLength": v.nbytes},
                        {"buffer": 0, "byteOffset": v.nbytes, "byteLength": f.nbytes}],
        "accessors": [{"bufferView": 0, "componentType": 5126, "type": "VEC3", "count": len(v),
                       "min": v.min(axis=0).tolist(), "max": v.max(axis=0).tolist()},
                      {"bufferView": 1, "componentType": 5125, "type": "SCALAR", "count": f.size}],
    }
    doc = json.dumps(model).encode()
    doc = doc.ljust((len(doc) + 3) & ~3)
    with path.open("wb") as out:
        out.write(struct.pack("<4sII", b"glTF", 2, 28 + len(doc) + v.nbytes + f.nbytes))
        out.write(struct.pack("<I4s", len(doc), b"JSON"))
        out.write(doc)
        out.write(struct.pack("<I4s", v.nbytes + f.nbytes, b"BIN\0"))
        v.tofile(out)
        f.tofile(out)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("local", type=Path)
    parser.add_argument("global_v21", type=Path)
    parser.add_argument("--write-candidate", type=Path)
    parser.add_argument("--half-width", type=float, default=17.5)
    args = parser.parse_args()
    local, local_faces = geometry.load_mesh(args.local)
    global_v, global_f = geometry.load_mesh(args.global_v21)
    local = local.astype(np.float64) * 1000
    global_v = global_v.astype(np.float64) * 1000
    n = local.mean(axis=0)
    radius = np.linalg.norm(n)
    n /= radius
    x = np.cross([0, 0, 1], n)
    x /= np.linalg.norm(x)
    axes = np.column_stack((x, np.cross(n, x), n))
    xy = coordinates(global_v, axes, radius)
    near = (np.max(np.abs(xy), axis=1) < args.half_width + 3.5) & (global_v @ n > 0)
    region = near[global_f].any(axis=1)
    used, remap = np.unique(global_f[region], return_inverse=True)
    base, faces = global_v[used], remap.reshape(-1, 3)
    refined = base
    # Cut a smaller square within the irregular source extent, then feather
    # only its outermost 5 m. No branch places overlapping triangles.
    for _ in range(3):
        refined, faces = subdivide(refined, faces, axes, radius, args.half_width + 1)
    uv = coordinates(refined, axes, radius)
    extent = np.max(np.abs(uv), axis=1)
    active = extent < args.half_width
    original = refined.copy()
    t = np.clip((args.half_width - extent[active]) / 5, 0, 1)
    weights = t * t * (3 - 2 * t)
    local_depth = surface_depth(uv[active], local, local_faces, axes, radius)
    valid = np.isfinite(local_depth)
    delta = np.where(valid, local_depth - refined[active] @ n, 0)
    refined[active] *= (1 + (delta * weights) / (refined[active] @ n))[:, None]

    original_edges = np.sort(remap.reshape(-1, 3)[:, [[0, 1], [1, 2], [2, 0]]].reshape(-1, 2), axis=1)
    new_edges = np.sort(faces[:, [[0, 1], [1, 2], [2, 0]]].reshape(-1, 2), axis=1)
    def border(edges):
        edge, count = np.unique(edges, axis=0, return_counts=True)
        return edge[count == 1], int(np.sum(count > 2))
    old_border, old_nonmanifold = border(original_edges)
    new_border, new_nonmanifold = border(new_edges)
    same_seam = np.array_equal(old_border, new_border) and np.array_equal(refined[old_border], original[old_border])
    print(f"Regional faces {len(remap) // 3:,} -> {len(faces):,}; exact outer seam: {same_seam}; "
          f"nonmanifold edges {old_nonmanifold} -> {new_nonmanifold}")
    print(f"Local source found at {valid.sum():,}/{len(valid):,} sampled vertices; "
          f"pre-blend median/p95/maximum depth mismatch {np.quantile(abs(delta[valid]), [0.5,0.95,1])} m")
    if not np.all(valid):
        print("Closest unresolved ray to patch center (m):", float(np.min(extent[active][~valid])))
    coords = np.linspace(-12, 12, 9)
    probes = np.array([(x, y) for x in coords for y in coords if max(abs(x), abs(y)) <= 12])
    def exact_radii(mesh, triangles):
        uv = coordinates(mesh, axes, radius)[triangles]
        low, high = uv.min(axis=1), uv.max(axis=1)
        mesh_km = mesh / 1000
        ranges = []
        for point in probes:
            ray = axes @ np.r_[point / radius, 1.]
            ray /= np.linalg.norm(ray)
            mask = np.all((low <= point) & (high >= point), axis=1)
            ranges.append(geometry.local_distance(mesh_km, triangles[mask], ray * 0.4, -ray))
        return np.array(ranges)

    truth = exact_radii(local, local_faces)

    def range_error(observations):
        ok = np.isfinite(observations) & np.isfinite(truth)
        return np.quantile(abs(observations[ok] - truth[ok]), [0.5, 0.95, 1]), int(np.sum(ok))

    base_ranges = exact_radii(base, remap.reshape(-1, 3))
    refined_ranges = exact_radii(refined, faces)
    print("Interior ray median/p95/maximum error (m), base:", range_error(base_ranges),
          "candidate:", range_error(refined_ranges))
    worst = np.nanargmax(abs(refined_ranges - truth))
    print(f"Largest held-out residual at patch-plane metres {probes[worst].tolist()}: "
          f"baseline {base_ranges[worst] - truth[worst]:+.3f} m, candidate {refined_ranges[worst] - truth[worst]:+.3f} m")
    if args.write_candidate:
        if not same_seam or new_nonmanifold != old_nonmanifold or not np.all(valid):
            raise ValueError("Candidate failed the seam or source coverage check")
        # Update the original region vertices and append only new vertices.
        global_v[used] = refined[:len(used)]
        added = np.arange(len(global_v), len(global_v) + len(refined) - len(used), dtype=np.uint32)
        face_ids = np.r_[used, added][faces]
        write_glb(args.write_candidate, np.vstack([global_v, refined[len(used):]]), np.vstack([global_f[~region], face_ids]))


if __name__ == "__main__":
    main()
