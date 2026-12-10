#!/usr/bin/env python3
"""Register NASA VTAD's Osiris_Rex.glb to the mission frame and split the arrays."""
import copy
import hashlib
import json
from pathlib import Path
import struct
import sys

import numpy as np

OUTPUT = Path(__file__).resolve().parents[1] / "apps/viewer/test-catalogs/models/osiris-rex"
SCALE = 0.00617 / 10.541011810302734
# Source axes toward the dish, panel wings and payload deck, respectively.
MODEL_TO_BUS = np.array([[1, 0, 0], [0, 0, -1], [0, 1, 0]])
# Top face of the bus in the unscaled model and SPK v04 deck-to-COM offset in km.
DECK = np.array([0, 1.3335347771644592, 0])
DECK_OFFSET = np.array([-0.000011905, -0.000001935, 0.00100293])
COMPONENT = {5123: "<u2", 5125: "<u4", 5126: "<f4"}
WIDTH = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}


def main(source):
    data = Path(source).read_bytes()
    print("Source SHA-256", hashlib.sha256(data).hexdigest())
    size, = struct.unpack_from("<I", data, 12)
    model = json.loads(data[20:20+size])
    binary = bytearray(data[28+size:])
    nodes = model["nodes"]
    names = {node["name"]: i for i, node in enumerate(nodes)}
    parents = {child: index for index, node in enumerate(nodes) for child in node.get("children", [])}

    def origin(index):
        position = np.zeros(3)
        while index is not None:
            node = nodes[index]
            if any(key in node for key in ("scale", "matrix", "rotation")):
                raise ValueError(f"Unexpected non-translation transform in {node['name']}")
            position += node.get("translation", [0, 0, 0])
            index = parents.get(index)
        return position

    def read(index):
        accessor = model["accessors"][index]
        view = model["bufferViews"][accessor["bufferView"]]
        dtype = np.dtype(COMPONENT[accessor["componentType"]])
        width = WIDTH[accessor["type"]]
        offset = view.get("byteOffset", 0) + accessor.get("byteOffset", 0)
        return np.ndarray((accessor["count"], width), dtype=dtype, buffer=binary,
                          offset=offset, strides=(view.get("byteStride", dtype.itemsize*width), dtype.itemsize)).copy()

    def write(index, array):
        accessor = copy.deepcopy(model["accessors"][index])
        binary.extend(bytes(-len(binary) % 4))
        model["bufferViews"].append({"buffer": 0, "byteOffset": len(binary), "byteLength": array.nbytes})
        accessor.pop("byteOffset", None)
        accessor.update(bufferView=len(model["bufferViews"])-1, count=len(array))
        if "min" in accessor:
            accessor["min"], accessor["max"] = array.min(axis=0).tolist(), array.max(axis=0).tolist()
        binary.extend(array.tobytes())
        model["accessors"].append(accessor)
        return len(model["accessors"])-1

    def matrix(linear, offset):
        out = np.eye(4)
        out[:3, :3], out[:3, 3] = linear, offset
        return out.ravel(order="F").tolist()

    array = nodes[names["Array"]]
    array_origin = origin(names["Array"])
    pivot = origin(names["Ginbal_Pivot"])
    panel_roots = {}
    nominal_frames = ["KPL/FK", "", "Illustrative solar wings from NASA VTAD Osiris_Rex.glb.",
                      "These fixed poses preserve the source illustration.", "", r"\begindata", ""]
    for side, sign, frame, code in (("plus-y", -1, "ORX_SA_PY_VTAD", -64981),
                                     ("minus-y", 1, "ORX_SA_NY_VTAD", -64982)):
        # Source +Z points along spacecraft -Y. The two panel gimbals are
        # at the ends of the transverse pivot bar fused into the VTAD GLB.
        hinge = pivot + [0, 0, sign * 1.9927]
        print(side, "hinge relative to COM in km:", MODEL_TO_BUS @ (hinge-DECK) * SCALE + DECK_OFFSET)
        source_to_array = SCALE * np.array([[0, 0, -sign], [sign, 0, 0], [0, -1, 0]])
        # Map each array model back through the same axes used to split it.
        array_to_bus = MODEL_TO_BUS @ (source_to_array / SCALE).T
        entries = ", ".join(str(round(value)) for value in array_to_bus.ravel(order="F"))
        nominal_frames.extend([
            f"FRAME_{frame} = {code}",
            f"FRAME_{code}_NAME = '{frame}'",
            f"FRAME_{code}_CLASS = 4",
            f"FRAME_{code}_CLASS_ID = {code}",
            f"FRAME_{code}_CENTER = -64",
            f"TKFRAME_{code}_RELATIVE = 'ORX_SPACECRAFT'",
            f"TKFRAME_{code}_SPEC = 'MATRIX'",
            f"TKFRAME_{code}_MATRIX = ( {entries} )",
            "",
        ])
        panel = {"primitives": []}
        for primitive in model["meshes"][array["mesh"]]["primitives"]:
            attributes = primitive["attributes"]
            coords = read(attributes["POSITION"])
            faces = read(primitive["indices"]).reshape(-1, 3)
            selected = sign * coords[faces, 2] > 0
            if np.any(np.any(selected, axis=1) != np.all(selected, axis=1)):
                raise ValueError("Source panel triangle crosses the spacecraft centerline")
            faces = faces[selected[:, 0]]
            used, indices = np.unique(faces, return_inverse=True)
            panel["primitives"].append({
                **primitive,
                "indices": write(primitive["indices"], indices.astype(faces.dtype).reshape(-1, 1)),
                "attributes": {key: write(idx, read(idx)[used]) for key, idx in attributes.items()},
            })
        model["meshes"].append(panel)
        nodes.append({"mesh": len(model["meshes"])-1, "matrix": matrix(source_to_array, source_to_array @ (array_origin-hinge))})
        panel_roots[side] = len(nodes)-1

    # Arm and wings in the illustration are in fixed poses. Retain the bus,
    # housing and stationary gimbal mounts. CKs drive the separate panels.
    bus = names["BUS"]
    nodes[bus]["children"] = [idx for idx in nodes[bus]["children"] if idx != names["Tagsam"]]
    nodes[names["Ginbal_Pivot"]].pop("children")
    linear = SCALE * MODEL_TO_BUS
    nodes.append({"children": [bus], "matrix": matrix(linear, DECK_OFFSET-linear@DECK)})
    bus_root = len(nodes)-1
    detached = copy.deepcopy(nodes[bus])
    detached["children"] = [
        child for child in detached["children"] if child not in (names["Bronze_Dome"], names["heatshield"])
    ]
    nodes.append(detached)
    nodes.append({"children": [len(nodes)-1], "matrix": nodes[bus_root]["matrix"]})
    bus_after_release = len(nodes)-1
    OUTPUT.mkdir(parents=True, exist_ok=True)
    (OUTPUT / "nominal-array-frames.tf").write_text("\n".join(nominal_frames))
    binary.extend(bytes(-len(binary) % 4))
    model["buffers"] = [{"uri": "osiris-rex.bin", "byteLength": len(binary)}]
    (OUTPUT / "osiris-rex.bin").write_bytes(binary)
    for name, root in [("bus", bus_root), ("bus-after-release", bus_after_release), *panel_roots.items()]:
        model["scenes"] = [{"nodes": [root]}]
        model["scene"] = 0
        (OUTPUT / (name + ".gltf")).write_text(json.dumps(model, separators=(",", ":")) + "\n")


if __name__ == "__main__":
    main(sys.argv[1])
