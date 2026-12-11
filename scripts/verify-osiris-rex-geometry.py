#!/usr/bin/env python3
"""Check furnished OSIRIS-REx geometry against the independent Nightingale mesh."""
import argparse
import gzip
import json
from pathlib import Path
import struct
from tempfile import TemporaryDirectory

import numpy as np
import spiceypy as spice

CATALOG = Path(__file__).resolve().parents[1] / "apps/viewer/test-catalogs"
MISSION = json.loads((CATALOG / "osiris-rex.json").read_text())
BENNU = 2101955
BUS = -64
FRAME = "IAU_BENNU"
CONTACT = "2020-10-20T21:49:49.421"
CAMERAS = {"PolyCam": -64360, "MapCam": -64361, "SamCam": -64362}


def load_mesh(path):
    raw = path.read_bytes()
    size, = struct.unpack_from("<I", raw, 12)
    model = json.loads(raw[20:20+size])
    # The original SVS accessor contains body-fixed km. Its node only
    # remaps axes for a glTF viewer.
    primitive, = model["meshes"][0]["primitives"]

    def accessor(index, dtype):
        entry = model["accessors"][index]
        view = model["bufferViews"][entry["bufferView"]]
        offset = 28 + size + view.get("byteOffset", 0) + entry.get("byteOffset", 0)
        count = entry["count"] * (3 if entry["type"] == "VEC3" else 1)
        return np.frombuffer(raw, dtype=dtype, count=count, offset=offset).reshape(-1, 3)

    return accessor(primitive["attributes"]["POSITION"], "<f4"), accessor(primitive["indices"], "<u4")


def local_distance(vertices, triangles, origin, direction):
    nearest = np.inf
    for start in range(0, len(triangles), 200_000):
        a, b, c = vertices[triangles[start:start+200_000]].transpose(1, 0, 2)
        edge1, edge2 = b-a, c-a
        cross = np.cross(direction, edge2)
        magnitude = np.einsum("ij,ij->i", edge1, cross)
        q = np.cross(origin-a, edge1)
        with np.errstate(divide="ignore", invalid="ignore"):
            u = np.einsum("ij,ij->i", origin-a, cross) / magnitude
            v = q @ direction / magnitude
            t = np.einsum("ij,ij->i", edge2, q) / magnitude
            valid = (np.abs(magnitude) > 1e-20) & (u >= 0) & (v >= 0) & (u+v <= 1) & (t >= 0)
        nearest = min(nearest, np.min(t[valid], initial=np.inf))
    return nearest * 1000


def furnish(relative, scratch):
    source = CATALOG / relative
    if source.suffix == ".gz":
        actual = scratch / source.stem
        actual.write_bytes(gzip.decompress(source.read_bytes()))
    else:
        actual = source
    spice.furnsh(str(actual))


def verify_trail_bounds():
    """A single visible trail must not span two SPK segments."""
    craft = next(item for item in MISSION["items"] if item["name"] == "OSIRIS-REx")
    for arc in craft["arcs"]:
        start, end = (arc[key] for key in ("startTime", "endTime"))
        assert start < end
        first = spice.spksfs(BUS, start, 41)
        last = spice.spksfs(BUS, end, 41)
        assert first[0] == last[0] and np.array_equal(first[1], last[1]), (start, end)
    print(f"{len(craft['arcs'])} trail bounds stay within their supplying SPK segments")


def verify_spacecraft_geometry():
    models = CATALOG / "models/osiris-rex"
    buffer = (models / "osiris-rex.bin").read_bytes()
    craft = next(item for item in MISSION["items"] if item["name"] == "OSIRIS-REx")
    for panel, side, frame in zip(craft["items"][:2], ("plus-y", "minus-y"), ("PY", "NY")):
        rotation = panel["rotationModel"]
        cover, = rotation["coverage"]
        hinge = np.array(panel["trajectory"]["position"])
        sign = np.sign(hinge[1])
        minimum = np.inf
        for articulated in (False, True):
            filename = f"{side}-articulated" if articulated else side
            model = json.loads((models / f"{filename}.gltf").read_text())
            node = model["nodes"][model["scenes"][0]["nodes"][0]]
            matrix = np.array(node["matrix"]).reshape((4, 4), order="F")
            points = []
            for part in model["meshes"][node["mesh"]]["primitives"]:
                accessor = model["accessors"][part["attributes"]["POSITION"]]
                view = model["bufferViews"][accessor["bufferView"]]
                points.append(np.ndarray((accessor["count"], 3), dtype="<f4", buffer=buffer,
                    offset=view.get("byteOffset", 0) + accessor.get("byteOffset", 0),
                    strides=(view.get("byteStride", 12), 4)))
            vertices = np.concatenate(points) @ matrix[:3, :3].T + matrix[:3, 3]
            epochs = np.linspace(spice.str2et(cover["start"]), spice.str2et(cover["end"]), 341) if articulated else [0]
            frame_name = f"ORX_SA_{frame}" if articulated else rotation["fallbackFrame"]
            for et in epochs:
                to_bus = spice.pxform(frame_name, "ORX_DISPLAY_BUS", et)
                signed_y = (vertices @ to_bus[1, :] + hinge[1]) * sign
                minimum = min(minimum, float(np.min(signed_y)))
        # The VTAD central body shell ends inside |Y| = 0.94 m. A single
        # separating plane bounds every triangle, including triangle interiors.
        assert minimum > 0.00094, (panel["name"], minimum)
        print(f"{panel['name']}: closest panel vertex {minimum*1000:.3f} m from bus centerplane")

    tag = json.loads((models / "bus-tag.gltf").read_text())
    nodes = {node.get("name"): node for node in tag["nodes"]}
    mount, elbow, wrist = [np.array(nodes[f"TAGSAM {name}"]["matrix"][12:15])
                          for name in ("shoulder link", "elbow link", "collector head")]
    assert np.allclose([np.linalg.norm(elbow-mount), np.linalg.norm(wrist-elbow)], 0.00335/2)
    assert np.allclose((elbow-mount)/np.linalg.norm(elbow-mount), [2**-0.5, 0, 2**-0.5])
    assert np.allclose(wrist[:2], elbow[:2]) and wrist[2] > elbow[2]
    return wrist


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("nightingale_glb", type=Path)
    parser.add_argument("--global-v21-glb", type=Path, help="Compare the unquantized global source mesh as well")
    args = parser.parse_args()
    vertices, triangles = load_mesh(args.nightingale_glb)
    v21 = load_mesh(args.global_v21_glb) if args.global_v21_glb else None
    with TemporaryDirectory() as scratch:
        scratch = Path(scratch)
        paths = ["kernels/naif0012.tls", "kernels/de440s.bsp",
                 "kernels/near-earth-surfaces/bennu_v16.tpc", "kernels/near-earth-surfaces/bennu_refdrmc_v1.bsp.gz"]
        for relative in paths + MISSION["spiceKernels"]:
            furnish(relative, scratch)
        verify_trail_bounds()
        wrist = verify_spacecraft_geometry()
        dsk = scratch / "bennu.bds"
        source = CATALOG / "kernels/near-earth-surfaces/bennu_g_03250mm_alt_obj_0000n00000_v020.bds.gz"
        dsk.write_bytes(gzip.decompress(source.read_bytes()))
        handle = spice.dasopr(str(dsk))
        segment = spice.dlabfs(handle)

        def ranges(origin, direction):
            direction = direction / np.linalg.norm(direction)
            _, hit, found = spice.dskx02(handle, segment, origin, direction)
            assert found
            return np.linalg.norm(hit-origin)*1000, local_distance(vertices, triangles, origin, direction)

        try:
            bus = spice.spkgeo(BUS, spice.str2et(CONTACT), FRAME, BENNU)[0][:3]
            dsk_m, local_m = ranges(bus, -bus)
            assert 4.1 < local_m < 4.5 and abs(dsk_m-local_m) < 0.15
            print(f"Bus radial clearance at reported contact: {dsk_m:.3f} m, local {local_m:.3f} m")
            if v21:
                v21_m = local_distance(*v21, bus, -bus / np.linalg.norm(bus))
                print(f"Bus radial clearance on the global v21 source: {v21_m:.3f} m")
            contact = spice.str2et(CONTACT)
            bus_to_bennu = spice.pxform("ORX_DISPLAY_BUS", FRAME, contact)
            head = bus + bus_to_bennu @ wrist
            head_axis = bus_to_bennu[:, 2]
            for label, direction in (("along the arm", head_axis), ("back toward the bus", -head_axis)):
                head_m = local_distance(vertices, triangles, head, direction)
                if np.isfinite(head_m):
                    print(f"Illustrative collector center to pre-TAG mesh {label}: {head_m:.3f} m")
            for item in MISSION["items"]:
                if item.get("class") != "observation":
                    continue
                geometry = item["geometry"]
                ident = CAMERAS[geometry["sensor"].split()[-1]]
                _, aperture, boresight, _, _ = spice.getfov(ident, 10)
                for group in geometry["groups"]:
                    shutter = group["exposureTime"]
                    et = spice.str2et(shutter) if isinstance(shutter, str) else shutter
                    origin = spice.spkgeo(ident, et, FRAME, BENNU)[0][:3]
                    direction = spice.pxform(aperture, FRAME, et) @ boresight
                    if item["name"] == "OCAMS PolyCam → Bennu":
                        # The Benben Saxum exposures are outside the Nightingale patch.
                        _, hit, found = spice.dskx02(handle, segment, origin, direction)
                        assert found
                        distance = np.linalg.norm(hit - origin)
                        assert 3.5 < distance < 3.7
                        print(f"{group['recordId']}: native optical ray hits Bennu at {distance:.6f} km")
                        continue
                    dsk_m, local_m = ranges(origin, direction)
                    assert abs(dsk_m-local_m) < 0.6
                    print(f"{item['name']}: {dsk_m:.3f} m, local {local_m:.3f} m")
                    if "before contact" in item["name"]:
                        offset = spice.spkgeo(ident, et, "ORX_SPACECRAFT", BUS)[0][:3]
                        to_camera = spice.pxform("ORX_SPACECRAFT", aperture, et)
                        head_in_camera = to_camera @ (wrist-offset)
                        separation = np.degrees(spice.vsep(head_in_camera, boresight))
                        assert separation < 10.22
                        print(f"Illustrative collector is {separation:.2f}° off SamCam boresight before contact")
        finally:
            spice.dascls(handle)

        for utc in ("2023-09-24T10:41:55", "2023-09-24T14:41:55.072", "2023-09-24T14:52"):
            et = spice.str2et(utc)
            capsule = spice.spkgeo(-64090, et, "J2000", 399)[0][:3]
            bus = spice.spkgeo(BUS, et, "J2000", 399)[0][:3]
            print(f"Capsule {utc} UTC: {np.linalg.norm(capsule):.3f} km from Earth center, "
                  f"{np.linalg.norm(capsule-bus):.3f} km from the bus")


if __name__ == "__main__":
    main()
