import { glbDocument } from './glb.mjs';

const KINDS = new Set(['mesh', 'animation3d', 'vfx3d', 'scene3d']);
const WIDTH = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };
const COMPONENT = {
  5120: [1, 'readInt8', 127, true], 5121: [1, 'readUInt8', 255, false],
  5122: [2, 'readInt16LE', 32767, true], 5123: [2, 'readUInt16LE', 65535, false],
  5125: [4, 'readUInt32LE'], 5126: [4, 'readFloatLE'],
};
const PATH_TYPE = { translation: 'VEC3', rotation: 'VEC4', scale: 'VEC3', weights: 'SCALAR' };
const FLOAT = 5126;
const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const natural = value => Number.isSafeInteger(value) && value >= 0;
const defined = value => value !== undefined;
const defaultTo = (value, fallback) => defined(value) ? value : fallback;

function invalid(where, issue) {
  throw new Error(`glTF ${where}: ${issue}`);
}

function array(value, where, optional = true) {
  if (optional && !defined(value)) return [];
  if (!Array.isArray(value) || (!optional && value.length === 0)) invalid(where, 'expected an array of entries');
  return value;
}

function entry(items, index, where) {
  if (!natural(index) || index >= items.length) invalid(where, `invalid index ${index}`);
  return items[index];
}

function record(value, where) {
  if (!object(value)) invalid(where, 'expected an object');
  return value;
}

function vector(value, width, where) {
  if (!Array.isArray(value) || value.length !== width || !value.every(Number.isFinite)) invalid(where, `expected ${width} finite components`);
  return value;
}

class Unavailable extends Error {}

function accessors({ json, view }) {
  const definitions = array(json.accessors, 'accessors'), views = array(json.bufferViews, 'bufferViews');
  const required = new Set(array(json.extensionsRequired, 'extensionsRequired'));
  const cache = new Map();
  function bytesFor(index) {
    const descriptor = views[index];
    if (['EXT_meshopt_compression', 'KHR_meshopt_compression'].some(name => required.has(name) && descriptor.extensions?.[name])) {
      throw new Unavailable('meshopt-compressed data');
    }
    if (descriptor.buffer !== 0 || defined(json.buffers[0].uri)) throw new Unavailable('non-BIN buffer data');
    return view(index);
  }
  function open(index, use) {
    const where = `accessors[${index}]`;
    const definition = record(entry(definitions, index, where), where);
    const { type, count, componentType, bufferView, sparse } = definition;
    const layout = natural(componentType) && Object.hasOwn(COMPONENT, componentType) && COMPONENT[componentType];
    const width = typeof type === 'string' && Object.hasOwn(WIDTH, type) && WIDTH[type];
    const byteOffset = defaultTo(definition.byteOffset, 0), normalized = defaultTo(definition.normalized, false);
    if (!layout || !width || !natural(count) || !count || !natural(byteOffset) || typeof normalized !== 'boolean') invalid(where, 'invalid format, count, or byteOffset');
    const [size, method, divisor, signed] = layout;
    if (normalized && !divisor) invalid(where, 'component type cannot be normalized');
    const dimension = type.startsWith('MAT') ? Number(type.at(-1)) : 0;
    const columnStride = dimension ? Math.ceil(dimension * size / 4) * 4 : 0;
    const strideSize = dimension ? dimension * columnStride : width * size;
    const elementBytes = dimension ? (dimension - 1) * columnStride + dimension * size : strideSize;
    const baseView = defined(bufferView) ? entry(views, bufferView, where) : null;
    const stride = baseView?.byteStride ?? strideSize;
    const vertex = use === 'vertex';
    if (baseView) {
      if (stride < strideSize || byteOffset % size || (baseView.byteOffset ?? 0) % size ||
          (vertex && (byteOffset % 4 || (count > 1 && stride % 4))) ||
          (!vertex && defined(baseView.byteStride))) invalid(where, 'misaligned or unsupported accessor stride');
      if (defined(baseView.target) && baseView.target !== (vertex ? 34962 : use === 'index' ? 34963 : undefined)) invalid(where, 'bufferView target does not match accessor use');
      if (count - 1 > (baseView.byteLength - byteOffset - elementBytes) / stride) invalid(where, 'range exceeds its bufferView');
    } else if (defined(definition.byteOffset)) invalid(where, 'byteOffset without bufferView');
    if (cache.has(index)) return cache.get(index);

    let overrides = null, sparseData, sparseOffset;
    if (defined(sparse)) {
      record(sparse, `${where}.sparse`);
      if (!natural(sparse.count) || sparse.count === 0 || sparse.count > count) invalid(where, 'invalid sparse count');
      const indices = record(sparse.indices, `${where}.sparse.indices`), values = record(sparse.values, `${where}.sparse.values`);
      const indexType = indices.componentType;
      if (![5121, 5123, 5125].includes(indexType)) invalid(where, 'invalid sparse index type');
      const [indexSize, readIndex] = COMPONENT[indexType];
      function sparseView(descriptor, componentSize, itemStride, itemBytes) {
        const source = entry(views, descriptor.bufferView, where), offset = defaultTo(descriptor.byteOffset, 0);
        if (!natural(offset) || offset % componentSize || (source.byteOffset ?? 0) % componentSize ||
            defined(source.byteStride) || defined(source.target) ||
            sparse.count - 1 > (source.byteLength - offset - itemBytes) / itemStride) invalid(where, 'invalid sparse bufferView layout');
        return offset;
      }
      const indexOffset = sparseView(indices, indexSize, indexSize, indexSize);
      sparseOffset = sparseView(values, size, strideSize, elementBytes);
      const indexData = bytesFor(indices.bufferView);
      sparseData = bytesFor(values.bufferView);
      overrides = new Map();
      let last = -1;
      for (let i = 0; i < sparse.count; i++) {
        const index = indexData[readIndex](indexOffset + i * indexSize);
        if (index <= last || index >= count) invalid(where, 'sparse indices must increase strictly within the accessor');
        overrides.set(index, sparseOffset + i * strideSize);
        last = index;
      }
    }
    const base = baseView && bytesFor(bufferView);
    function get(index, component = 0) {
      const override = overrides?.get(index);
      const data = override === undefined ? base : sparseData;
      if (!data) return 0;
      const offset = override ?? (byteOffset + index * stride);
      const componentOffset = dimension ? Math.floor(component / dimension) * columnStride + component % dimension * size : component * size;
      const value = data[method](offset + componentOffset);
      return normalized ? (signed ? Math.max(-1, value / divisor) : value / divisor) : value;
    }
    const accessor = { type, count, width, componentType, normalized, divisor, get };
    cache.set(index, accessor);
    return accessor;
  }
  return { open, required, definitions };
}

function localMatrix(node, where) {
  if (defined(node.matrix)) {
    if (defined(node.translation) || defined(node.rotation) || defined(node.scale)) invalid(where, 'matrix and TRS cannot coexist');
    const matrix = vector(node.matrix, 16, `${where}.matrix`);
    if (matrix[3] || matrix[7] || matrix[11] || matrix[15] !== 1) invalid(where, 'node matrix is not affine');
    return matrix;
  }
  if (!defined(node.translation) && !defined(node.rotation) && !defined(node.scale)) return IDENTITY;
  const [tx, ty, tz] = vector(defaultTo(node.translation, [0, 0, 0]), 3, `${where}.translation`);
  const [x, y, z, w] = vector(defaultTo(node.rotation, [0, 0, 0, 1]), 4, `${where}.rotation`);
  const [sx, sy, sz] = vector(defaultTo(node.scale, [1, 1, 1]), 3, `${where}.scale`);
  if (Math.abs(Math.hypot(x, y, z, w) - 1) > 1e-5) invalid(where, 'node rotation is not a unit quaternion');
  return [
    (1 - 2 * (y*y + z*z)) * sx, 2 * (x*y + z*w) * sx, 2 * (x*z - y*w) * sx, 0,
    2 * (x*y - z*w) * sy, (1 - 2 * (x*x + z*z)) * sy, 2 * (y*z + x*w) * sy, 0,
    2 * (x*z + y*w) * sz, 2 * (y*z - x*w) * sz, (1 - 2 * (x*x + y*y)) * sz, 0,
    tx, ty, tz, 1,
  ];
}

function multiply(a, b) {
  if (a === IDENTITY) return b;
  if (b === IDENTITY) return a;
  const product = new Array(16);
  for (let col = 0; col < 16; col += 4) for (let row = 0; row < 4; row++) {
    product[col + row] = a[row]*b[col] + a[4+row]*b[col+1] + a[8+row]*b[col+2] + a[12+row]*b[col+3];
  }
  return product;
}

function sceneGraph(json, meshes, skins) {
  const nodes = array(json.nodes, 'nodes'), scenes = array(json.scenes, 'scenes');
  const parents = new Array(nodes.length).fill(-1), local = new Array(nodes.length), children = new Array(nodes.length);
  for (let i = 0; i < nodes.length; i++) {
    const where = `nodes[${i}]`, node = record(nodes[i], where);
    local[i] = localMatrix(node, where);
    if (defined(node.mesh)) entry(meshes, node.mesh, `${where}.mesh`);
    if (defined(node.skin)) {
      entry(skins, node.skin, `${where}.skin`);
      if (!defined(node.mesh)) invalid(where, 'skin without a mesh');
    }
    children[i] = array(node.children, `${where}.children`);
    for (const child of children[i]) {
      entry(nodes, child, `${where}.children`);
      if (parents[child] !== -1) invalid(where, `node ${child} has repeated or multiple parents`);
      parents[child] = i;
    }
  }
  const roots = [], sceneRoots = [];
  for (let i = 0; i < nodes.length; i++) if (parents[i] === -1) roots.push(i);
  for (let i = 0; i < scenes.length; i++) {
    const where = `scenes[${i}]`, scene = record(scenes[i], where);
    const selected = array(scene.nodes, `${where}.nodes`), unique = new Set();
    for (const node of selected) {
      entry(nodes, node, `${where}.nodes`);
      if (parents[node] !== -1 || unique.has(node)) invalid(where, `node ${node} is not a unique scene root`);
      unique.add(node);
    }
    sceneRoots.push(unique);
  }
  const scene = defined(json.scene) ? entry(sceneRoots, json.scene, 'scene') : sceneRoots[0];
  const order = roots.slice(), active = new Set(), world = new Array(nodes.length);
  for (let at = 0; at < order.length; at++) {
    const node = order[at], parent = parents[node];
    if (parent === -1 ? (!scene || scene.has(node)) : active.has(parent)) {
      active.add(node);
      world[node] = parent === -1 ? local[node] : multiply(world[parent], local[node]);
      if (!world[node].every(Number.isFinite)) invalid(`nodes[${node}]`, 'non-finite accumulated transform');
    }
    for (const child of children[node]) order.push(child);
  }
  if (order.length !== nodes.length) invalid('nodes', 'cycle in hierarchy');
  return { nodes, scenes, parents, active, world };
}

function materialMode(json, primitive, where) {
  if (!defined(primitive.material)) return 'OPAQUE';
  const material = record(entry(array(json.materials, 'materials'), primitive.material, `${where}.material`), `${where}.material`);
  const mode = defaultTo(material.alphaMode, 'OPAQUE');
  if (!['OPAQUE', 'MASK', 'BLEND'].includes(mode)) invalid(where, `invalid alpha mode ${mode}`);
  return mode;
}

function markEdge(edges, a, b, base) {
  const forward = a < b;
  const low = forward ? a : b, high = forward ? b : a;
  const key = base ? low * base + high : `${low}:${high}`;
  // Saturate the two incidence counts independently; >2 is the highest classification.
  const step = forward ? 1 : 4;
  const packed = edges.get(key) ?? 0;
  if ((packed & (3 * step)) !== 3 * step) edges.set(key, packed + step);
}

function triangleCount(mode, count, where) {
  if ((mode === 0 && count >= 1) || (mode === 1 && count >= 2 && count % 2 === 0) || ([2, 3].includes(mode) && count >= 2)) return 0;
  if (mode === 4 && count >= 3 && count % 3 === 0) return count / 3;
  if ((mode === 5 || mode === 6) && count >= 3) return count - 2;
  invalid(where, 'incorrect element count for primitive mode');
}

function scanGeometry(json, meshes, reader) {
  const unique = new Set();
  const summary = {
    primitives: 0, sampled: 0, triangles: 0, vertices: 0, normalVertices: 0, badNormals: 0, opposedNormals: 0,
    invalidIndices: 0, degenerate: 0, stripStitches: 0, area: 0, rawBoundary: 0, boundary: 0, nonmanifold: 0, winding: 0,
    surfaces: { OPAQUE: 0, MASK: 0, BLEND: 0 }, sources: [], morphCounts: [], skipped: new Set(),
  };
  for (let m = 0; m < meshes.length; m++) {
    const name = `meshes[${m}]`, mesh = record(meshes[m], name);
    const primitives = array(mesh.primitives, `${name}.primitives`, false);
    const positions = new Map(), welded = new Map(), edges = new Map(), rawEdges = new Map();
    const slots = [];
    let entries = 0, morphCount;
    for (let p = 0; p < primitives.length; p++) {
      const where = `${name}.primitives[${p}]`, primitive = record(primitives[p], where);
      const attributes = record(primitive.attributes, `${where}.attributes`);
      const targets = array(primitive.targets, `${where}.targets`);
      morphCount ??= targets.length;
      if (morphCount !== targets.length) invalid(where, 'inconsistent morph target count within a mesh');
      summary.surfaces[materialMode(json, primitive, where)]++;
      summary.primitives++;
      const mode = defaultTo(primitive.mode, 4);
      if (!natural(mode) || mode > 6) invalid(where, 'invalid primitive mode');
      try {
        if (primitive.extensions?.KHR_draco_mesh_compression) {
          const hasFallback = id => defined(reader.definitions[id]?.bufferView) || defined(reader.definitions[id]?.sparse);
          if (reader.required.has('KHR_draco_mesh_compression') || [attributes.POSITION, attributes.NORMAL, primitive.indices]
            .some(id => defined(id) && !hasFallback(id))) throw new Unavailable('Draco-compressed geometry');
        }
        const position = reader.open(attributes.POSITION, 'vertex');
        const quantized = reader.required.has('KHR_mesh_quantization');
        if (position.type !== 'VEC3' || (position.componentType !== FLOAT &&
            !(quantized && [5120, 5121, 5122, 5123].includes(position.componentType)))) invalid(where, 'invalid POSITION format');
        const normal = defined(attributes.NORMAL) ? reader.open(attributes.NORMAL, 'vertex') : null;
        if (normal && (normal.type !== 'VEC3' || normal.count !== position.count ||
            (normal.componentType !== FLOAT && !(quantized && normal.normalized && [5120, 5122].includes(normal.componentType))))) invalid(where, 'invalid NORMAL format or vertex count');
        const index = defined(primitive.indices) ? reader.open(primitive.indices, 'index') : null;
        if (index && (index.type !== 'SCALAR' || ![5121, 5123, 5125].includes(index.componentType) || index.normalized)) invalid(where, 'invalid index accessor format');
        const count = index?.count ?? position.count;
        const triangles = triangleCount(mode, count, where);
        if (!positions.has(position)) {
          const ids = triangles || primitives.length > 1 ? new Uint32Array(position.count) : null;
          for (let i = 0; i < position.count; i++) {
            const x = position.get(i, 0), y = position.get(i, 1), z = position.get(i, 2);
            if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) invalid(where, `non-finite POSITION at vertex ${i}`);
            if (ids) {
              const key = `${x},${y},${z}`;
              let id = welded.get(key);
              if (id === undefined) { id = welded.size; welded.set(key, id); }
              ids[i] = id;
            }
          }
          positions.set(position, { ids, start: entries });
          entries += position.count;
        }
        summary.sampled++;
        summary.triangles += triangles;
        summary.vertices += position.count;
        if (normal) {
          summary.normalVertices += position.count;
          const epsilon = normal.divisor ? 1e-5 + Math.sqrt(3) / (2 * normal.divisor) : 1e-5;
          for (let i = 0; i < position.count; i++) {
            const length = Math.hypot(normal.get(i, 0), normal.get(i, 1), normal.get(i, 2));
            if (!Number.isFinite(length) || Math.abs(length - 1) > epsilon) summary.badNormals++;
          }
        }
        const limit = index?.componentType === 5121 ? 255 : index?.componentType === 5123 ? 65535 : 4294967295;
        if (index) for (let i = 0; i < count; i++) {
          const value = index.get(i);
          if (value >= position.count || value === limit) summary.invalidIndices++;
        }
        slots.push({ attributes, position, normal, index, indexId: primitive.indices, triangles, mode, limit, where });
      } catch (error) {
        if (!(error instanceof Unavailable)) throw error;
        summary.skipped.add(error.message);
      }
    }
    summary.sources.push(slots);
    summary.morphCounts.push(morphCount);
    const keyBase = entries <= Math.sqrt(Number.MAX_SAFE_INTEGER) ? entries : 0;
    for (const { attributes, position, normal, index, indexId, triangles, mode, limit } of slots) {
      if (!triangles) continue;
      const { ids, start } = positions.get(position);
      const areaKey = `${attributes.POSITION}:${indexId ?? ''}:${mode}`;
      const firstUse = !unique.has(areaKey);
      unique.add(areaKey);
      for (let t = 0; t < triangles; t++) {
        let a = mode === 4 ? t * 3 : mode === 5 ? t + (t % 2) : 0;
        let b = mode === 4 ? a + 1 : mode === 5 ? t + 1 - (t % 2) : t + 1;
        let c = mode === 4 ? a + 2 : t + 2;
        if (index) {
          a = index.get(a); b = index.get(b); c = index.get(c);
          if (a >= position.count || b >= position.count || c >= position.count || a === limit || b === limit || c === limit) continue;
        }
        const wa = ids[a], wb = ids[b], wc = ids[c];
        if (wa === wb || wb === wc || wc === wa) {
          summary.degenerate++;
          if (mode === 5 && index && (a === b || b === c || c === a)) summary.stripStitches++;
          continue;
        }
        const x = position.get(a, 0), y = position.get(a, 1), z = position.get(a, 2);
        const ux = position.get(b, 0) - x, uy = position.get(b, 1) - y, uz = position.get(b, 2) - z;
        const vx = position.get(c, 0) - x, vy = position.get(c, 1) - y, vz = position.get(c, 2) - z;
        const nx = uy*vz - uz*vy, ny = uz*vx - ux*vz, nz = ux*vy - uy*vx;
        if (!nx && !ny && !nz) { summary.degenerate++; continue; }
        if (firstUse) summary.area += Math.hypot(nx, ny, nz) / 2;
        if (normal && nx*normal.get(a, 0) + ny*normal.get(a, 1) + nz*normal.get(a, 2) < 0 &&
                      nx*normal.get(b, 0) + ny*normal.get(b, 1) + nz*normal.get(b, 2) < 0 &&
                      nx*normal.get(c, 0) + ny*normal.get(c, 1) + nz*normal.get(c, 2) < 0) summary.opposedNormals++;
        markEdge(edges, wa, wb, keyBase);
        markEdge(edges, wb, wc, keyBase);
        markEdge(edges, wc, wa, keyBase);
        markEdge(rawEdges, start+a, start+b, keyBase);
        markEdge(rawEdges, start+b, start+c, keyBase);
        markEdge(rawEdges, start+c, start+a, keyBase);
      }
    }
    for (const packed of rawEdges.values()) if (packed === 1 || packed === 4) summary.rawBoundary++;
    for (const packed of edges.values()) {
      const forward = packed & 3, backward = packed >> 2;
      const uses = forward + backward;
      if (uses === 1) summary.boundary++;
      else if (uses > 2) summary.nonmanifold++;
      else if (forward !== backward) summary.winding++;
    }
  }
  return summary;
}

function sceneBounds(graph, geometry) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  let instances = 0, triangles = 0, gpuInstances = 0, measured = 0;
  for (const n of graph.active) {
    const node = graph.nodes[n];
    if (!defined(node.mesh)) continue;
    instances++;
    if (node.extensions?.EXT_mesh_gpu_instancing) { gpuInstances++; continue; }
    const matrix = graph.world[n], used = new Set();
    for (const { position, triangles: count } of geometry.sources[node.mesh]) {
      triangles += count;
      if (used.has(position)) continue;
      used.add(position);
      measured++;
      for (let i = 0; i < position.count; i++) {
        const x = position.get(i, 0), y = position.get(i, 1), z = position.get(i, 2);
        for (let axis = 0; axis < 3; axis++) {
          const value = matrix[axis] * x + matrix[4+axis] * y + matrix[8+axis] * z + matrix[12+axis];
          if (!Number.isFinite(value)) invalid(`nodes[${n}]`, 'non-finite world-space position');
          if (value < min[axis]) min[axis] = value;
          if (value > max[axis]) max[axis] = value;
        }
      }
    }
  }
  const size = measured ? max.map((value, axis) => {
    const span = value - min[axis];
    if (!Number.isFinite(span)) invalid('scenes', 'non-finite bounds span');
    return span;
  }) : null;
  return { size, instances, triangles: measured ? triangles : null, gpuInstances };
}

function scanSkin(skins, graph, geometry, reader) {
  const summary = { bindings: 0, joints: 0, vertices: 0, missing: 0, badWeights: 0, badJoints: 0, badBind: 0, skipped: new Set(),
    maxInfluences: 0, maxSumError: null, drift: 0 };
  const skinJoints = [];
  for (let i = 0; i < skins.length; i++) {
    const where = `skins[${i}]`, skin = record(skins[i], where), joints = array(skin.joints, `${where}.joints`, false);
    const unique = new Set();
    for (const joint of joints) {
      entry(graph.nodes, joint, `${where}.joints`);
      if (unique.has(joint)) invalid(where, `repeated joint ${joint}`);
      unique.add(joint);
    }
    skinJoints.push(joints);
    summary.joints += joints.length;
    if (defined(skin.skeleton)) entry(graph.nodes, skin.skeleton, `${where}.skeleton`);
    if (defined(skin.inverseBindMatrices)) try {
      const bind = reader.open(skin.inverseBindMatrices, 'data');
      if (bind.type !== 'MAT4' || bind.componentType !== FLOAT || bind.count < joints.length) invalid(where, 'invalid inverse bind matrix format or count');
      for (let j = 0; j < joints.length; j++) {
        let good = bind.get(j, 3) === 0 && bind.get(j, 7) === 0 && bind.get(j, 11) === 0 && bind.get(j, 15) === 1;
        for (let k = 0; k < 16 && good; k++) good = Number.isFinite(bind.get(j, k));
        if (!good) summary.badBind++;
      }
    } catch (error) {
      if (!(error instanceof Unavailable)) throw error;
      summary.skipped.add(error.message);
    }
  }
  const bindings = new Set(), used = new Set();
  for (const node of graph.nodes) {
    if (!defined(node.skin)) continue;
    const key = `${node.mesh}:${node.skin}`;
    if (bindings.has(key)) continue;
    bindings.add(key);
    summary.bindings++;
    const joints = skinJoints[node.skin];
    for (const { attributes, position, where } of geometry.sources[node.mesh]) {
      try {
        const pairs = new Map();
        for (const name of Object.keys(attributes)) {
          const match = /^(JOINTS|WEIGHTS)_(0|[1-9]\d*)$/.exec(name);
          if (!match) continue;
          const n = Number(match[2]);
          if (!pairs.has(n)) pairs.set(n, {});
          pairs.get(n)[match[1]] = attributes[name];
        }
        let packed = true;
        const sets = [];
        for (let i = 0; i < pairs.size; i++) {
          const set = pairs.get(i);
          if (!set || !defined(set.JOINTS) || !defined(set.WEIGHTS)) break;
          const joint = reader.open(set.JOINTS, 'vertex'), weight = reader.open(set.WEIGHTS, 'vertex');
          if (joint.type !== 'VEC4' || ![5121, 5123].includes(joint.componentType) || joint.normalized ||
              weight.type !== 'VEC4' || !(weight.componentType === FLOAT || ([5121, 5123].includes(weight.componentType) && weight.normalized)) ||
              position.count !== joint.count || position.count !== weight.count) invalid(where, `invalid JOINTS_${i} or WEIGHTS_${i} accessor format or count`);
          if (weight.componentType === FLOAT) packed = false;
          sets.push([joint, weight]);
        }
        if (!sets.length || sets.length !== pairs.size) { summary.missing++; continue; }
        summary.vertices += position.count;
        for (let row = 0; row < position.count; row++) {
          let sum = 0, influenceCount = 0, badWeight = false, badJoint = false;
          used.clear();
          for (const [joint, weight] of sets) for (let k = 0; k < 4; k++) {
            const j = joint.get(row, k), w = weight.get(row, k);
            if (!Number.isFinite(w) || w < 0 || w > 1) badWeight = true;
            if (j >= joints.length) badJoint = true;
            if (w > 0) {
              if (used.has(j)) badJoint = true;
              used.add(j);
              influenceCount++;
            }
            sum += packed ? Math.round(w * 65535) : w;
          }
          summary.maxInfluences = Math.max(summary.maxInfluences, influenceCount);
          const error = packed ? Math.abs(sum - 65535) / 65535 : Math.abs(sum - 1);
          if (Number.isFinite(error)) summary.maxSumError = Math.max(summary.maxSumError ?? 0, error);
          if (badWeight || influenceCount === 0 || (packed ? error !== 0 : error > 1e-3)) summary.badWeights++;
          else if (!packed && error > 2e-7 * influenceCount) summary.drift++;
          if (badJoint) summary.badJoints++;
        }
      } catch (error) {
        if (!(error instanceof Unavailable)) throw error;
        summary.skipped.add(error.message);
      }
    }
  }
  return { ...summary, skinJoints };
}

function cubicExtrema(p, q, outgoing, incoming, dt, bounds) {
  const m = outgoing * dt, n = incoming * dt;
  const a = 2*(p-q) + m + n, b = 3*(q-p) - 2*m - n, c = m;
  let t0, t1;
  if (a === 0) {
    if (b === 0) return;
    t0 = -c / (2*b);
  } else {
    const discriminant = 4*b*b - 12*a*c;
    if (discriminant < 0) return;
    const root = Math.sqrt(discriminant);
    const stable = -b - (b < 0 ? -root : root) / 2;
    t0 = stable / (3*a);
    if (stable !== 0) t1 = c / stable;
  }
  for (let i = 0; i < 2; i++) {
    const t = i === 0 ? t0 : t1;
    if (t > 0 && t < 1) {
      const value = ((a*t + b)*t + c)*t + p;
      if (value < bounds[0]) bounds[0] = value;
      if (value > bounds[1]) bounds[1] = value;
    }
  }
}

function sampledRange(sample, input, cubic, axis) {
  const bounds = [Infinity, -Infinity];
  for (let k = 0; k < input.count; k++) {
    const value = sample(k, 0, axis);
    if (value < bounds[0]) bounds[0] = value;
    if (value > bounds[1]) bounds[1] = value;
    if (cubic && k > 0) cubicExtrema(sample(k-1, 0, axis), value, sample(k-1, 1, axis), sample(k, -1, axis), input.get(k)-input.get(k-1), bounds);
  }
  return bounds;
}

function rotationDifference(sample, a, b) {
  let same = 0, opposite = 0;
  for (let axis = 0; axis < 4; axis++) {
    const p = sample(a, 0, axis), q = sample(b, 0, axis);
    same += (p-q)**2;
    opposite += (p+q)**2;
  }
  return Math.sqrt(Math.min(same, opposite));
}

function cubicRotationChanges(sample, count) {
  // With identical physical key poses, any used tangent component perpendicular
  // to the key's unit quaternion produces a different interpolated orientation.
  for (let k = 0; k < count; k++) for (let tangent = -1; tangent <= 1; tangent += 2) {
    if ((k === 0 && tangent === -1) || (k === count-1 && tangent === 1)) continue;
    let dot = 0, baseLength2 = 0;
    for (let axis = 0; axis < 4; axis++) {
      const q = sample(k, 0, axis);
      dot += q * sample(k, tangent, axis);
      baseLength2 += q*q;
    }
    dot /= baseLength2;
    let norm2 = 0;
    for (let axis = 0; axis < 4; axis++) norm2 += (sample(k, tangent, axis) - dot*sample(k, 0, axis))**2;
    if (norm2 > 1e-12) return true;
  }
  return false;
}

function scanAnimations(json, graph, geometry, skin, reader, rootMotionJoints) {
  const clips = array(json.animations, 'animations');
  const summary = {
    clips: [], tracks: 0, keys: 0, rotations: 0, badTimes: [], badValues: [], badRotations: [], durationMetadata: [],
    changing: 0, visibleChanging: 0, visibleTranslations: 0, visibleScales: 0, visibleScaleMin: Infinity, visibleScaleMax: -Infinity,
    visibleTranslationSpan: null, loops: 0, loopTested: 0, loopUnavailable: 0, openLoops: [], rootTranslations: 0, skipped: new Set(),
  };
  const visible = new Set();
  function ancestors(node) {
    while (node !== -1 && !visible.has(node)) { visible.add(node); node = graph.parents[node]; }
  }
  for (const index of graph.active) {
    const node = graph.nodes[index];
    if (!defined(node.mesh)) continue;
    ancestors(index);
    if (defined(node.skin)) for (const joint of skin.skinJoints[node.skin]) ancestors(joint);
  }
  for (let i = 0; i < clips.length; i++) {
    const where = `animations[${i}]`, clip = record(clips[i], where);
    const name = defaultTo(clip.name, `#${i+1}`);
    if (typeof name !== 'string') invalid(where, 'invalid animation name');
    const loop = typeof clip.extras?.loop === 'boolean' ? clip.extras.loop : /(?:^|[\s_.-])loop$/i.test(name);
    if (loop) summary.loops++;
    let duration = 0, live = 0, complete = true, closure = 0;
    const samplers = array(clip.samplers, `${where}.samplers`, false).map((source, k) => {
      const path = `${where}.samplers[${k}]`, sampler = record(source, path);
      const interpolation = defaultTo(sampler.interpolation, 'LINEAR');
      if (!['LINEAR', 'STEP', 'CUBICSPLINE'].includes(interpolation)) invalid(path, 'unsupported interpolation');
      const cubic = interpolation === 'CUBICSPLINE';
      try {
        const input = reader.open(sampler.input, 'data'), output = reader.open(sampler.output, 'data');
        if (input.type !== 'SCALAR' || input.componentType !== FLOAT || (cubic && input.count < 2)) invalid(path, 'invalid timestamp accessor format or count');
        let last = -Infinity, validTimes = true, finiteValues = true;
        for (let k = 0; k < input.count; k++) {
          const time = input.get(k);
          if (!Number.isFinite(time) || time < 0 || time <= last) validTimes = false;
          last = time;
        }
        for (let k = 0; k < output.count; k++) for (let axis = 0; axis < output.width; axis++) {
          if (!Number.isFinite(output.get(k, axis))) finiteValues = false;
        }
        if (!validTimes) summary.badTimes.push(`${name} / sampler ${k+1}`);
        if (!finiteValues) summary.badValues.push(`${name} / sampler ${k+1}`);
        return { input, output, cubic, valid: validTimes && finiteValues, end: last };
      } catch (error) {
        if (!(error instanceof Unavailable)) throw error;
        summary.skipped.add(error.message);
        return null;
      }
    });
    const targets = new Set();
    const channels = array(clip.channels, `${where}.channels`, false);
    for (let j = 0; j < channels.length; j++) {
      const path = `${where}.channels[${j}]`, channel = record(channels[j], path), target = record(channel.target, `${path}.target`);
      const sampler = entry(samplers, channel.sampler, `${path}.sampler`);
      if (!defined(target.node)) {
        if (target.extensions && Object.keys(target.extensions).length) {
          summary.skipped.add('extension animation targets');
          complete = false;
        }
        continue;
      }
      const node = entry(graph.nodes, target.node, `${path}.target.node`), property = target.path;
      if (!Object.hasOwn(PATH_TYPE, property)) invalid(path, `invalid core target path ${property}`);
      if (property !== 'weights' && defined(node.matrix)) invalid(path, 'TRS animation cannot target a matrix node');
      const id = `${target.node}:${property}`;
      if (targets.has(id)) invalid(path, `duplicate target ${id}`);
      targets.add(id);
      summary.tracks++;
      if (!sampler) { complete = false; continue; }
      const { input, output, cubic, valid, end } = sampler;
      const morph = property === 'weights', rotate = property === 'rotation';
      const arity = morph ? geometry.morphCounts[node.mesh] : 1;
      if (!arity || output.type !== PATH_TYPE[property] ||
          (output.componentType !== FLOAT && !((rotate || morph) && output.normalized)) ||
          output.count !== input.count * arity * (cubic ? 3 : 1)) invalid(path, 'output accessor does not match target or key count');
      summary.keys += input.count;
      if (!valid) { complete = false; continue; }
      const sample = (key, slot, axis) => {
        const row = cubic ? 3*key + slot + 1 : key;
        return morph ? output.get(row * arity + axis) : output.get(row, axis);
      };
      const last = input.count-1;
      duration = Math.max(duration, end);
      let moving = false, seam = false;
      if (rotate) {
        summary.rotations++;
        const epsilon = output.divisor ? 1e-5 + 1/output.divisor : 1e-5;
        let good = true;
        for (let k = 0; k <= last; k++) {
          if (Math.abs(Math.hypot(sample(k, 0, 0), sample(k, 0, 1), sample(k, 0, 2), sample(k, 0, 3)) - 1) > epsilon) good = false;
          if (rotationDifference(sample, 0, k) > epsilon) moving = true;
        }
        if (!good) {
          summary.badRotations.push(`${name} / ${node.name ?? target.node}`);
          complete = false;
          continue;
        }
        if (!moving && cubic) moving = cubicRotationChanges(sample, input.count);
        if (loop) seam = rotationDifference(sample, 0, last) > epsilon;
      } else {
        const widths = morph ? arity : 3;
        const effectNode = visible.has(target.node);
        let spanSquared = 0;
        for (let axis = 0; axis < widths; axis++) {
          const bounds = sampledRange(sample, input, cubic, axis);
          if (bounds[0] !== bounds[1]) moving = true;
          if (loop && Math.abs(sample(0, 0, axis) - sample(last, 0, axis)) > 1e-6) seam = true;
          if (effectNode && property === 'translation') spanSquared += (bounds[1]-bounds[0])**2;
          if (effectNode && property === 'scale') {
            summary.visibleScaleMin = Math.min(summary.visibleScaleMin, bounds[0]);
            summary.visibleScaleMax = Math.max(summary.visibleScaleMax, bounds[1]);
          }
        }
        if (effectNode && property === 'translation') {
          summary.visibleTranslations++;
          summary.visibleTranslationSpan = Math.max(summary.visibleTranslationSpan ?? 0, Math.sqrt(spanSquared));
        }
        if (effectNode && property === 'scale') summary.visibleScales++;
      }
      if (moving) {
        summary.changing++;
        live++;
        if (visible.has(target.node)) summary.visibleChanging++;
      }
      if (loop) {
        if (property === 'translation' && (rootMotionJoints.has(node.name) ||
            (typeof node.name === 'string' && clip.extras?.rootMotion?.joint === node.name))) {
          if (seam) summary.rootTranslations++;
        } else {
          closure++;
          if (seam) summary.openLoops.push(`${name} / ${node.name ?? target.node}.${property}`);
        }
      }
    }
    if (loop) {
      if (closure) summary.loopTested++;
      if (!complete || !closure) summary.loopUnavailable++;
    }
    if (complete && defined(clip.extras?.durationSeconds)) {
      const declared = clip.extras.durationSeconds;
      if (!Number.isFinite(declared) || declared <= 0 || Math.abs(declared-duration) > Math.max(1e-6, duration*1e-6)) summary.durationMetadata.push(name);
    }
    summary.clips.push({ name, duration: complete && targets.size ? duration : null, live });
  }
  return summary;
}

export function inspectSpatial(buffer, { kind = 'mesh', expectClosed = false, expectMotion = false, rootMotionJoints = [], requireNative = false } = {}) {
  if (!KINDS.has(kind)) throw new Error(`Unsupported spatial quality kind ${kind}`);
  if (typeof expectClosed !== 'boolean' || typeof expectMotion !== 'boolean' || typeof requireNative !== 'boolean' || !Array.isArray(rootMotionJoints) ||
      !rootMotionJoints.every(name => typeof name === 'string' && name.length > 0)) throw new Error('Invalid spatial quality options');
  const doc = glbDocument(buffer), { json } = doc;
  const reader = accessors(doc), meshes = array(json.meshes, 'meshes'), skins = array(json.skins, 'skins');
  const graph = sceneGraph(json, meshes, skins), geometry = scanGeometry(json, meshes, reader);
  const scene = sceneBounds(graph, geometry), skin = scanSkin(skins, graph, geometry, reader);
  const animation = scanAnimations(json, graph, geometry, skin, reader, new Set(rootMotionJoints));
  const metrics = [], checks = [], notes = [];
  const metric = (label, value, unit) => metrics.push(unit ? { label, value, unit } : { label, value });
  const check = (label, status, detail) => checks.push({ label, status, detail });
  const examples = rows => rows.slice(0, 3).join('; ');
  const defectiveFaces = geometry.degenerate - geometry.stripStitches;
  const triangleCoverage = geometry.triangles > geometry.stripStitches && geometry.sampled === geometry.primitives;
  const topology = geometry.triangles > geometry.stripStitches && !geometry.invalidIndices;
  const topologyComplete = topology && triangleCoverage && !defectiveFaces;
  const skinPartial = skin.skipped.size || geometry.skipped.size;
  const noSpatialData = !geometry.sampled;

  if (requireNative) {
    const embedded = [...array(json.buffers, 'buffers'), ...array(json.images, 'images')].every(row =>
      row && (row.uri === undefined || (typeof row.uri === 'string' && /^data:/i.test(row.uri))));
    check('Self-contained GLB', embedded ? 'pass' : 'fail', 'Geometry and image resources must not require external files or URLs.');
    check('Decoded active scene geometry', scene.triangles > 0 && !scene.gpuInstances && triangleCoverage ? 'pass' : 'fail',
      'Native delivery requires decodable triangles in the active scene; unsupported geometry is not qualified.');
    if (expectMotion && animation.skipped.size) check('Native animation coverage', 'fail',
      'Native motion delivery requires decoded animation channels.');
  }

  metric('Meshes', meshes.length);
  metric('Primitives', geometry.primitives);
  metric('Decoded primitives', geometry.sampled);
  metric('Primitive vertex entries', noSpatialData ? null : geometry.vertices);
  metric('Triangle faces', noSpatialData ? null : geometry.triangles);
  metric('Invalid index elements', noSpatialData ? null : geometry.invalidIndices);
  metric('Geometrically degenerate faces', geometry.triangles ? geometry.degenerate : null);
  if (geometry.stripStitches) metric('Repeated-index degenerate strip faces', geometry.stripStitches);
  metric('Unique accessor triangle area (mesh-local)', geometry.triangles ? geometry.area : null, 'local units²');
  metric('Vertex entries with authored normals', noSpatialData ? null : 100 * geometry.normalVertices / geometry.vertices, '%');
  metric('Invalid normal entries', geometry.normalVertices ? geometry.badNormals : null);
  metric('Faces opposed by all three corner normals', geometry.normalVertices && topology ? geometry.opposedNormals : null);
  metric('Index-domain boundary edges', topology ? geometry.rawBoundary : null);
  metric('Exact-position boundary edges', topology ? geometry.boundary : null);
  metric('Exact-position edges with >2 incident faces', topology ? geometry.nonmanifold : null);
  metric('Exact-position edges with matching winding on two faces', topology ? geometry.winding : null);
  metric('Materials', array(json.materials, 'materials').length);
  for (const [mode, count] of Object.entries(geometry.surfaces)) metric(`${mode} primitives`, count);
  metric('Scenes', graph.scenes.length);
  metric('Active scene nodes', graph.active.size);
  metric('Active scene mesh nodes', scene.instances);
  metric('Active scene triangles (ordinary nodes)', scene.triangles);
  for (let i = 0; i < 3; i++) metric(`Active scene base-mesh span ${'XYZ'[i]}`, scene.size?.[i] ?? null, 'm');

  check('Geometry coverage', noSpatialData ? (!geometry.primitives && kind === 'mesh' ? 'fail' : 'unmeasured') : geometry.skipped.size ? 'unmeasured' : 'pass',
    geometry.skipped.size ? [...geometry.skipped].join('; ') : `${geometry.sampled} decoded primitives of ${geometry.primitives} declared`);
  check('Mesh indices', geometry.invalidIndices ? 'fail' : noSpatialData || geometry.skipped.size ? 'unmeasured' : 'pass',
    `${geometry.invalidIndices} out-of-range or reserved index elements in decoded primitives`);
  check('Geometric degeneracy', defectiveFaces ? 'fail' : !triangleCoverage || !topology ? 'unmeasured' : geometry.stripStitches ? 'warn' : 'pass',
    `${defectiveFaces} repeated-position or zero-area triangles, plus ${geometry.stripStitches} repeated-index strip faces (possible intentional stitching)`);
  check('Authored normal coverage', !geometry.normalVertices || geometry.skipped.size ? 'unmeasured' : geometry.normalVertices === geometry.vertices ? 'pass' : 'warn',
    `${geometry.normalVertices} of ${geometry.vertices} decoded vertex entries have authored normals; absence can be intentional`);
  check('Normal length and finiteness', geometry.badNormals ? 'fail' : !geometry.normalVertices || geometry.skipped.size ? 'unmeasured' : 'pass',
    `${geometry.badNormals} non-finite or non-unit authored normals`);
  if (topology && geometry.opposedNormals) check('Normal orientation', 'warn', `${geometry.opposedNormals} decoded triangles have all three corner normals opposed to face winding`);
  check('Mesh edge incidence', !topologyComplete ? 'unmeasured' : geometry.nonmanifold || geometry.winding ? 'warn' : 'pass',
    `${geometry.nonmanifold} exact-position edges have >2 faces; ${geometry.winding} have two faces wound in the same direction`);
  check('Closed surface profile', !expectClosed ? 'not_applicable' : !topologyComplete ? 'unmeasured' : geometry.boundary || geometry.nonmanifold || geometry.winding ? 'fail' : 'pass',
    expectClosed ? `${geometry.boundary} unmatched exact-position edges among decoded nondegenerate faces` : 'No closed-surface requirement; unmatched edges may be intentional');
  check('Scene scale coverage', scene.size && !scene.gpuInstances && !geometry.skipped.size ? 'pass' : 'unmeasured',
    scene.gpuInstances ? `${scene.gpuInstances} GPU-instanced nodes excluded from bounds` : 'Base positions transformed through the default scene (otherwise first scene or unscened roots)');

  metric('Skins', skins.length);
  metric('Joint declarations', skin.joints);
  metric('Mesh/skin bindings', skin.bindings);
  metric('Decoded skinned vertex entries', skin.bindings ? skin.vertices : null);
  metric('Maximum positive influences per vertex', skin.vertices ? skin.maxInfluences : null);
  metric('Maximum absolute skin weight sum error', skin.maxSumError);
  metric('Vertices with defective skin weights', skin.vertices ? skin.badWeights : null);
  metric('Vertices with invalid or repeated effective joints', skin.vertices ? skin.badJoints : null);
  check('Skin bindings and weights', skin.missing || skin.badWeights || skin.badJoints || skin.badBind ? 'fail' :
    !skins.length ? 'not_applicable' : !skin.bindings || skinPartial ? 'unmeasured' : skin.drift ? 'warn' : 'pass',
    `${skin.missing} primitives with missing joint/weight pairs, ${skin.badWeights} invalid weight rows, ${skin.badJoints} invalid joint rows, ${skin.badBind} invalid bind matrices, ${skin.drift} rows outside recommended float sum precision${skin.skipped.size ? `; ${[...skin.skipped].join('; ')}` : ''}`);

  metric('Animation clips', animation.clips.length);
  metric('Core animation tracks', animation.tracks);
  metric('Decoded track keyframes', animation.keys);
  metric('Tracks with measured motion', animation.changing);
  metric('Explicit loop clips', animation.loops);
  metric('Loop clips with measured pose seams', animation.loopTested);
  metric('Nonclosing pose tracks', animation.loops ? animation.openLoops.length : null);
  metric('Loop translations exempted as root motion', animation.loops ? animation.rootTranslations : null);
  for (const [i, clip] of animation.clips.entries()) {
    const label = `Clip ${i+1} (${clip.name})`;
    metric(`${label} duration`, clip.duration, 's');
    metric(`${label} changing tracks`, clip.live);
  }
  const badSampler = animation.badTimes.length || animation.badValues.length;
  check('Animation sampler timing and values', badSampler ? 'fail' : !animation.clips.length ? 'not_applicable' : !animation.tracks || animation.skipped.size ? 'unmeasured' : 'pass', badSampler ?
    `Invalid timestamps: ${animation.badTimes.length}; non-finite outputs: ${animation.badValues.length}; ${examples([...animation.badTimes, ...animation.badValues])}` :
    animation.skipped.size ? [...animation.skipped].join('; ') : `${animation.tracks} core tracks; finite values and strictly increasing, non-negative seconds`);
  check('Animation rotation quaternions', animation.badRotations.length ? 'fail' :
    !animation.clips.length ? 'not_applicable' : animation.skipped.size ? 'unmeasured' : !animation.rotations ? 'not_applicable' : 'pass',
    animation.badRotations.length ? `Non-unit keys in ${animation.badRotations.length} tracks: ${examples(animation.badRotations)}` : 'Checks rotation keys, not cubic tangents or interpolated quaternions');
  if (animation.durationMetadata.length) check('Authored clip duration', 'warn', `durationSeconds does not match decoded duration: ${examples(animation.durationMetadata)}`);
  const motion = kind === 'vfx3d' ? animation.visibleChanging : animation.changing;
  check('Measured animation motion', motion ? 'pass' : animation.skipped.size || badSampler || animation.badRotations.length ? 'unmeasured' :
    expectMotion || kind === 'animation3d' ? 'fail' : animation.tracks ? 'warn' : 'not_applicable',
    `${motion} changing supported tracks${kind === 'vfx3d' ? ' on active render nodes, their ancestors, or joints' : ''}; time alone does not imply movement`);
  check('Explicit loop pose closure', animation.openLoops.length ? 'fail' : !animation.loops ? 'not_applicable' : animation.loopUnavailable ? 'unmeasured' : 'pass',
    animation.openLoops.length ? `${animation.openLoops.length} tracks do not close: ${examples(animation.openLoops)}` :
    `${animation.loopTested}/${animation.loops} loop clips with endpoint comparisons; ${animation.rootTranslations} nonclosing declared root translations omitted`);
  if (kind === 'vfx3d') {
    metric('Effect-related changing tracks', animation.visibleChanging);
    metric('Effect-related translation tracks', animation.visibleTranslations);
    metric('Largest local translation range diagonal', animation.visibleTranslationSpan, 'm');
    metric('Effect-related scale tracks', animation.visibleScales);
    metric('Smallest local animated scale component', animation.visibleScales ? animation.visibleScaleMin : null);
    metric('Largest local animated scale component', animation.visibleScales ? animation.visibleScaleMax : null);
    notes.push('VFX translation and scale are node-local track envelopes (including cubic extrema), not world-space effect size, particle lifetime, visibility, or a spawn/decay measurement.');
  }
  notes.push(
    'Edge incidence welds only exactly equal decoded positions within a mesh (including UV, material, and hard-normal splits). Coincident shells can weld falsely; near-coincident borders, T-junctions, nonmanifold vertices and self-intersections are not resolved.',
    'Areas sum unique position/index/mode accessor combinations. Scene bounds use undeformed base vertices, excluding skinning, morphs, and GPU instancing. Partially decoded metrics count only measured data.',
    'Skinning checks numeric weight rows and bind-matrix layout, not the pose. Integer-normalized weights must sum exactly to one; float-row errors above 0.001 fail.',
    'Loop means extras.loop or an explicit name suffix (e.g. walk-loop); comparisons are endpoint pose only, sign-invariant for quaternions, not seam velocity. Declared root-motion translations do not require a matching pose.',
    'Static inspection cannot establish IK, runtime blending, deformation quality, visual style, or artistic acceptance.'
  );
  return { metrics, checks, notes };
}
