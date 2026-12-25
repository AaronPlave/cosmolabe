#!/usr/bin/env python3
"""Split NASA's LRO Model A into a bus, solar array and HGA in their SPICE frames.

Source: NASA Science 3D Resources, "Lunar Reconnaissance Orbiter (A)",
https://science.nasa.gov/3d-resources/lunar-reconnaissance-orbiter-a/
  GLB  https://assets.science.nasa.gov/content/dam/science/cds/3d/resources/model/
       lunar-reconnaissance-orbiter-(a)/Lunar%20Reconnaissance%20Orbiter%20(A).glb
  SHA-256 b9547bc7c8c37c44675a80c3c3e27b647a9ff1293cf40030ef36f806b9c616b1 (654,500 bytes)

The GLB is Draco compressed, so it is decoded once with the draco3d package
already in node_modules; everything else is numpy. Its five LightWave layers
lost their pivot placement in conversion, so every layer sits at its own pivot:
Layer_0 bus, Layer_1 HGA boom, Layer_2 HGA gimbal, Layer_3 HGA dish, Layer_4
solar array (hinge at the origin). This script places the boom on the bus,
the gimbal and dish on the boom tip, and writes each part in its own frame:

  bus.glb  LRO_SC_BUS axes; origin at the centre of the main bus box (the SPK
           is a point mass; the FK origin, the launch interface, is about 1.5 m
           toward -X from it, see the LAUNCH_INTERFACE printout).
  sa.glb   LRO_SA axes, origin at the array gimbal on the bus -Y face.
  hga.glb  LRO_HGA axes, origin at the gimbal at the boom tip.

Vertices are kilometres (no catalog `size`, no `meshRotation`). With the CK at
identity (zero gimbal: both frames co-aligned with LRO_SC_BUS per the FK) the
parts reproduce the deployed configuration: boom up the -Z (zenith) side, dish
boresight -Z_HGA, array wing out along -Y with its cells facing CELL_NORMAL_SA.

Usage: scripts/build-lro-model.py [source.glb]   (downloads the source if omitted)
"""
import hashlib
import json
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import urllib.request
import zlib

import numpy as np

REPO = Path(__file__).resolve().parents[1]
OUTPUT = REPO / "apps/viewer/test-catalogs/models/lro"
SOURCE_URL = ("https://assets.science.nasa.gov/content/dam/science/cds/3d/resources/model/"
              "lunar-reconnaissance-orbiter-(a)/Lunar%20Reconnaissance%20Orbiter%20(A).glb")
SOURCE_SHA256 = "b9547bc7c8c37c44675a80c3c3e27b647a9ff1293cf40030ef36f806b9c616b1"

# Press-kit deployed array width, 168 in, over the model's 32.22-unit span.
SCALE_KM = 4.2672e-3 / 32.22
# Model axes -> LRO_SC_BUS: +Y_model (long axis, away from the engine) is +X,
# +X_model (instrument-module side) is +Y (anti-Sun), -Z_model (NAC/LOLA
# apertures) is +Z (nadir).
MODEL_TO_BUS = np.array([[0, 1, 0], [1, 0, 0], [0, 0, -1]], float)
BUS_REF = np.array([-1.655, 1.405, -0.13])          # centre of LRO-mainbox
LAUNCH_INTERFACE = np.array([-1.655, -10.0, -0.13])  # bottom of the adapter feet
# Boom and dish layers stand along +Y_layer; deployed, they stand along +Z_model.
LAYER_UP = np.array([[1, 0, 0], [0, 0, -1], [0, 1, 0]], float)
BOOM_ROOT = np.array([-2.2, -6.15, 5.9])  # HGA hinge pins on the zenith face
BOOM_TIP = BOOM_ROOT + [0, 0, 14.68 + 0.42]  # boom top plus dish-mount depth
HGA_PIVOT = np.array([0, 0.88, 0])  # gimbal body centre in dish/gimbal layers
SA_ROOT = np.array([-7.72, -6.18, 0])  # SA drive disc on the -Y_bus face
# Layer_4: arm along -X_layer, cells face +Y_layer, wing span along Z_layer.
# In LRO_SA the arm is -Y (outer gimbal axis = bus Y, from the CKs) and the
# cells face CELL_NORMAL_SA.
# Reconstructed lrosc/lrosa CKs (2009-09, 2025-01) put the Sun at -Z_SA tilted
# a steady 15 deg toward -Y_SA; the FK comment's "-Y is the cell normal" is
# 75 deg from the Sun, so the cells face -Z_SA.
CELL_NORMAL_SA = np.array([0, 0, -1], float)
LAYER_TO_SA = np.column_stack(([0, 1, 0], CELL_NORMAL_SA, np.cross([0, 1, 0], CELL_NORMAL_SA)))
CELL_TILE = 3.8  # model units per texture tile (8 x 8 cells, ~6 cm each)

COMPONENT = {5121: "<u1", 5123: "<u2", 5125: "<u4", 5126: "<f4"}
WIDTH = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}

UNDRACO = r"""
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
const draco = await createRequire(process.cwd() + "/")("draco3d").createDecoderModule({});
const data = readFileSync(process.argv[1]);
const n = data.readUInt32LE(12), gltf = JSON.parse(data.subarray(20, 20 + n)), bin = data.subarray(28 + n);
const decoder = new draco.Decoder(), out = {};
gltf.meshes.forEach((mesh, m) => mesh.primitives.forEach((p, k) => {
  const e = p.extensions.KHR_draco_mesh_compression, v = gltf.bufferViews[e.bufferView];
  const buffer = new draco.DecoderBuffer(), geometry = new draco.Mesh();
  buffer.Init(new Int8Array(bin.buffer, bin.byteOffset + (v.byteOffset ?? 0), v.byteLength), v.byteLength);
  const status = decoder.DecodeBufferToMesh(buffer, geometry);
  if (!status.ok()) throw new Error(status.error_msg());
  const take = (count, get, heap) => { const ptr = draco._malloc(count * 4); get(ptr);
    const a = Array.from(new heap.constructor(heap.buffer, ptr, count)); draco._free(ptr); return a; };
  const faces = geometry.num_faces(), points = geometry.num_points(), prim = {};
  prim.indices = take(faces * 3, (ptr) => decoder.GetTrianglesUInt32Array(geometry, faces * 12, ptr), draco.HEAPU32);
  for (const [name, id] of Object.entries(e.attributes)) {
    const a = decoder.GetAttributeByUniqueId(geometry, id), w = a.num_components();
    prim[name] = take(points * w, (ptr) => decoder.GetAttributeDataArrayForAllPoints(
      geometry, a, draco.DT_FLOAT32, points * w * 4, ptr), draco.HEAPF32);
  }
  out[`${m}/${k}`] = prim; draco.destroy(geometry); draco.destroy(buffer);
}));
process.stdout.write(JSON.stringify(out));
"""


def material_style(name):
    """Modest PBR for a viewer lit by the Sun and a faint ambient, no environment
    map: full metalness would leave the foils black away from the specular lobe,
    so foils are half-metallic with a broad lobe (crinkled MLI scatters widely)."""
    if "solarpanel-" in name and name[-1].isdigit():
        return dict(metallicFactor=0.2, roughnessFactor=0.3, texture=True)
    if "gold" in name or "mainbox" in name or "thermal" in name:
        return dict(baseColorFactor=[0.86, 0.62, 0.26, 1], metallicFactor=0.55, roughnessFactor=0.42)
    if "bronze" in name:
        return dict(baseColorFactor=[0.78, 0.63, 0.38, 1], metallicFactor=0.45, roughnessFactor=0.48)
    if "silver" in name:
        return dict(baseColorFactor=[0.9, 0.9, 0.92, 1], metallicFactor=0.5, roughnessFactor=0.35)
    if "Dish" in name or name == "Default":
        return dict(metallicFactor=0.0, roughnessFactor=0.55)
    if "black" in name.lower():
        return dict(baseColorFactor=[0.025, 0.025, 0.03, 1], metallicFactor=0.0, roughnessFactor=0.6)
    if "bak" in name:
        return dict(baseColorFactor=[0.12, 0.13, 0.17, 1], metallicFactor=0.2, roughnessFactor=0.7)
    return dict(metallicFactor=0.3, roughnessFactor=0.5)


def png(rgb):
    rows = b"".join(b"\0" + row.tobytes() for row in rgb)
    chunk = lambda kind, data: struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    head = struct.pack(">IIBBBBB", rgb.shape[1], rgb.shape[0], 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", head) + chunk(b"IDAT", zlib.compress(rows, 9)) + chunk(b"IEND", b"")


def cell_texture(size=256, cells=8):
    """Light-grey cell grid to be tinted by each panel material's blue."""
    rng = np.random.default_rng(457)
    pitch = size // cells
    shade = 0.62 + 0.05 * rng.standard_normal((cells, cells))
    y, x = np.mgrid[:size, :size]
    image = shade[y // pitch, x // pitch]
    image += 0.05 * ((x % pitch) / pitch - 0.5)  # faint coverglass sheen
    image[(x % pitch < 2) | (y % pitch < 2)] = 0.95  # interconnect gaps
    image[(y % pitch == pitch // 2) & (x % pitch > 3)] = 0.8  # bus bar
    return np.repeat((np.clip(image, 0, 1) * 255).astype(np.uint8)[..., None], 3, axis=2)


def write_glb(path, primitives, materials, texture):
    """primitives: list of (material, positions km, normals, uv or None)."""
    binary, views, accessors, out_prims = bytearray(), [], [], []

    def view(data, stride=None, target=None):
        binary.extend(bytes(-len(binary) % 4))
        views.append({"buffer": 0, "byteOffset": len(binary), "byteLength": len(data)})
        if stride:
            views[-1]["byteStride"] = stride
        if target:
            views[-1]["target"] = target
        binary.extend(data)
        return len(views) - 1

    def accessor(**fields):
        accessors.append(fields)
        return len(accessors) - 1

    extent = max(np.abs(p).max() for _, p, _, _ in primitives)
    used = sorted({m for m, *_ in primitives})
    for material, positions, normals, uv in primitives:
        qp = np.round(positions / extent * 32767).astype("<i2")
        qn = np.round(normals / np.linalg.norm(normals, axis=1, keepdims=True) * 127).astype("i1")
        key = [qp.view("u1").reshape(len(qp), -1), qn.view("u1")]
        if uv is not None:
            key.append(uv.astype("<f4").view("u1").reshape(len(uv), -1))
        rows, first, inverse = np.unique(np.hstack(key), axis=0, return_index=True, return_inverse=True)
        qp, qn = qp[first], qn[first]
        index = inverse.ravel().astype("<u2" if len(first) < 65536 else "<u4")
        attributes = {
            "POSITION": accessor(bufferView=view(np.hstack((qp, np.zeros((len(qp), 1), "<i2"))).tobytes(), 8, 34962),
                                 componentType=5122, normalized=True, count=len(qp), type="VEC3",
                                 min=qp.min(0).tolist(), max=qp.max(0).tolist()),
            "NORMAL": accessor(bufferView=view(np.hstack((qn, np.zeros((len(qn), 1), "i1"))).tobytes(), 4, 34962),
                               componentType=5120, normalized=True, count=len(qn), type="VEC3"),
        }
        if uv is not None:
            attributes["TEXCOORD_0"] = accessor(bufferView=view(uv[first].astype("<f4").tobytes(), None, 34962),
                                                componentType=5126, count=len(first), type="VEC2")
        out_prims.append({"attributes": attributes, "material": used.index(material),
                          "indices": accessor(bufferView=view(index.tobytes(), None, 34963),
                                              componentType=5123 if index.itemsize == 2 else 5125,
                                              count=len(index), type="SCALAR")})
    out_materials, textured = [], False
    for name in used:
        source = materials[name]
        style = material_style(name)
        pbr = {"baseColorFactor": style.get("baseColorFactor", source["pbrMetallicRoughness"].get("baseColorFactor", [1, 1, 1, 1])),
               "metallicFactor": style["metallicFactor"], "roughnessFactor": style["roughnessFactor"]}
        if style.get("texture"):
            pbr["baseColorTexture"] = {"index": 0}
            pbr["baseColorFactor"] = [min(1, 1.3 * c) for c in pbr["baseColorFactor"][:3]] + [1]
            textured = True
        out_materials.append({"name": name, "pbrMetallicRoughness": pbr, "doubleSided": source.get("doubleSided", False)})
    model = {
        "asset": {"version": "2.0", "generator": "scripts/build-lro-model.py",
                  "copyright": "NASA Science 3D Resources, Lunar Reconnaissance Orbiter (A)"},
        "extensionsUsed": ["KHR_mesh_quantization"], "extensionsRequired": ["KHR_mesh_quantization"],
        "scene": 0, "scenes": [{"nodes": [0]}],
        "nodes": [{"name": path.stem, "mesh": 0, "scale": [extent] * 3}],
        "meshes": [{"name": path.stem, "primitives": out_prims}],
        "materials": out_materials, "accessors": accessors, "bufferViews": views,
    }
    if textured:
        model["images"] = [{"mimeType": "image/png", "bufferView": view(texture)}]
        model["samplers"] = [{"wrapS": 10497, "wrapT": 10497, "magFilter": 9729, "minFilter": 9987}]
        model["textures"] = [{"source": 0, "sampler": 0}]
    binary.extend(bytes(-len(binary) % 4))
    model["buffers"] = [{"byteLength": len(binary)}]
    text = json.dumps(model, separators=(",", ":")).encode()
    text += b" " * (-len(text) % 4)
    path.write_bytes(struct.pack("<III", 0x46546C67, 2, 28 + len(text) + len(binary))
                     + struct.pack("<II", len(text), 0x4E4F534A) + text
                     + struct.pack("<II", len(binary), 0x004E4942) + binary)
    return path.stat().st_size


def main(source=None):
    if source is None:
        source = Path(tempfile.gettempdir()) / "lro-model-a.glb"
        if not source.exists():
            urllib.request.urlretrieve(SOURCE_URL, source)
    data = Path(source).read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    print("Source SHA-256", digest)
    if digest != SOURCE_SHA256:
        raise SystemExit("Source is not NASA LRO Model A as recorded in this script")
    size, = struct.unpack_from("<I", data, 12)
    model = json.loads(data[20:20 + size])
    decoded = json.loads(subprocess.run(["node", "--input-type=module", "-e", UNDRACO, str(Path(source).resolve())],
                                        cwd=REPO, check=True, capture_output=True).stdout)
    materials = {m["name"]: m for m in model["materials"]}
    layers = {}
    for node in model["nodes"]:
        if "mesh" in node:
            if any(key in node for key in ("translation", "rotation", "scale", "matrix")):
                raise ValueError(f"Unexpected transform on {node['name']}")
            layers[node["name"]] = node["mesh"]

    def layer(name):
        for k, primitive in enumerate(model["meshes"][layers[name]]["primitives"]):
            raw = decoded[f"{layers[name]}/{k}"]
            faces = np.array(raw["indices"]).reshape(-1, 3)
            yield (model["materials"][primitive["material"]]["name"],
                   np.array(raw["POSITION"]).reshape(-1, 3)[faces].reshape(-1, 3),
                   np.array(raw["NORMAL"]).reshape(-1, 3)[faces].reshape(-1, 3))

    def place(name, linear, offset, uv=None):
        """Express a layer in a part frame: x_part = SCALE_KM * linear @ (x + offset)."""
        return [(mat, SCALE_KM * (p + offset) @ linear.T, n @ linear.T, uv(p, mat) if uv else None)
                for mat, p, n in layer(name)]

    def cells(points, material):
        textured = material_style(material).get("texture")
        return np.ascontiguousarray(points[:, [2, 0]] / CELL_TILE) if textured else None

    bus = place("Layer_0", MODEL_TO_BUS, -BUS_REF)
    bus += place("Layer_1", MODEL_TO_BUS @ LAYER_UP, LAYER_UP.T @ (BOOM_ROOT - BUS_REF))
    hga_linear = MODEL_TO_BUS @ LAYER_UP
    hga = place("Layer_2", hga_linear, -HGA_PIVOT) + place("Layer_3", hga_linear, -HGA_PIVOT)
    sa = place("Layer_4", LAYER_TO_SA, np.zeros(3), cells)

    def km(point):
        return (SCALE_KM * MODEL_TO_BUS @ (point - BUS_REF)).round(8).tolist()

    texture = png(cell_texture())
    OUTPUT.mkdir(parents=True, exist_ok=True)
    for name, part in (("bus", bus), ("sa", sa), ("hga", hga)):
        print(f"{name}.glb", write_glb(OUTPUT / f"{name}.glb", part, materials, texture), "bytes")
    print("LRO_SA gimbal in LRO_SC_BUS, km:", km(SA_ROOT))
    print("LRO_HGA gimbal in LRO_SC_BUS, km:", km(BOOM_TIP + LAYER_UP @ HGA_PIVOT))
    print("FK origin (launch interface) in this bus frame, km:", km(LAUNCH_INTERFACE))
    body = np.vstack([p for name, p, _, _ in bus])
    print("Bus envelope incl. boom (m):", (np.ptp(body, axis=0) * 1e3).round(2))
    main_box = np.vstack([p for name, p, _, _ in bus if name == "LRO-mainbox"])
    print("Main box (m):", (np.ptp(main_box, axis=0) * 1e3).round(2))
    wing = np.vstack([p for name, p, _, _ in sa])
    print("Array extent in LRO_SA (m):", (np.ptp(wing, axis=0) * 1e3).round(2))
    area = sum(np.linalg.norm(np.cross(p[1::3] - p[::3], p[2::3] - p[::3]), axis=1).sum() / 2
               for name, p, _, _ in sa if material_style(name).get("texture")) * 1e6
    print(f"Cell-material area: {area:.2f} m^2")
    dish = np.vstack([p for name, p, _, _ in hga if name == "LRO-Dish"])
    print("Dish extent in LRO_HGA (m):", (np.ptp(dish, axis=0) * 1e3).round(2))


if __name__ == "__main__":
    main(*sys.argv[1:2])
