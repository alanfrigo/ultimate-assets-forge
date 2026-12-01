import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { repairPivotFile, repairPivotGlb } from '../src/pivot3d.mjs';
import { glbDocument } from '../src/quality/glb.mjs';

const centered = [[-2, 0, -1], [2, 0, 1], [0, 4, 0]];
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));

function fixture(points = centered, indexLists = []) {
  const vertices = Buffer.alloc(points.length * 32);
  for (const [i, point] of points.entries()) {
    [...point, 0, 1, 0, i % 2, i / 2].forEach((value, j) => vertices.writeFloatLE(value, i * 32 + j * 4));
  }
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==', 'base64');
  const padded = Buffer.alloc(Math.ceil(image.length / 4) * 4);
  image.copy(padded);
  const indices = indexLists.map(values => Buffer.from(values));
  const raw = Buffer.concat([vertices, padded, ...indices]);
  const bin = raw.length % 4 ? Buffer.concat([raw, Buffer.alloc(4 - raw.length % 4)]) : raw;
  const doc = {
    asset: { version: '2.0', extras: { extensions: { authorNotes: 'Not a glTF extension' } } },
    scene: 0, scenes: [{ nodes: [0] }], nodes: [{ name: 'Asset', mesh: 0 }],
    meshes: [{ primitives: [0, 1].map(material => ({ attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 }, material })) }],
    accessors: [
      { type: 'VEC3', componentType: 5126, bufferView: 0, count: points.length, min: [-100, -100, -100], max: [100, 100, 100] },
      { type: 'VEC3', componentType: 5126, bufferView: 0, byteOffset: 12, count: points.length },
      { type: 'VEC2', componentType: 5126, bufferView: 0, byteOffset: 24, count: points.length },
    ],
    buffers: [{ byteLength: bin.length }],
    bufferViews: [{ buffer: 0, byteStride: 32, byteLength: vertices.length, target: 34962 },
      { buffer: 0, byteOffset: vertices.length, byteLength: image.length }],
    images: [{ bufferView: 1, mimeType: 'image/png' }],
    textures: [{ source: 0 }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0.7 } },
      { normalTexture: { index: 0 }, pbrMetallicRoughness: { roughnessFactor: 0.1 } }],
  };
  let offset = vertices.length + padded.length;
  for (const [primitive, bytes] of indices.entries()) {
    const bufferView = doc.bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length, target: 34963 }) - 1;
    const accessor = doc.accessors.push({ type: 'SCALAR', componentType: 5121, bufferView, count: bytes.length }) - 1;
    doc.meshes[0].primitives[primitive].indices = accessor;
    offset += bytes.length;
  }
  function encode() {
    const text = Buffer.from(JSON.stringify(doc));
    const jsonSize = Math.ceil(text.length / 4) * 4, out = Buffer.alloc(28 + jsonSize + bin.length);
    out.write('glTF'); out.writeUInt32LE(2, 4); out.writeUInt32LE(out.length, 8);
    out.writeUInt32LE(jsonSize, 12); out.writeUInt32LE(0x4e4f534a, 16);
    out.fill(0x20, 20, 20 + jsonSize); text.copy(out, 20);
    out.writeUInt32LE(bin.length, 20 + jsonSize); out.writeUInt32LE(0x004e4942, 24 + jsonSize);
    bin.copy(out, 28 + jsonSize);
    return out;
  }
  return { doc, bin, encode };
}

async function workspace(t) {
  const directory = await mkdtemp(join(tmpdir(), 'forge-pivot-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('centered geometry stays byte-for-byte unchanged despite stale accessor bounds', () => {
  const source = fixture().encode();
  const { bytes, report } = repairPivotGlb(new Uint8Array(source));
  assert.deepEqual(bytes, source);
  assert.equal(report.status, 'unchanged');
  assert.equal(report.sourceSha256, sha(source));
  assert.equal(report.outputSha256, report.sourceSha256);
  for (const field of ['bottomCenterBefore', 'bottomCenterAfter', 'translation']) assert.deepEqual(report[field], [0, 0, 0]);
});

test('indexed bounds use the union of vertices drawn by each material primitive', () => {
  const points = [...centered, [6, 0, 3], [100, -100, 100]];
  const input = fixture(points, [[0, 1, 2], [0, 2, 3]]).encode();
  const { report } = repairPivotGlb(input);
  assert.deepEqual(report.bottomCenterBefore, [2, 0, 1]);
  assert.deepEqual(report.bottomCenterAfter, [0, 0, 0]);
  assert.throws(() => repairPivotGlb(fixture(points, [[0, 1, 2], [0, 2, 5]]).encode()), /index outside POSITION/);
});

test('recenter all axes through the active hierarchy without changing texture or geometry bytes', () => {
  const { doc, encode } = fixture();
  doc.scene = 1;
  doc.scenes = [{ nodes: [2] }, { nodes: [0] }];
  doc.nodes = [
    { name: 'Root', children: [1], matrix: [0, 0, -1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 6, 3, -8, 1] },
    { name: 'Active mesh', mesh: 0, translation: [1, 2, 3], scale: [2, 1, 1] },
    { name: 'Inactive mesh', mesh: 0, translation: [100, 100, 100] },
  ];
  const source = encode(), original = Buffer.from(source);
  const { bytes, report } = repairPivotGlb(source);
  assert.equal(report.status, 'corrected');
  assert.deepEqual(report.bottomCenterBefore, [9, 5, -9]);
  assert.deepEqual(report.bottomCenterAfter, [0, 0, 0]);
  assert.deepEqual(report.translation, [-9, -5, 9]);
  assert.equal(report.sourceSha256, sha(original));
  assert.equal(report.outputSha256, sha(bytes));
  assert.deepEqual(source, original);
  const before = glbDocument(original), after = glbDocument(bytes);
  assert.deepEqual(after.bin, before.bin);
  before.json.nodes[0].matrix.splice(12, 3, -3, -2, 1);
  assert.deepEqual(after.json, before.json);
  assert.deepEqual(repairPivotGlb(bytes).bytes, bytes);
});

test('translate every active root together, including non-mesh attachment nodes', () => {
  const { doc, encode } = fixture();
  doc.nodes.push({ name: 'Second mesh', mesh: 0, translation: [10, 6, -2] }, { name: 'Socket', translation: [2, 8, 4] });
  doc.scenes[0].nodes.push(1, 2);
  const { report, bytes } = repairPivotGlb(encode());
  assert.deepEqual(report.bottomCenterBefore, [5, 0, -1]);
  assert.deepEqual(report.bottomCenterAfter, [0, 0, 0]);
  assert.deepEqual(glbDocument(bytes).json.nodes.map(node => node.translation), [[-5, 0, 1], [5, 6, -1], [-3, 8, 5]]);
});

test('report actual float32 residual and refuse corrections beyond the drift limit', () => {
  const { doc, encode } = fixture([[-2, 0, -1], [2, 0, 1], [0, 4, 0.25]]);
  doc.nodes[0].translation = [1e-8, 0, 0];
  const exact = repairPivotGlb(encode());
  assert.deepEqual(exact.report.bottomCenterAfter, [0, 0, 0]);
  doc.nodes = [{ mesh: 0, translation: [1000.00004, 0, 0] }, { mesh: 0, translation: [-1000, 0, 0] }];
  doc.scenes[0].nodes = [0, 1];
  assert.throws(() => repairPivotGlb(encode()), /rounding.*limit/);

  const fractional = fixture([[2 ** -24, 0, 0], [1, 0, 1], [2 ** -24, 1, 0]]).encode();
  const { bytes, report } = repairPivotGlb(fractional);
  assert.equal(report.rounding.maxRootDriftMeters, 2 ** -25);
  assert.equal(report.rounding.bottomCenterErrorMeters, 2 ** -25);
  assert(report.rounding.bottomCenterErrorMeters <= report.limits.maxBottomCenterErrorMeters);
  assert.deepEqual(repairPivotGlb(bytes).bytes, bytes);
});

test('reject dynamic, ambiguous and unreadable assets rather than making partial changes', () => {
  for (const [change, pattern] of [
    [({ doc }) => { doc.animations = [{}]; }, /animations/],
    [({ doc }) => { doc.skins = [{}]; }, /skins/],
    [({ doc }) => { doc.meshes[0].primitives[0].targets = [{ POSITION: 0 }]; }, /morph targets/],
    [({ doc }) => { doc.accessors[0].sparse = { count: 1 }; }, /sparse/],
    [({ doc }) => { doc.images[0] = { uri: 'texture.png' }; }, /embedded/],
    [({ doc }) => { doc.nodes[0].extensions = { EXT_mesh_gpu_instancing: { attributes: {} } }; }, /EXT_mesh_gpu_instancing/],
    [({ doc }) => { doc.accessors[0].componentType = 5123; }, /FLOAT VEC3/],
    [({ doc }) => { doc.accessors[0].count = 99; }, /byte range/],
    [({ bin }) => { bin.writeFloatLE(NaN); }, /scene position/],
    [({ doc }) => { doc.scenes.push({ nodes: [0] }); }, /shared.*scene root/],
    [({ doc }) => { doc.scenes.push({ nodes: [] }); delete doc.scene; }, /unambiguous/],
    [({ doc }) => { doc.nodes.push({ children: [0] }, { children: [0] }); }, /shared.*parents/],
    [({ doc }) => { doc.nodes[0].matrix = [1, 0, 0, 0, 0.5, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]; }, /sheared/],
  ]) {
    const asset = fixture();
    change(asset);
    const input = asset.encode(), original = Buffer.from(input);
    assert.throws(() => repairPivotGlb(input), pattern);
    assert.deepEqual(input, original);
  }
});

test('CLI publishes the corrected copy and its matching report without replacing the input', async t => {
  const directory = await workspace(t), input = join(directory, 'source asset.glb');
  const output = join(directory, 'new folder', 'new asset.glb'), reportPath = join(directory, 'new folder', 'new asset.report.json');
  const source = fixture(centered.map(([x, y, z]) => [x + 3, y + 5, z - 4])).encode();
  await writeFile(input, source);
  await exec(process.execPath, [cli, 'pivot3d', input, '--output', output], { timeout: 10_000 });
  const report = JSON.parse(await readFile(reportPath, 'utf8'));
  assert.equal(report.status, 'corrected');
  assert.equal(report.sourceSha256, sha(source));
  assert.equal(report.outputSha256, sha(await readFile(output)));
  assert.deepEqual(report.bottomCenterAfter, [0, 0, 0]);
  assert.deepEqual(await readFile(input), source);
  assert.deepEqual((await readdir(join(directory, 'new folder'))).sort(), ['new asset.glb', 'new asset.report.json']);
});

test('file repair leaves no partial asset on an occupied sidecar or invalid source', async t => {
  const directory = await workspace(t), input = join(directory, 'source.glb');
  const output = join(directory, 'asset.glb'), reportPath = join(directory, 'asset.report.json');
  const source = fixture().encode();
  await writeFile(input, source);
  await writeFile(reportPath, 'existing evidence');
  await assert.rejects(repairPivotFile(input, output), /already exists/);
  await assert.rejects(readFile(output), { code: 'ENOENT' });
  assert.equal(await readFile(reportPath, 'utf8'), 'existing evidence');
  await assert.rejects(repairPivotFile(input, input), /already exists/);
  assert.deepEqual(await readFile(input), source);

  const invalid = join(directory, 'invalid.glb');
  await writeFile(invalid, Buffer.alloc(20));
  await assert.rejects(repairPivotFile(invalid, join(directory, 'unused.glb')), /GLB/);
  assert.deepEqual((await readdir(directory)).sort(), ['asset.report.json', 'invalid.glb', 'source.glb']);
});
