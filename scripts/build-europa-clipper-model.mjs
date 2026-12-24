/**
 * Split NASA's Europa Clipper model into a bus and two solar arrays (#410), so
 * the arrays can turn with their own frames.
 *
 *   node scripts/build-europa-clipper-model.mjs [--check]
 *
 * The .gltf files hold no geometry: they point into clipper_spacecraft.glb by
 * byte offset, so the 35 MB binary is stored and downloaded once. Lengths are
 * scaled to true size: the source is in meters, a catalog mesh in kilometers.
 *
 * Axes. The model's axes are those of EUROPAM_SPACECRAFT in clipper_v17.tf: the
 * high-gain antenna is on -Y, the nadir instruments on +Y, and the launch
 * vehicle interface at Z = 0. An array frame has +X along the rotation axis and
 * +Z out of the cell side. The model draws the cells toward spacecraft +Z.
 *
 * The frame kernel puts the REASON antennas on the array's -Y edge; the model
 * has them on +Y as seen from its cell side. They are turned half a turn about
 * the rotation axis here, so the cells and the antennas both match the frames.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const MODELS = fileURLToPath(new URL('../apps/viewer/test-catalogs/models/', import.meta.url));
export const SOURCE = 'clipper_spacecraft.glb';
const ARRAY_MESHES = ['solar_cells_chassis', 'solar_cells', 'reason'];
const KM = 0.001;
/** Center of the array panels on the rotation axis, in meters in the spacecraft frame. */
export const ARRAY_PIVOT = [0, 0, 1.76];

export function readGlb(bytes) {
  if (bytes.toString('latin1', 0, 4) !== 'glTF') throw new Error(`${SOURCE} is not a GLB (is it a Git LFS pointer?)`);
  const jsonLength = bytes.readUInt32LE(12);
  return { json: JSON.parse(bytes.toString('utf8', 20, 20 + jsonLength)), binOffset: 20 + jsonLength + 8 };
}

/** Index runs of one primitive on one side of the spacecraft, as [first, count]. */
function sideRuns(bytes, { json, binOffset }, primitive, side) {
  const at = accessor => {
    const a = json.accessors[accessor], v = json.bufferViews[a.bufferView];
    return { a, start: binOffset + (v.byteOffset ?? 0) + (a.byteOffset ?? 0), stride: v.byteStride };
  };
  const p = at(primitive.attributes.POSITION), i = at(primitive.indices);
  if (p.stride && p.stride !== 12) throw new Error('interleaved positions are not supported');
  const width = i.a.componentType === 5125 ? 4 : 2;
  const x = k => bytes.readFloatLE(p.start + 12 * (width === 4 ? bytes.readUInt32LE(i.start + 4 * k) : bytes.readUInt16LE(i.start + 2 * k)));
  const runs = [];
  for (let k = 0; k < i.a.count; k += 3) {
    const signs = [x(k), x(k + 1), x(k + 2)].map(Math.sign);
    if (signs[0] !== signs[1] || signs[1] !== signs[2] || !signs[0]) throw new Error('a triangle crosses the spacecraft center plane');
    if (signs[0] !== side) continue;
    const last = runs.at(-1);
    if (last && last[0] + last[1] === k) last[1] += 3;
    else runs.push([k, 3]);
  }
  return { runs, width };
}

/** One output document: `side` 0 for the bus, +1 or -1 for an array. */
export function part(bytes, side) {
  const glb = readGlb(bytes), { json, binOffset } = glb;
  const out = structuredClone(json);
  out.asset = { ...json.asset, extras: { source: SOURCE, script: 'scripts/build-europa-clipper-model.mjs' } };
  out.buffers = [{ uri: SOURCE, byteLength: bytes.length }];
  for (const v of out.bufferViews) v.byteOffset = (v.byteOffset ?? 0) + binOffset;

  const named = name => json.nodes.findIndex(n => n.name === name);
  const array = ARRAY_MESHES.map(named);
  if (array.includes(-1)) throw new Error('the model no longer has the expected array meshes');
  if (!side) {
    const bus = json.nodes.map((_, i) => i).filter(i => !array.includes(i));
    out.nodes.push({ name: 'Europa Clipper bus', children: bus, scale: [KM, KM, KM] });
  } else {
    for (const node of array) {
      const mesh = out.meshes[out.nodes[node].mesh];
      mesh.primitives = mesh.primitives.flatMap(primitive => {
        const { runs, width } = sideRuns(bytes, glb, primitive, side);
        return runs.map(([first, count]) => {
          const a = json.accessors[primitive.indices];
          out.accessors.push({ ...a, byteOffset: (a.byteOffset ?? 0) + first * width, count });
          return { ...primitive, indices: out.accessors.length - 1 };
        });
      });
    }
    const [x, y, z] = ARRAY_PIVOT.map(v => -v);
    const panel = out.nodes.push({ name: 'panel', children: array.slice(0, 2), translation: [x, y, z] }) - 1;
    const antennas = out.nodes.push({ name: 'REASON antennas', children: array.slice(2), rotation: [1, 0, 0, 0], translation: [x, -y, -z] }) - 1;
    out.nodes.push({ name: `Solar array ${side > 0 ? '+X' : '-X'}`, children: [panel, antennas], scale: [KM, KM, KM] });
  }
  out.scenes = [{ nodes: [out.nodes.length - 1] }];
  out.scene = 0;
  return prune(out);
}

/** Drop everything the scene does not reach, so a loader fetches no unused texture. */
function prune(doc) {
  const keep = (list, used) => {
    const map = new Map([...used].sort((a, b) => a - b).map((old, i) => [old, i]));
    return [map, [...map.keys()].map(i => list[i])];
  };
  const nodes = new Set();
  const visit = i => { nodes.add(i); doc.nodes[i].children?.forEach(visit); };
  doc.scenes[0].nodes.forEach(visit);
  const [nodeMap, keptNodes] = keep(doc.nodes, nodes);
  const [meshMap, keptMeshes] = keep(doc.meshes, new Set(keptNodes.filter(n => n.mesh !== undefined).map(n => n.mesh)));
  const primitives = keptMeshes.flatMap(m => m.primitives);
  const [materialMap, keptMaterials] = keep(doc.materials, new Set(primitives.map(p => p.material)));
  const textures = new Set();
  const eachTexture = (value, f) => {
    if (!value || typeof value !== 'object') return;
    for (const [k, v] of Object.entries(value)) if (/Texture$/.test(k)) f(v); else eachTexture(v, f);
  };
  keptMaterials.forEach(m => eachTexture(m, t => textures.add(t.index)));
  const [textureMap, keptTextures] = keep(doc.textures, textures);
  const [imageMap, keptImages] = keep(doc.images, new Set(keptTextures.map(t => t.source)));
  const [accessorMap, keptAccessors] = keep(doc.accessors, new Set(primitives.flatMap(p => [p.indices, ...Object.values(p.attributes)])));
  const [viewMap, keptViews] = keep(doc.bufferViews, new Set([...keptAccessors, ...keptImages].map(x => x.bufferView)));

  keptMaterials.forEach(m => eachTexture(m, t => { t.index = textureMap.get(t.index); }));
  return {
    asset: doc.asset, scene: 0, scenes: [{ nodes: doc.scenes[0].nodes.map(i => nodeMap.get(i)) }],
    nodes: keptNodes.map(n => ({ ...n, ...(n.mesh !== undefined ? { mesh: meshMap.get(n.mesh) } : {}), ...(n.children ? { children: n.children.map(i => nodeMap.get(i)) } : {}) })),
    meshes: keptMeshes.map(m => ({ ...m, primitives: m.primitives.map(p => ({
      ...p, material: materialMap.get(p.material), indices: accessorMap.get(p.indices),
      attributes: Object.fromEntries(Object.entries(p.attributes).map(([k, v]) => [k, accessorMap.get(v)])),
    })) })),
    materials: keptMaterials,
    textures: keptTextures.map(t => ({ ...t, source: imageMap.get(t.source) })),
    images: keptImages.map(i => ({ ...i, bufferView: viewMap.get(i.bufferView) })),
    accessors: keptAccessors.map(a => ({ ...a, bufferView: viewMap.get(a.bufferView) })),
    bufferViews: keptViews, samplers: doc.samplers, buffers: doc.buffers,
  };
}

export const OUTPUTS = { 'clipper-bus.gltf': 0, 'clipper-array-plus-x.gltf': 1, 'clipper-array-minus-x.gltf': -1 };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const bytes = readFileSync(MODELS + SOURCE);
  for (const [name, side] of Object.entries(OUTPUTS)) {
    const text = `${JSON.stringify(part(bytes, side), null, 1)}\n`;
    if (process.argv.includes('--check')) {
      if (readFileSync(MODELS + name, 'utf8') !== text) throw new Error(`${name} is stale: run scripts/build-europa-clipper-model.mjs`);
    } else writeFileSync(MODELS + name, text);
    console.log(`${name}: ${text.length} bytes`);
  }
}
