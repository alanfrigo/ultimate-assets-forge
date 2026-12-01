import { createHash } from 'node:crypto';
import { link, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { glbDocument } from './quality/glb.mjs';

const zero = [0, 0, 0];
const identity = [1, 0, 0, 0, 1, 0, 0, 0, 1, ...zero];
const shadingExtensions = new Set([
  'KHR_materials_anisotropy', 'KHR_materials_clearcoat', 'KHR_materials_dispersion',
  'KHR_materials_emissive_strength', 'KHR_materials_ior', 'KHR_materials_iridescence',
  'KHR_materials_sheen', 'KHR_materials_specular', 'KHR_materials_transmission',
  'KHR_materials_unlit', 'KHR_materials_volume', 'KHR_texture_transform',
]);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const f32 = value => typeof value === 'number' && Number.isFinite(Math.fround(value));
const natural = value => Number.isSafeInteger(value) && value >= 0;
const cleanZero = value => value === 0 ? 0 : value;

function invalid(detail) { throw new Error(`pivot3d: ${detail}`); }

function list(value, label) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) invalid(`${label} must be an array`);
  return value;
}

function record(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(`${label} must be an object`);
  return value;
}

function ref(items, index, label) {
  if (!natural(index) || index >= items.length) invalid(`${label} has an invalid index`);
  return items[index];
}

function vector(value, length, label) {
  if (!Array.isArray(value) || value.length !== length || !value.every(f32)) invalid(`${label} requires ${length} finite float32-range values`);
  return value;
}

function extension(name) {
  if (!shadingExtensions.has(name)) invalid(`unsupported extension ${name}`);
}

function staticDocument(doc) {
  for (const key of ['animations', 'skins', 'cameras']) {
    if (list(doc[key], key).length) invalid(`${key} are not supported`);
  }
  for (const key of ['extensionsUsed', 'extensionsRequired']) list(doc[key], key).forEach(extension);
  const queue = [[doc, false]];
  while (queue.length) {
    const [object, opaque] = queue.pop();
    for (const [key, value] of Object.entries(object)) {
      if (!opaque && key === 'extensions') Object.keys(record(value, key)).forEach(extension);
      if (value && typeof value === 'object') queue.push([value, opaque || key === 'extras']);
      if (typeof value === 'number' && !Number.isFinite(value)) invalid('non-finite JSON number');
    }
  }
  for (const image of list(doc.images, 'images')) {
    record(image, 'image');
    if (image.uri !== undefined) {
      if (typeof image.uri !== 'string' || !/^data:/i.test(image.uri) || image.bufferView !== undefined) invalid('images must be embedded');
    } else {
      ref(doc.bufferViews ?? [], image.bufferView, 'image.bufferView');
    }
  }
  for (const accessor of list(doc.accessors, 'accessors')) {
    if (record(accessor, 'accessor').sparse !== undefined) invalid('sparse accessors are not supported');
  }
  for (const node of list(doc.nodes, 'nodes')) {
    record(node, 'node');
    if (node.skin !== undefined || node.weights !== undefined || node.camera !== undefined) invalid('skin, morph weights and camera nodes are not supported');
  }
  for (const mesh of list(doc.meshes, 'meshes')) {
    if (record(mesh, 'mesh').weights !== undefined) invalid('morph weights are not supported');
    for (const primitive of list(mesh.primitives, 'mesh.primitives')) {
      if (record(primitive, 'primitive').targets !== undefined) invalid('morph targets are not supported');
    }
  }
}

// Internal column-major affine matrices omit the invariant last row (0, 0, 0, 1).
function localTransform(node) {
  if (node.matrix !== undefined) {
    if (node.translation !== undefined || node.rotation !== undefined || node.scale !== undefined) invalid('node matrix and TRS cannot coexist');
    const m = vector(node.matrix, 16, 'node.matrix');
    if (m[3] || m[7] || m[11] || m[15] !== 1) invalid('node matrix must be affine');
    const x = Math.hypot(m[0], m[1], m[2]), y = Math.hypot(m[4], m[5], m[6]), z = Math.hypot(m[8], m[9], m[10]);
    const dot = (a, b, u, v) => (m[a]*m[b] + m[a + 1]*m[b + 1] + m[a + 2]*m[b + 2]) / (u*v);
    if (!Math.fround(x) || !Math.fround(y) || !Math.fround(z) || Math.abs(dot(0, 4, x, y)) > 1e-5 || Math.abs(dot(0, 8, x, z)) > 1e-5 || Math.abs(dot(4, 8, y, z)) > 1e-5) {
      invalid('singular or sheared node matrix');
    }
    return [m[0], m[1], m[2], m[4], m[5], m[6], m[8], m[9], m[10], m[12], m[13], m[14]];
  }
  if (node.translation === undefined && node.rotation === undefined && node.scale === undefined) return identity;
  const t = node.translation === undefined ? zero : vector(node.translation, 3, 'node.translation');
  const s = node.scale === undefined ? [1, 1, 1] : vector(node.scale, 3, 'node.scale');
  if (s.some(value => Math.fround(value) === 0)) invalid('singular node scale');
  if (node.rotation === undefined) return [s[0], 0, 0, 0, s[1], 0, 0, 0, s[2], ...t];
  const [x, y, z, w] = vector(node.rotation, 4, 'node.rotation');
  if (Math.abs(Math.hypot(x, y, z, w) - 1) > 1e-5) invalid('node rotation must be a unit quaternion');
  return [
    (1 - 2*(y*y + z*z))*s[0], 2*(x*y + z*w)*s[0], 2*(x*z - y*w)*s[0],
    2*(x*y - z*w)*s[1], (1 - 2*(x*x + z*z))*s[1], 2*(y*z + x*w)*s[1],
    2*(x*z + y*w)*s[2], 2*(y*z - x*w)*s[2], (1 - 2*(x*x + y*y))*s[2], ...t,
  ];
}

function compose(parent, local) {
  if (local === identity) return parent;
  const out = new Array(12);
  for (let col = 0; col < 12; col += 3) for (let row = 0; row < 3; row++) {
    out[col + row] = parent[row]*local[col] + parent[row + 3]*local[col + 1] + parent[row + 6]*local[col + 2]
      + (col === 9 ? parent[row + 9] : 0);
  }
  if (!out.every(f32)) invalid('accumulated transform exceeds float32 range');
  return out;
}

function sceneRoots(doc, nodes) {
  const scenes = list(doc.scenes, 'scenes');
  if (!scenes.length || (doc.scene === undefined && scenes.length !== 1)) invalid('no unambiguous active scene');
  const active = doc.scene === undefined ? 0 : doc.scene;
  ref(scenes, active, 'scene');
  const children = nodes.map(node => list(node.children, 'node.children'));
  const parents = new Int32Array(nodes.length).fill(-1);
  for (const [parent, ids] of children.entries()) for (const id of ids) {
    ref(nodes, id, 'node.children');
    if (parents[id] !== -1) invalid('node has shared or repeated parents');
    parents[id] = parent;
  }
  const order = [];
  for (let id = 0; id < nodes.length; id++) if (parents[id] === -1) order.push(id);
  for (let i = 0; i < order.length; i++) for (const child of children[order[i]]) order.push(child);
  if (order.length !== nodes.length) invalid('cycle in node hierarchy');
  const roots = new Set();
  let activeRoots;
  for (const [index, scene] of scenes.entries()) {
    const ids = list(record(scene, 'scene').nodes, 'scene.nodes');
    for (const id of ids) {
      ref(nodes, id, 'scene.nodes');
      if (parents[id] !== -1 || roots.has(id)) invalid('shared or repeated scene root');
      roots.add(id);
    }
    if (index === active) activeRoots = ids;
  }
  return { roots: activeRoots, children };
}

function positionReader({ json, view }) {
  const cache = new Map();
  return index => {
    let layout = cache.get(index);
    if (layout) return layout;
    const a = ref(json.accessors ?? [], index, 'POSITION');
    if (a.componentType !== 5126 || a.type !== 'VEC3' || (a.normalized !== undefined && a.normalized !== false)) {
      invalid('POSITION must use unnormalized FLOAT VEC3 packing');
    }
    const v = ref(json.bufferViews ?? [], a.bufferView, 'POSITION bufferView');
    const bytes = view(a.bufferView), offset = a.byteOffset === undefined ? 0 : a.byteOffset, stride = v.byteStride ?? 12;
    if (!natural(offset) || offset % 4 || ((v.byteOffset ?? 0) + offset) % 4 || stride < 12 || v.target === 34963 ||
        !natural(a.count) || !a.count || a.count - 1 > (bytes.length - offset - 12) / stride) invalid('invalid POSITION byte range or stride');
    layout = { bytes, offset, stride, count: a.count };
    cache.set(index, layout);
    return layout;
  };
}

function markIndexedPositions({ json, view }, index, count, selected) {
  const a = ref(json.accessors ?? [], index, 'indices');
  const size = a.componentType === 5121 ? 1 : a.componentType === 5123 ? 2 : a.componentType === 5125 ? 4 : 0;
  if (!size || a.type !== 'SCALAR' || (a.normalized !== undefined && a.normalized !== false)) invalid('unsupported triangle index packing');
  const v = ref(json.bufferViews ?? [], a.bufferView, 'index bufferView');
  const bytes = view(a.bufferView), offset = a.byteOffset === undefined ? 0 : a.byteOffset;
  if (!natural(offset) || offset % size || ((v.byteOffset ?? 0) + offset) % size || v.byteStride !== undefined || v.target === 34962 ||
      !natural(a.count) || !a.count || a.count % 3 || a.count > (bytes.length - offset) / size) invalid('invalid triangle index byte range or count');
  const restart = 2 ** (8 * size) - 1;
  for (let at = offset, end = offset + a.count * size; at < end; at += size) {
    const vertex = bytes.readUIntLE(at, size);
    if (vertex >= count || vertex === restart) invalid('triangle index outside POSITION range');
    if (selected) selected[vertex] = 1;
  }
}

function geometryReader(document) {
  const { json } = document, readPosition = positionReader(document), cache = new Map();
  return meshId => {
    if (cache.has(meshId)) return cache.get(meshId);
    const mesh = ref(json.meshes ?? [], meshId, 'node.mesh');
    const primitives = list(mesh.primitives, 'mesh.primitives');
    if (!primitives.length) invalid('mesh has no primitives');
    const positions = new Map();
    for (const primitive of primitives) {
      if (primitive.mode !== undefined && primitive.mode !== 4) invalid('only triangle-list primitives are supported');
      const index = record(primitive.attributes, 'primitive.attributes').POSITION;
      const layout = readPosition(index);
      let entry = positions.get(index);
      if (!entry) positions.set(index, entry = { layout, selected: undefined });
      if (primitive.indices === undefined) {
        if (layout.count % 3) invalid('unindexed triangle POSITION count is not divisible by three');
        entry.selected = null; // A non-indexed primitive draws every vertex in this accessor.
      } else {
        if (entry.selected === undefined) entry.selected = new Uint8Array(layout.count);
        markIndexedPositions(document, primitive.indices, layout.count, entry.selected);
      }
    }
    cache.set(meshId, positions);
    return positions;
  };
}

function emptyBounds() { return { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] }; }

function scanRoot(root, nodes, children, readGeometry) {
  const transform = localTransform(nodes[root]);
  const translation = transform.slice(9);
  // Keep bounds root-relative so adding and removing a large root offset doesn't erase vertex detail.
  const relative = transform === identity ? identity : [...transform.slice(0, 9), ...zero];
  const queue = [[root, relative]], bounds = emptyBounds();
  let hasGeometry = false;
  while (queue.length) {
    const [id, world] = queue.pop(), node = nodes[id];
    if (node.mesh !== undefined) {
      for (const { layout: { bytes, offset, stride, count }, selected } of readGeometry(node.mesh).values()) {
        for (let i = 0, at = offset; i < count; i++, at += stride) {
          if (selected && !selected[i]) continue;
          const x = bytes.readFloatLE(at), y = bytes.readFloatLE(at + 4), z = bytes.readFloatLE(at + 8);
          for (let axis = 0; axis < 3; axis++) {
            const value = world[axis]*x + world[axis + 3]*y + world[axis + 6]*z + world[axis + 9];
            if (!f32(value)) invalid('non-finite or out-of-range scene position');
            if (value < bounds.min[axis]) bounds.min[axis] = value;
            if (value > bounds.max[axis]) bounds.max[axis] = value;
          }
        }
        hasGeometry = true;
      }
    }
    for (const child of children[id]) queue.push([child, compose(world, localTransform(nodes[child]))]);
  }
  return { root, translation, bounds: hasGeometry ? bounds : null };
}

function sceneBounds(branches, key) {
  const { min, max } = emptyBounds();
  for (const { bounds, [key]: translation } of branches) {
    if (!bounds) continue;
    for (let axis = 0; axis < 3; axis++) {
      const low = bounds.min[axis] + translation[axis], high = bounds.max[axis] + translation[axis];
      if (!f32(low) || !f32(high)) invalid('world bounds exceed float32 range');
      if (low < min[axis]) min[axis] = low;
      if (high > max[axis]) max[axis] = high;
    }
  }
  if (!Number.isFinite(min[0])) invalid('active scene has no geometry');
  const span = max.map((value, axis) => value - min[axis]);
  return { span, bottom: [cleanZero((min[0] + max[0]) / 2), cleanZero(min[1]), cleanZero((min[2] + max[2]) / 2)] };
}

function withUpdatedJson(source, doc, tailAt) {
  const text = Buffer.from(JSON.stringify(doc));
  const padded = Math.ceil(text.length / 4) * 4;
  const length = 20 + padded + source.length - tailAt;
  if (length > 0xffffffff) invalid('output exceeds the GLB length limit');
  const result = Buffer.allocUnsafe(length);
  source.copy(result, 0, 0, 20);
  result.writeUInt32LE(length, 8);
  result.writeUInt32LE(padded, 12);
  text.copy(result, 20);
  result.fill(0x20, 20 + text.length, 20 + padded);
  source.copy(result, 20 + padded, tailAt);
  return result;
}

/** Recenter the active static scene around its GLB origin without changing the supplied bytes. */
export function repairPivotGlb(bytes) {
  const document = glbDocument(bytes);
  const source = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const { json: doc, bin } = document, tailAt = 20 + source.readUInt32LE(12);
  if (!bin || doc.buffers?.length !== 1 || doc.buffers[0].uri !== undefined || bin.length - doc.buffers[0].byteLength > 3 ||
      source.length !== tailAt + 8 + bin.length) invalid('expected only JSON and a single embedded BIN chunk');
  staticDocument(doc);
  const nodes = doc.nodes ?? [];
  const { roots, children } = sceneRoots(doc, nodes);
  const readGeometry = geometryReader(document);
  const branches = roots.map(root => scanRoot(root, nodes, children, readGeometry));
  const { bottom: bottomCenterBefore, span } = sceneBounds(branches, 'translation');
  const translation = bottomCenterBefore.map(value => cleanZero(-value));
  const maxErrorMeters = Math.min(1e-5, Math.max(...span) * 1e-6);
  // Cap the correction's encoding error both in meters and relative to the asset size.
  let maxRootDriftMeters = 0, bottomCenterAfter = bottomCenterBefore, output = source;
  if (translation.some(Boolean)) {
    for (const branch of branches) {
      const target = branch.translation.map((value, axis) => value + translation[axis]);
      branch.updated = target.map((value, axis) => translation[axis] ? cleanZero(Math.fround(value)) : branch.translation[axis]);
      if (!branch.updated.every(f32)) invalid('corrected translation exceeds float32 range');
      maxRootDriftMeters = Math.max(maxRootDriftMeters, Math.hypot(...target.map((value, axis) => value - branch.updated[axis])));
    }
    bottomCenterAfter = sceneBounds(branches, 'updated').bottom;
    if (Math.max(maxRootDriftMeters, Math.hypot(...bottomCenterAfter)) > maxErrorMeters) invalid('float32 rounding would exceed the pivot or displacement limit');
    let changed = false;
    for (const { root, translation: original, updated } of branches) {
      if (updated.every((value, axis) => value === original[axis])) continue;
      const node = nodes[root];
      if (node.matrix === undefined) node.translation = updated;
      else for (let axis = 0; axis < 3; axis++) node.matrix[12 + axis] = updated[axis];
      changed = true;
    }
    if (changed) output = withUpdatedJson(source, doc, tailAt);
  }
  const sourceSha256 = sha256(source);
  return { bytes: output, report: {
    schemaVersion: 1,
    status: output === source ? 'unchanged' : 'corrected',
    sourceSha256, outputSha256: output === source ? sourceSha256 : sha256(output),
    bottomCenterBefore, bottomCenterAfter, translation: output === source ? [...zero] : translation,
    rounding: { maxRootDriftMeters, bottomCenterErrorMeters: Math.hypot(...bottomCenterAfter) },
    limits: { maxRootDriftMeters: maxErrorMeters, maxBottomCenterErrorMeters: maxErrorMeters },
  } };
}

async function requireAbsent(path) {
  try { await lstat(path); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  invalid(`output already exists: ${path}`);
}

/** Publish completed files without replacing existing names; the asset is the final commit marker. */
export async function repairPivotFile(inputPath, outputPath) {
  if ([inputPath, outputPath].some(path => typeof path !== 'string' || extname(path).toLowerCase() !== '.glb')) {
    invalid('provide an input GLB and --output for a new GLB');
  }
  const input = resolve(inputPath), output = resolve(outputPath), reportPath = output.slice(0, -4) + '.report.json';
  await Promise.all([requireAbsent(output), requireAbsent(reportPath)]);
  const { bytes, report } = repairPivotGlb(await readFile(input));
  const parent = dirname(output);
  await mkdir(parent, { recursive: true });
  const work = await mkdtemp(join(parent, '.forge-pivot-'));
  try {
    const asset = join(work, 'asset.glb'), evidence = join(work, 'report.json');
    await writeFile(asset, bytes);
    await writeFile(evidence, `${JSON.stringify(report, null, 2)}\n`);
    await link(evidence, reportPath);
    try { await link(asset, output); }
    catch (error) { await rm(reportPath); throw error; }
    return { report, reportPath };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
