import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { glbDocument } from '../src/quality/glb.mjs';
import { inspectSpatial } from '../src/quality/spatial.mjs';
import { prepare3d } from '../src/prepare3d.mjs';

const JSON_CHUNK = 0x4e4f534a, BIN_CHUNK = 0x004e4942;
const POINTS = [[0, 0, 0], [1, 0, 0], [0, 1, 0]];
const metric = (report, label) => report.metrics.find(row => row.label === label)?.value;
const status = (report, label) => report.checks.find(row => row.label === label)?.status;

function chunk(type, content, pad = 0) {
  const length = Math.ceil(content.length / 4) * 4;
  const bytes = Buffer.alloc(8 + length, pad);
  bytes.writeUInt32LE(length, 0);
  bytes.writeUInt32LE(type, 4);
  bytes.set(content, 8);
  return bytes;
}

function envelope(...chunks) {
  const header = Buffer.alloc(12);
  header.write('glTF');
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + chunks.reduce((sum, c) => sum + c.length, 0), 8);
  return Buffer.concat([header, ...chunks]);
}

function jsonChunk(doc = {}) {
  return chunk(JSON_CHUNK, Buffer.from(JSON.stringify({ asset: { version: '2.0' }, ...doc })), 0x20);
}

function fixture() {
  const doc = { accessors: [], bufferViews: [] }, payload = [];
  let offset = 0;
  function addView(bytes, extra = {}) {
    const index = doc.bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length, ...extra }) - 1;
    payload.push(bytes);
    const padding = (4 - bytes.length % 4) % 4;
    if (padding) payload.push(Buffer.alloc(padding));
    offset += bytes.length + padding;
    return index;
  }
  function add(type, rows, componentType = 5126, extra = {}) {
    const values = rows.flat();
    const [size, write] = {
      5121: [1, 'writeUInt8'], 5123: [2, 'writeUInt16LE'], 5126: [4, 'writeFloatLE'],
    }[componentType];
    const bytes = Buffer.alloc(size * values.length);
    values.forEach((value, i) => bytes[write](value, size*i));
    return doc.accessors.push({ type, componentType, count: rows.length, bufferView: addView(bytes), ...extra }) - 1;
  }
  function geometry(points = POINTS, indices, normals) {
    const primitive = { attributes: { POSITION: add('VEC3', points, 5126, {
      min: [0, 1, 2].map(axis => Math.min(...points.map(p => p[axis]))),
      max: [0, 1, 2].map(axis => Math.max(...points.map(p => p[axis]))),
    }) } };
    if (indices) primitive.indices = add('SCALAR', indices, 5123);
    if (normals) primitive.attributes.NORMAL = add('VEC3', normals);
    doc.meshes = [{ primitives: [primitive] }];
    doc.nodes = [{ name: 'root', mesh: 0 }];
    return primitive;
  }
  function animate(name, tracks, extras) {
    const clip = { name, channels: [], samplers: [], ...(extras ? { extras } : {}) };
    for (const { property, time, values, interpolation } of tracks) {
      const input = add('SCALAR', time, 5126, { min: [Math.min(...time)], max: [Math.max(...time)] });
      const output = add(property === 'rotation' ? 'VEC4' : 'VEC3', values);
      const sampler = clip.samplers.push({ input, output, ...(interpolation ? { interpolation } : {}) }) - 1;
      clip.channels.push({ sampler, target: { node: 0, path: property } });
    }
    (doc.animations ??= []).push(clip);
  }
  function finish() {
    return offset ? envelope(jsonChunk({ ...doc, buffers: [{ byteLength: offset }] }), chunk(BIN_CHUNK, Buffer.concat(payload))) : envelope(jsonChunk(doc));
  }
  return { doc, addView, add, geometry, animate, finish };
}

test('Blender repairs an isolated doubled fin but does not guess at an ambiguous junction',
  { skip: !process.env.FORGE_BLENDER && 'Set FORGE_BLENDER to the Blender executable' }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'forge-topology-test-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const input = join(root, 'source.glb'), output = join(root, 'asset.glb');
    const a = [0, 0, 0], b = [2, 0, 0], c = [0, 2, 0], d = [0, 0, 2], fin = [0.5, 0.125, 0.125];
    const f = fixture();
    f.geometry([a, c, b, a, b, d, a, d, c, b, c, d, a, b, fin, b, a, fin, a, a, d]);
    const closed = f.doc.meshes[0];
    f.geometry([a, c, b, a, b, d, a, b, fin]);
    f.doc.meshes.unshift(closed);
    f.doc.nodes = [{ name: 'Closed', mesh: 0 }, { name: 'Ambiguous', mesh: 1 }];
    f.doc.scenes = [{ nodes: [0, 1] }];
    const original = f.finish();
    await writeFile(input, original);
    const before = inspectSpatial(original);
    assert.equal(metric(before, 'Geometrically degenerate faces'), 1);
    assert.equal(metric(before, 'Exact-position edges with >2 incident faces'), 2);
    const { report } = await prepare3d(input, { output, repairTopology: true });
    const after = inspectSpatial(await readFile(output));
    assert.equal(metric(after, 'Triangle faces'), 7);
    assert.equal(metric(after, 'Geometrically degenerate faces'), 0);
    assert.equal(metric(after, 'Exact-position edges with >2 incident faces'), 1);
    assert.equal(metric(after, 'Exact-position boundary edges'), metric(before, 'Exact-position boundary edges'));
    assert.equal(report.repair.nonmanifoldEdgesAfter, 1);
    assert.deepEqual(await readFile(input), original);
  });

test('GLB validates declared chunk boundaries and never exposes buffer padding through a view', () => {
  const body = jsonChunk({ buffers: [{ byteLength: 3 }], bufferViews: [{ buffer: 0, byteOffset: 1, byteLength: 2 }] });
  const data = chunk(BIN_CHUNK, Buffer.from([11, 22, 33]));
  const extra = chunk(0x11223344, Buffer.from([44]));
  const valid = envelope(body, data, extra);
  assert.deepEqual([...glbDocument(valid).view(0)], [22, 33]);
  assert.throws(() => glbDocument(Buffer.concat([valid, Buffer.from([0])])), /header length/);
  assert.throws(() => glbDocument(envelope(body, data, data)), /at most once/);
  assert.throws(() => glbDocument(envelope(body, extra, data)), /immediately after JSON/);
  assert.throws(() => glbDocument(envelope(jsonChunk(), Buffer.alloc(4))), /truncated chunk header/);
  const misaligned = Buffer.from(data);
  misaligned.writeUInt32LE(3, 0);
  assert.throws(() => glbDocument(envelope(body, misaligned)), /invalid length/);
  const paddingView = jsonChunk({ buffers: [{ byteLength: 3 }], bufferViews: [{ buffer: 0, byteOffset: 2, byteLength: 2 }] });
  assert.throws(() => glbDocument(envelope(paddingView, data)), /exceeds its buffer/);
  assert.throws(() => glbDocument(envelope(chunk(JSON_CHUNK, Buffer.from([0xff])))), /invalid UTF-8 JSON/);
});

test('exact-position welding separates split normal/UV vertices from truly open boundaries', () => {
  const [a, b, c] = POINTS, d = [0, 0, 1];
  const closed = fixture();
  closed.geometry([a, c, b, a, b, d, a, d, c, b, c, d]);
  const welded = inspectSpatial(closed.finish(), { expectClosed: true });
  assert.equal(metric(welded, 'Index-domain boundary edges'), 12);
  assert.equal(metric(welded, 'Exact-position boundary edges'), 0);
  assert.equal(status(welded, 'Closed surface profile'), 'pass');
  const open = fixture();
  open.geometry();
  const sheet = open.finish();
  assert.equal(metric(inspectSpatial(sheet), 'Exact-position boundary edges'), 3);
  assert.equal(status(inspectSpatial(sheet), 'Closed surface profile'), 'not_applicable');
  assert.equal(status(inspectSpatial(sheet, { expectClosed: true }), 'Closed surface profile'), 'fail');
});

test('mesh checks distinguish collinear faces, illegal indices, and non-unit normals', () => {
  const file = fixture();
  file.geometry([[0, 0, 0], [1, 0, 0], [2, 0, 0]], [0, 1, 2, 0, 1, 3], [[0, 0, 1], [0, 2, 0], [0, 0, 1]]);
  const report = inspectSpatial(file.finish());
  assert.equal(metric(report, 'Geometrically degenerate faces'), 1);
  assert.equal(metric(report, 'Invalid index elements'), 1);
  assert.equal(metric(report, 'Invalid normal entries'), 1);
  assert.equal(status(report, 'Geometric degeneracy'), 'fail');
  assert.equal(status(report, 'Mesh indices'), 'fail');
  assert.equal(status(report, 'Normal length and finiteness'), 'fail');
});

test('repeated strip indices are reported separately from geometric collapse', () => {
  const file = fixture();
  const primitive = file.geometry([...POINTS, [1, 1, 0]], [0, 1, 2, 2, 3, 1]);
  primitive.mode = 5;
  const report = inspectSpatial(file.finish());
  assert.equal(metric(report, 'Geometrically degenerate faces'), 2);
  assert.equal(metric(report, 'Repeated-index degenerate strip faces'), 2);
  assert.equal(metric(report, 'Unique accessor triangle area (mesh-local)'), 1);
  assert.equal(status(report, 'Geometric degeneracy'), 'warn');
});

test('external GLB geometry remains unmeasured without accessing its resource URI', () => {
  const file = envelope(jsonChunk({
    buffers: [{ byteLength: 36, uri: 'geometry.bin' }],
    bufferViews: [{ buffer: 0, byteLength: 36 }],
    accessors: [{ bufferView: 0, count: 3, componentType: 5126, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    nodes: [{ mesh: 0 }],
  }));
  assert.throws(() => glbDocument(file).view(0), /not in the embedded BIN buffer/);
  const report = inspectSpatial(file);
  assert.equal(status(report, 'Geometry coverage'), 'unmeasured');
  assert.equal(metric(report, 'Triangle faces'), null);
  assert.equal(metric(report, 'Active scene base-mesh span X'), null);
});

test('positions are read from their declared view, and active scene bounds apply hierarchy transforms', () => {
  const file = fixture();
  const primitive = file.geometry();
  file.doc.nodes = [{ children: [1], scale: [2, 3, 1] }, { mesh: 0 }, { mesh: 0, translation: [200, 0, 0] }];
  file.doc.scenes = [{ nodes: [0] }, { nodes: [2] }];
  file.doc.scene = 0;
  const report = inspectSpatial(file.finish(), { kind: 'scene3d' });
  assert.equal(metric(report, 'Active scene triangles (ordinary nodes)'), 1);
  assert.equal(metric(report, 'Active scene base-mesh span X'), 2);
  assert.equal(metric(report, 'Active scene base-mesh span Y'), 3);
  file.doc.accessors[primitive.attributes.POSITION].byteOffset = 4;
  assert.throws(() => inspectSpatial(file.finish()), /range exceeds its bufferView/);
});

test('sparse positions and interleaved normals produce geometric measurements without a dense base', () => {
  const file = fixture();
  const primitive = file.geometry();
  const positions = file.doc.accessors[primitive.attributes.POSITION];
  delete positions.bufferView;
  const runs = Buffer.alloc(24);
  runs.writeFloatLE(1, 0);
  runs.writeFloatLE(1, 16);
  positions.sparse = {
    count: 2,
    indices: { componentType: 5121, bufferView: file.addView(Buffer.from([1, 2])) },
    values: { bufferView: file.addView(runs) },
  };
  const interleaved = Buffer.alloc(52);
  for (let i = 0; i < 3; i++) interleaved.writeFloatLE(1, 16*i + 12);
  primitive.attributes.NORMAL = file.doc.accessors.push({
    componentType: 5126, type: 'VEC3', count: 3, byteOffset: 4,
    bufferView: file.addView(interleaved, { byteStride: 16, target: 34962 }),
  }) - 1;
  const report = inspectSpatial(file.finish());
  assert.equal(metric(report, 'Unique accessor triangle area (mesh-local)'), 0.5);
  assert.equal(metric(report, 'Faces opposed by all three corner normals'), 0);
  assert.equal(status(report, 'Normal length and finiteness'), 'pass');
});

test('skin validation rejects invalid sums, duplicate influences, and even zero-weight invalid joint indices', () => {
  const file = fixture();
  const { attributes } = file.geometry();
  file.doc.nodes.push({ name: 'joint-1' }, { name: 'joint-2' });
  file.doc.nodes[0].skin = 0;
  file.doc.skins = [{ joints: [1, 2] }];
  attributes.JOINTS_0 = file.add('VEC4', [[0, 1, 0, 0], [0, 0, 0, 0], [1, 3, 0, 0]], 5121);
  attributes.WEIGHTS_0 = file.add('VEC4', [[128, 120, 0, 0], [128, 127, 0, 0], [255, 0, 0, 0]], 5121, { normalized: true });
  const report = inspectSpatial(file.finish());
  assert.equal(metric(report, 'Vertices with defective skin weights'), 1);
  assert.equal(metric(report, 'Vertices with invalid or repeated effective joints'), 2);
  assert.equal(status(report, 'Skin bindings and weights'), 'fail');
});

test('animation rejects nonmonotonic timestamps and non-unit rotation keys independently', () => {
  const file = fixture();
  file.geometry();
  file.animate('broken', [
    { property: 'translation', time: [0, 1, 0.5], values: [[0, 0, 0], [1, 0, 0], [2, 0, 0]] },
    { property: 'rotation', time: [0, 1], values: [[0, 0, 0, 1], [0, 0, 0, 2]] },
  ]);
  const report = inspectSpatial(file.finish(), { kind: 'animation3d' });
  assert.equal(status(report, 'Animation sampler timing and values'), 'fail');
  assert.equal(status(report, 'Animation rotation quaternions'), 'fail');
  assert.equal(metric(report, 'Clip 1 (broken) duration'), null);
  assert.equal(metric(report, 'Tracks with measured motion'), 0);
});

test('explicit loop closure compares poses, not quaternion signs, and honors declared root translation only', () => {
  const file = fixture();
  file.geometry();
  file.animate('walk-loop', [
    { property: 'translation', time: [0, 1], values: [[0, 0, 0], [1, 0, 0]] },
    { property: 'rotation', time: [0, 1], values: [[0, 0, 0, 1], [0, 0, 0, -1]] },
  ]);
  file.animate('jump', [{ property: 'translation', time: [0, 3], values: [[0, 0, 0], [3, 0, 0]] }], { loop: false, durationSeconds: 3 });
  const bytes = file.finish();
  const report = inspectSpatial(bytes, { kind: 'animation3d' });
  assert.equal(status(report, 'Explicit loop pose closure'), 'fail');
  assert.equal(metric(report, 'Nonclosing pose tracks'), 1);
  assert.equal(metric(report, 'Tracks with measured motion'), 2);
  const authored = inspectSpatial(bytes, { kind: 'animation3d', rootMotionJoints: ['root'] });
  assert.equal(status(authored, 'Explicit loop pose closure'), 'pass');
  assert.equal(metric(authored, 'Loop translations exempted as root motion'), 1);
  assert.equal(metric(authored, 'Clip 2 (jump) duration'), 3);
});

test('VFX measures interpolation excursions that begin and end at the same scale', () => {
  const file = fixture();
  file.geometry();
  file.animate('pulse', [{
    property: 'scale', time: [0, 1], interpolation: 'CUBICSPLINE',
    values: [[0, 0, 0], [1, 1, 1], [4, 0, 0], [-4, 0, 0], [1, 1, 1], [0, 0, 0]],
  }], { loop: true, durationSeconds: 1 });
  const report = inspectSpatial(file.finish(), { kind: 'vfx3d', expectMotion: true });
  assert.equal(status(report, 'Measured animation motion'), 'pass');
  assert.equal(status(report, 'Explicit loop pose closure'), 'pass');
  assert.equal(metric(report, 'Smallest local animated scale component'), 1);
  assert.equal(metric(report, 'Largest local animated scale component'), 2);
});
