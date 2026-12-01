const slug = { type: 'string', pattern: '^[a-z][a-z0-9_-]{0,47}(?![\\s\\S])' };
const boolean = { type: 'boolean' };
const number = (minimum, maximum) => ({ type: 'number', minimum, maximum });
const integer = (minimum, maximum) => ({ type: 'integer', minimum, maximum });
const array = (items, minItems, maxItems) => ({ type: 'array', items, minItems, maxItems });
const vector = (length, minimum, maximum) => array(number(minimum, maximum), length, length);
const object = (properties, required) => ({ type: 'object', properties, required, additionalProperties: false });
const choice = (...values) => ({ enum: values });

const translation = { ...vector(3, -1000, 1000), description: 'Local XYZ offset in meters.' };
const rotation = { ...vector(3, -3600, 3600), description: 'Local Euler angles in degrees, applied X then Y then Z. For a continuous spin, use key intervals shorter than 180 degrees.' };
const scale = { ...vector(3, 0.001, 100), description: 'Positive local XYZ scale.' };
const color = vector(4, 0, 1);
const material = object({
  name: slug,
  baseColor: { ...color, description: 'Linear RGBA factor; use BLEND for partial opacity.' },
  metallic: number(0, 1),
  roughness: number(0, 1),
  emissive: vector(3, 0, 1),
  alphaMode: choice('OPAQUE', 'BLEND', 'MASK'),
  alphaCutoff: { ...number(0, 1), description: 'Only valid with alphaMode MASK.' },
  doubleSided: boolean,
}, ['name', 'baseColor', 'metallic', 'roughness']);
// Tessellation defaults keep recipes without these fields byte-identical.
const SPHERE_SEGMENTS = 24, ROUND_SEGMENTS = 24, TORUS_SEGMENTS = 32, TORUS_TUBE_SEGMENTS = 12;
const sphereStacks = segments => Math.max(3, Math.round(segments / 2));

export function primitiveTriangles({ type, segments, tubeSegments }) {
  if (type === 'box') return 12;
  if (type === 'plane') return 2;
  if (type === 'sphere') {
    const sides = segments ?? SPHERE_SEGMENTS;
    return 2 * sides * (sphereStacks(sides) - 1);
  }
  if (type === 'cylinder') return 4 * (segments ?? ROUND_SEGMENTS);
  if (type === 'cone') return 2 * (segments ?? ROUND_SEGMENTS);
  if (type === 'torus') return 2 * (segments ?? TORUS_SEGMENTS) * (tubeSegments ?? TORUS_TUBE_SEGMENTS);
  fail('primitive.type', `unsupported primitive ${type}`);
}

const cost = {
  box: 'Costs exactly 12 triangles.',
  plane: 'Costs exactly 2 triangles.',
  sphere: 'Costs 2*segments*(stacks-1) triangles, stacks = max(3, round(segments/2)): 6 -> 24, 8 -> 48, 12 -> 120, 16 -> 224, 24 (default) -> 528.',
  cylinder: 'Costs 4*segments triangles (side quads plus both caps): 6 -> 24, 8 -> 32, 24 (default) -> 96.',
  cone: 'Costs 2*segments triangles (side plus base cap): 6 -> 12, 8 -> 16, 24 (default) -> 48.',
  torus: 'Costs 2*segments*tubeSegments triangles: 8x4 -> 64, 12x6 -> 144, 32x12 (default) -> 768.',
};
const tessellation = {
  sphere: { segments: { ...integer(6, 24), description: `Radial sides (default ${SPHERE_SEGMENTS}); stacks derive from it. ${cost.sphere}` } },
  cylinder: { segments: { ...integer(3, 24), description: `Radial sides (default ${ROUND_SEGMENTS}); 6 gives a hexagonal pipe. ${cost.cylinder}` } },
  cone: { segments: { ...integer(3, 24), description: `Radial sides (default ${ROUND_SEGMENTS}). ${cost.cone}` } },
  torus: {
    segments: { ...integer(6, 32), description: `Sides around the ring (default ${TORUS_SEGMENTS}). ${cost.torus}` },
    tubeSegments: { ...integer(3, 12), description: `Sides around the tube cross-section (default ${TORUS_TUBE_SEGMENTS}). ${cost.torus}` },
  },
};
const primitive = {
  oneOf: ['box', 'sphere', 'cylinder', 'cone', 'torus', 'plane'].map(type => object({
    type: { const: type, description: cost[type] },
    material: slug,
    size: { ...vector(type === 'plane' ? 2 : 3, 0.001, 100), description: type === 'plane'
      ? 'Full width and depth in meters of a centered, upwards-facing XZ plane.'
      : 'Full outer XYZ dimensions in meters of the centered primitive.' },
    ...(type === 'torus' ? { tube: { ...number(0.06, 0.45), description: 'Cross-section radius as a fraction of the outer XZ radius; defaults to 0.2.' } } : {}),
    ...tessellation[type],
  }, ['type', 'material', 'size'])),
};
const MAX_DEPTH = 12;
const node = object({
  name: slug,
  parent: { ...slug, description: `Parent node or root name; omission attaches to the root. The hierarchy may have at most ${MAX_DEPTH} levels below the root.` },
  primitive, translation, rotation, scale,
}, ['name']);
const track = {
  oneOf: Object.entries({ translation, rotation, scale }).map(([path, value]) => object({
    node: slug,
    path: { const: path },
    interpolation: choice('LINEAR', 'STEP'),
    keys: {
      ...array(object({ time: number(0, 30), value }, ['time', 'value']), 2, 32),
      description: 'Key times in seconds, starting at zero and strictly increasing. A track ends at the clip duration, or a loop may omit the closing key.',
    },
  }, ['node', 'path', 'keys'])),
};
const animation = object({
  name: slug,
  duration: number(0.05, 30),
  loop: { ...boolean, description: 'Add a matching endpoint if absent; an authored endpoint must agree with the start pose.' },
  tracks: array(track, 1, 24),
}, ['name', 'duration', 'loop', 'tracks']);
const structure = {
  root: { ...slug, description: 'Name of the single, stationary scene root. Must differ from all node names.' },
  materials: array(material, 1, 12),
  nodes: array(node, 1, 32),
};
const withMotion = { ...structure, animations: array(animation, 1, 4) };
const rigid = object(withMotion, [...Object.keys(structure), 'animations']);

export const spatialSchemas = {
  mesh: object(structure, Object.keys(structure)),
  animation3d: rigid,
  vfx3d: rigid,
  scene3d: object(withMotion, Object.keys(structure)),
};

function fail(path, message) {
  throw new Error(`${path}: ${message}`);
}

function requireObject(value, path) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) fail(path, 'expected an object');
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) fail(path, 'expected a plain recipe object');
}

function validate(schema, value, path) {
  if (schema.oneOf) {
    requireObject(value, path);
    const selector = Object.keys(schema.oneOf[0].properties).find(key => 'const' in schema.oneOf[0].properties[key]);
    const variants = schema.oneOf.map(branch => branch.properties[selector].const);
    const index = variants.indexOf(value[selector]);
    if (index < 0) fail(`${path}.${selector}`, `expected one of ${variants.join(', ')}`);
    validate(schema.oneOf[index], value, path);
  } else if (schema.enum) {
    if (!schema.enum.includes(value)) fail(path, `expected one of ${schema.enum.join(', ')}`);
  } else if (schema.type === 'object') {
    requireObject(value, path);
    for (const key of schema.required) {
      if (!Object.hasOwn(value, key)) fail(`${path}.${key}`, 'required field is missing');
    }
    for (const key of Object.keys(value)) {
      if (!Object.hasOwn(schema.properties, key)) fail(`${path}.${key}`, 'unknown field');
      validate(schema.properties[key], value[key], `${path}.${key}`);
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(value) || value.length < schema.minItems || value.length > schema.maxItems) {
      const count = schema.minItems === schema.maxItems ? schema.minItems : `${schema.minItems}–${schema.maxItems}`;
      fail(path, `expected an array with ${count} items`);
    }
    for (let i = 0; i < value.length; i++) validate(schema.items, value[i], `${path}[${i}]`);
  } else if (schema.type === 'number') {
    if (!Number.isFinite(value) || value < schema.minimum || value > schema.maximum) {
      fail(path, `expected a finite number in [${schema.minimum}, ${schema.maximum}]`);
    }
  } else if (schema.type === 'integer') {
    if (!Number.isInteger(value) || value < schema.minimum || value > schema.maximum) {
      fail(path, `expected an integer in [${schema.minimum}, ${schema.maximum}]`);
    }
  } else if (schema.type === 'string') {
    if (typeof value !== 'string' || !new RegExp(schema.pattern).test(value)) fail(path, 'expected a lowercase ASCII slug (1–48 characters)');
  } else if (schema.type === 'boolean') {
    if (typeof value !== 'boolean') fail(path, 'expected a boolean');
  }
}

function nameIndices(items, path, offset = 0) {
  const indices = new Map();
  for (let i = 0; i < items.length; i++) {
    const name = items[i].name;
    if (indices.has(name)) fail(`${path}[${i}].name`, `duplicate name ${name}`);
    indices.set(name, i + offset);
  }
  return indices;
}

const DEG_HALF = Math.PI / 360;
const TAU = 2 * Math.PI;
const ORIGIN = [0, 0, 0];
const IDENTITY_ROTATION = [0, 0, 0, 1];
const UNIT_SCALE = [1, 1, 1];
const IDENTITY_MATRIX = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function quaternion([x, y, z]) {
  const sx = Math.sin(x * DEG_HALF), cx = Math.cos(x * DEG_HALF);
  const sy = Math.sin(y * DEG_HALF), cy = Math.cos(y * DEG_HALF);
  const sz = Math.sin(z * DEG_HALF), cz = Math.cos(z * DEG_HALF);
  const q = [sx * cy * cz - cx * sy * sz, cx * sy * cz + sx * cy * sz,
    cx * cy * sz - sx * sy * cz, cx * cy * cz + sx * sy * sz];
  const length = Math.hypot(...q);
  return q.map(component => component / length);
}

function localMatrix([tx, ty, tz], [x, y, z, w], [sx, sy, sz]) {
  const xx = 2 * x * x, yy = 2 * y * y, zz = 2 * z * z;
  const xy = 2 * x * y, xz = 2 * x * z, yz = 2 * y * z;
  const wx = 2 * w * x, wy = 2 * w * y, wz = 2 * w * z;
  return [
    sx * (1 - yy - zz), sx * (xy + wz), sx * (xz - wy), 0,
    sy * (xy - wz), sy * (1 - xx - zz), sy * (yz + wx), 0,
    sz * (xz + wy), sz * (yz - wx), sz * (1 - xx - yy), 0,
    tx, ty, tz, 1,
  ];
}

function multiply(a, b) {
  const result = new Array(16);
  for (let i = 0; i < 16; i += 4) {
    for (let j = 0; j < 4; j++) result[i + j] = a[j] * b[i] + a[4 + j] * b[i + 1] + a[8 + j] * b[i + 2] + a[12 + j] * b[i + 3];
  }
  return result;
}

function geometry({ type, size, tube, segments, tubeSegments }) {
  const positions = [], normals = [], indices = [];
  const vertex = (x, y, z, nx, ny, nz) => {
    const index = positions.length / 3;
    positions.push(x, y, z);
    const length = Math.hypot(nx, ny, nz);
    normals.push(nx / length, ny / length, nz / length);
    return index;
  };
  const quad = (a, b, c, d) => indices.push(a, b, c, a, c, d);
  const [rx, ry, rz] = type === 'plane' ? [size[0] / 2, 0, size[1] / 2] : size.map(n => n / 2);
  const sides = segments ?? (type === 'sphere' ? SPHERE_SEGMENTS : ROUND_SEGMENTS);
  if (type === 'box' || type === 'plane') {
    const radii = [rx, ry, rz];
    const face = (axis, sign, uAxis, uSign, vAxis, vSign) => {
      const first = positions.length / 3;
      const point = [0, 0, 0], normal = [0, 0, 0];
      point[axis] = sign * radii[axis];
      normal[axis] = sign;
      for (const [u, v] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
        point[uAxis] = u * uSign * radii[uAxis];
        point[vAxis] = v * vSign * radii[vAxis];
        vertex(...point, ...normal);
      }
      quad(first, first + 1, first + 2, first + 3);
    };
    face(1, 1, 0, 1, 2, -1);
    if (type === 'box') {
      face(1, -1, 0, 1, 2, 1);
      face(0, 1, 2, -1, 1, 1);
      face(0, -1, 2, 1, 1, 1);
      face(2, 1, 0, 1, 1, 1);
      face(2, -1, 0, -1, 1, 1);
    }
  } else if (type === 'sphere') {
    const stacks = sphereStacks(sides);
    const bottom = vertex(0, -ry, 0, 0, -1, 0);
    for (let i = 1; i < stacks; i++) {
      const latitude = Math.PI * (i / stacks - 0.5);
      const y = Math.sin(latitude), radius = Math.cos(latitude);
      for (let j = 0; j < sides; j++) {
        const angle = TAU * j / sides;
        const x = radius * Math.cos(angle), z = radius * Math.sin(angle);
        vertex(rx * x, ry * y, rz * z, x / rx, y / ry, z / rz);
      }
    }
    const top = vertex(0, ry, 0, 0, 1, 0);
    const lastRing = top - sides;
    for (let j = 0; j < sides; j++) {
      const next = (j + 1) % sides;
      indices.push(bottom, 1 + j, 1 + next);
      for (let ring = 1; ring < lastRing; ring += sides) {
        quad(ring + j, ring + sides + j, ring + sides + next, ring + next);
      }
      indices.push(top, lastRing + next, lastRing + j);
    }
  } else if (type === 'cylinder' || type === 'cone') {
    const cone = type === 'cone';
    const slope = cone ? 1 / (2 * ry) : 0;
    for (let j = 0; j < sides; j++) {
      const angle = TAU * j / sides;
      const x = Math.cos(angle), z = Math.sin(angle);
      vertex(rx * x, -ry, rz * z, x / rx, slope, z / rz);
      if (cone) {
        const middle = angle + Math.PI / sides;
        vertex(0, ry, 0, Math.cos(middle) / rx, slope, Math.sin(middle) / rz);
      } else {
        vertex(rx * x, ry, rz * z, x / rx, 0, z / rz);
      }
    }
    for (let j = 0; j < sides; j++) {
      const a = 2 * j, b = 2 * ((j + 1) % sides);
      if (cone) indices.push(a, a + 1, b);
      else quad(a, a + 1, b + 1, b);
    }
    const cap = sign => {
      const center = vertex(0, sign * ry, 0, 0, sign, 0);
      for (let j = 0; j < sides; j++) {
        const side = 6 * j;
        vertex(positions[side], sign * ry, positions[side + 2], 0, sign, 0);
        const a = center + 1 + j, b = center + 1 + ((j + 1) % sides);
        if (sign > 0) indices.push(center, b, a);
        else indices.push(center, a, b);
      }
    };
    cap(-1);
    if (!cone) cap(1);
  } else if (type === 'torus') {
    const majorSteps = segments ?? TORUS_SEGMENTS, minorSteps = tubeSegments ?? TORUS_TUBE_SEGMENTS;
    const thickness = tube ?? 0.2;
    for (let u = 0; u < majorSteps; u++) {
      const angle = TAU * u / majorSteps;
      const x = Math.cos(angle), z = Math.sin(angle);
      for (let v = 0; v < minorSteps; v++) {
        const sweep = TAU * v / minorSteps;
        const c = Math.cos(sweep), s = Math.sin(sweep);
        const radius = 1 - thickness + thickness * c;
        vertex(rx * x * radius, ry * s, rz * z * radius, x * c / rx, thickness * s / ry, z * c / rz);
        const row = u * minorSteps, nextRow = ((u + 1) % majorSteps) * minorSteps;
        const next = (v + 1) % minorSteps;
        quad(row + v, row + next, nextRow + next, nextRow + v);
      }
    }
  }
  return { positions, normals, indices };
}

const FLOAT = 5126, UNSIGNED_SHORT = 5123;
const ARRAY_BUFFER = 34962, ELEMENT_ARRAY_BUFFER = 34963;
const GLB_MAGIC = 0x46546c67, JSON_CHUNK = 0x4e4f534a, BIN_CHUNK = 0x004e4942;
const WIDTH = { SCALAR: 1, VEC3: 3, VEC4: 4 };
const align4 = length => (length + 3) & ~3;

function binaryWriter(gltf) {
  const payloads = [];
  let bytes = 0;
  return {
    add(values, type, { target, componentType = FLOAT, bounds = false } = {}) {
      const byteLength = values.length * (componentType === FLOAT ? 4 : 2);
      const bufferView = gltf.bufferViews.length;
      const width = WIDTH[type];
      const accessor = { bufferView, componentType, count: values.length / width, type };
      if (bounds) {
        const min = new Array(width).fill(Infinity), max = new Array(width).fill(-Infinity);
        for (let i = 0; i < values.length; i++) {
          const component = i % width, value = Math.fround(values[i]);
          if (value < min[component]) min[component] = value;
          if (value > max[component]) max[component] = value;
        }
        Object.assign(accessor, { min, max });
      }
      gltf.bufferViews.push({ buffer: 0, byteOffset: bytes, byteLength, ...(target === undefined ? {} : { target }) });
      payloads.push(values);
      bytes = align4(bytes + byteLength);
      return gltf.accessors.push(accessor) - 1;
    },
    finish() {
      gltf.buffers = [{ byteLength: bytes }];
      const json = Buffer.from(JSON.stringify(gltf));
      const jsonLength = align4(json.length), binHeader = 20 + jsonLength, binStart = binHeader + 8;
      const glb = Buffer.alloc(binStart + bytes);
      glb.writeUInt32LE(GLB_MAGIC, 0);
      glb.writeUInt32LE(2, 4);
      glb.writeUInt32LE(glb.length, 8);
      glb.writeUInt32LE(jsonLength, 12);
      glb.writeUInt32LE(JSON_CHUNK, 16);
      json.copy(glb, 20);
      glb.fill(0x20, 20 + json.length, binHeader);
      glb.writeUInt32LE(bytes, binHeader);
      glb.writeUInt32LE(BIN_CHUNK, binHeader + 4);
      for (let i = 0; i < payloads.length; i++) {
        let offset = binStart + gltf.bufferViews[i].byteOffset;
        if (gltf.accessors[i].componentType === FLOAT) {
          for (const value of payloads[i]) { glb.writeFloatLE(value, offset); offset += 4; }
        } else {
          for (const value of payloads[i]) { glb.writeUInt16LE(value, offset); offset += 2; }
        }
      }
      return glb;
    },
  };
}

function writeMaterial(source, index) {
  const { name, baseColor, metallic, roughness, emissive, alphaMode, alphaCutoff, doubleSided } = source;
  if (alphaCutoff !== undefined && alphaMode !== 'MASK') fail(`recipe.materials[${index}].alphaCutoff`, 'only allowed with MASK');
  const target = {
    name,
    pbrMetallicRoughness: { baseColorFactor: baseColor, metallicFactor: metallic, roughnessFactor: roughness },
  };
  if (emissive !== undefined) target.emissiveFactor = emissive;
  if (alphaMode !== undefined) target.alphaMode = alphaMode;
  if (alphaCutoff !== undefined) target.alphaCutoff = alphaCutoff;
  if (doubleSided !== undefined) target.doubleSided = doubleSided;
  return target;
}

function sameEndpoint(first, last, rotate) {
  if (!rotate) return first.every((value, i) => Math.fround(value) === Math.fround(last[i]));
  const dot = first.reduce((sum, value, i) => sum + value * last[i], 0);
  return first.every((value, i) => Math.abs(value - Math.sign(dot) * last[i]) <= 1e-7);
}

function writeAnimation(clip, index, nodes, writer) {
  const output = {
    name: clip.name,
    channels: [],
    samplers: [],
    extras: { loop: clip.loop, durationSeconds: clip.duration, motion: 'rigid-node-transforms' },
  };
  const targets = new Set();
  for (let i = 0; i < clip.tracks.length; i++) {
    const track = clip.tracks[i], path = `recipe.animations[${index}].tracks[${i}]`;
    const node = nodes.get(track.node);
    if (node === undefined) fail(`${path}.node`, `expected a non-root recipe node, got ${track.node}`);
    const target = `${node}:${track.path}`;
    if (targets.has(target)) fail(path, `duplicate ${track.path} channel for ${track.node}`);
    targets.add(target);
    const rotate = track.path === 'rotation';
    const times = [], values = [];
    let first;
    for (let j = 0; j < track.keys.length; j++) {
      const key = track.keys[j], keyPath = `${path}.keys[${j}].time`;
      const time = Math.fround(key.time);
      if (j === 0 ? key.time !== 0 : time <= times[j - 1]) fail(keyPath, 'keys must start at zero and increase strictly at float32 precision');
      if (key.time > clip.duration) fail(keyPath, 'cannot exceed the clip duration');
      times.push(time);
      const value = rotate ? quaternion(key.value) : key.value;
      if (j === 0) first = value;
      if (clip.loop && key.time === clip.duration) {
        if (!sameEndpoint(first, value, rotate)) fail(`${path}.keys`, 'a loop endpoint must match its first value');
        values.push(...first);
      } else {
        values.push(...value);
      }
    }
    if (track.keys.at(-1).time !== clip.duration) {
      if (!clip.loop) fail(`${path}.keys`, 'a non-looping track must end at the clip duration');
      const end = Math.fround(clip.duration);
      if (end <= times.at(-1)) fail(`${path}.keys`, 'the loop endpoint must be after the last key at float32 precision');
      times.push(end);
      values.push(...first);
    }
    output.channels.push({ sampler: i, target: { node, path: track.path } });
    output.samplers.push({
      input: writer.add(times, 'SCALAR', { bounds: true }),
      output: writer.add(values, rotate ? 'VEC4' : 'VEC3'),
      interpolation: track.interpolation ?? 'LINEAR',
    });
  }
  return output;
}

export function renderSpatial(kind, recipe, seed) {
  if (!Object.hasOwn(spatialSchemas, kind)) fail('kind', `unsupported spatial kind ${kind}`);
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) fail('seed', 'expected an unsigned 32-bit integer');
  validate(spatialSchemas[kind], recipe, 'recipe');
  if (!recipe.nodes.some(node => node.primitive !== undefined)) fail('recipe.nodes', 'expected at least one node with a primitive');
  const nodeIndices = nameIndices(recipe.nodes, 'recipe.nodes', 1);
  if (nodeIndices.has(recipe.root)) fail('recipe.root', `root name ${recipe.root} is also used by a node`);
  const materialIndices = nameIndices(recipe.materials, 'recipe.materials');
  if (recipe.animations) nameIndices(recipe.animations, 'recipe.animations');

  const motion = recipe.animations ? 'rigid-node-transforms' : 'static';
  const nodes = [{ name: recipe.root, extras: { restWorldMatrix: IDENTITY_MATRIX } }];
  const gltf = {
    asset: {
      version: '2.0',
      generator: 'Ultimate Assets Forge',
      extras: { assetForge: {
        kind, seed, root: recipe.root, upAxis: 'Y', handedness: 'right', unit: 'meter', motion,
        restWorldMatrixLayout: 'column-major',
      } },
    },
    scene: 0,
    scenes: [{ name: `${recipe.root}-scene`, nodes: [0] }],
    nodes,
    materials: recipe.materials.map(writeMaterial),
    meshes: [],
    accessors: [],
    bufferViews: [],
  };
  const writer = binaryWriter(gltf);
  const geometries = new Map();
  const parents = [];
  for (let i = 0; i < recipe.nodes.length; i++) {
    const source = recipe.nodes[i], path = `recipe.nodes[${i}]`;
    const target = { name: source.name, extras: { recipeNodeIndex: i } };
    if (source.translation !== undefined) target.translation = source.translation;
    if (source.rotation !== undefined) target.rotation = quaternion(source.rotation);
    if (source.scale !== undefined) target.scale = source.scale;
    const parent = source.parent === undefined || source.parent === recipe.root ? 0 : nodeIndices.get(source.parent);
    if (parent === undefined) fail(`${path}.parent`, `unknown node ${source.parent}`);
    parents.push(parent);
    nodes.push(target);
    if (source.primitive !== undefined) {
      const shape = source.primitive;
      const material = materialIndices.get(shape.material);
      if (material === undefined) fail(`${path}.primitive.material`, `unknown material ${shape.material}`);
      const { type, tube, segments, tubeSegments } = shape;
      const detail = type === 'torus' ? `${tube ?? 0.2}:${segments ?? TORUS_SEGMENTS}:${tubeSegments ?? TORUS_TUBE_SEGMENTS}`
        : type === 'box' || type === 'plane' ? '' : segments ?? (type === 'sphere' ? SPHERE_SEGMENTS : ROUND_SEGMENTS);
      const key = `${type}:${shape.size}:${detail}`;
      let shared = geometries.get(key);
      if (!shared) {
        const data = geometry(shape);
        shared = {
          attributes: {
            POSITION: writer.add(data.positions, 'VEC3', { target: ARRAY_BUFFER, bounds: true }),
            NORMAL: writer.add(data.normals, 'VEC3', { target: ARRAY_BUFFER }),
          },
          indices: writer.add(data.indices, 'SCALAR', { target: ELEMENT_ARRAY_BUFFER, componentType: UNSIGNED_SHORT }),
          meshes: new Map(),
        };
        geometries.set(key, shared);
      }
      let mesh = shared.meshes.get(material);
      if (mesh === undefined) {
        mesh = gltf.meshes.push({
          name: `${target.name}-mesh`,
          primitives: [{ attributes: shared.attributes, indices: shared.indices, material }],
          extras: { primitive: shape.type },
        }) - 1;
        shared.meshes.set(material, mesh);
      }
      target.mesh = mesh;
    }
  }
  const resolving = new Set();
  const depths = [0];
  const resolveWorld = index => {
    const target = nodes[index];
    if (target.extras.restWorldMatrix) return target.extras.restWorldMatrix;
    if (resolving.has(index)) fail(`recipe.nodes[${index - 1}].parent`, `cycle involving ${target.name}`);
    resolving.add(index);
    const parent = parents[index - 1];
    const local = localMatrix(target.translation ?? ORIGIN, target.rotation ?? IDENTITY_ROTATION, target.scale ?? UNIT_SCALE);
    const parentWorld = resolveWorld(parent);
    const depth = depths[parent] + 1;
    if (depth > MAX_DEPTH) fail(`recipe.nodes[${index - 1}].parent`, `maximum hierarchy depth is ${MAX_DEPTH}`);
    const world = parent === 0 ? local : multiply(parentWorld, local);
    depths[index] = depth;
    target.extras.restWorldMatrix = world;
    resolving.delete(index);
    return world;
  };
  for (let i = 1; i < nodes.length; i++) {
    resolveWorld(i);
    (nodes[parents[i - 1]].children ??= []).push(i);
  }
  if (recipe.animations) gltf.animations = recipe.animations.map((clip, i) => writeAnimation(clip, i, nodeIndices, writer));
  return [{ name: 'asset.glb', bytes: writer.finish() }];
}

// Triangle count of a recipe accepted by renderSpatial, using the renderer's tessellation.
export function spatialTriangles(recipe) {
  const nodes = [];
  let total = 0;
  for (const { name, primitive: shape } of recipe.nodes) {
    if (shape === undefined) continue;
    const triangles = primitiveTriangles(shape);
    total += triangles;
    nodes.push({ name, type: shape.type, triangles });
  }
  return { total, nodes };
}
