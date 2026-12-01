import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { test } from 'node:test';
import { createJob, listJobs, loadExamples, pathForArtifact, performJob } from '../src/forge.mjs';
import { renderVisual } from '../src/visual.mjs';
import { renderSpatial } from '../src/spatial.mjs';
import { renderAudio } from '../src/audio.mjs';
import { runComfy } from '../src/comfy.mjs';
import { prepare3d } from '../src/prepare3d.mjs';

const examples = await loadExamples();
const content = (outputs, name) => outputs.find(output => output.name === name).bytes;

function png(data) {
  const width = data.readUInt32BE(16), height = data.readUInt32BE(20);
  assert.equal(data[24], 8);
  assert.equal(data[25], 6);
  const chunks = [];
  for (let i = 8; i < data.length;) {
    const size = data.readUInt32BE(i);
    if (data.toString('ascii', i + 4, i + 8) === 'IDAT') chunks.push(data.subarray(i + 8, i + 8 + size));
    i += size + 12;
  }
  const bytes = inflateSync(Buffer.concat(chunks));
  assert.equal(bytes.length, (1 + 4 * width) * height);
  return { width, height, pixel(x, y) {
    const row = y * (1 + 4 * width);
    assert.equal(bytes[row], 0);
    return Array.from(bytes.subarray(row + 1 + x * 4, row + 5 + x * 4));
  } };
}

function glbDocument(bytes) {
  assert.equal(bytes.toString('ascii', 0, 4), 'glTF');
  assert.equal(bytes.readUInt32LE(4), 2);
  assert.equal(bytes.readUInt32LE(8), bytes.length);
  const length = bytes.readUInt32LE(12);
  const doc = JSON.parse(bytes.toString('utf8', 20, 20 + length));
  const bin = bytes.subarray(28 + length);
  assert.ok(doc.buffers[0].byteLength <= bin.length);
  for (const view of doc.bufferViews) assert.ok((view.byteOffset ?? 0) + view.byteLength <= doc.buffers[0].byteLength);
  return { doc, bin };
}

test('os 12 exemplos geram masters persistentes em jobs independentes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'forge-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const expected = {
    sprite: 'sprite.png', animation2d: 'atlas.png', vfx2d: 'atlas.png', hud: 'hud.png', tiles: 'tileset.png', scene2d: 'scene2d.png',
    mesh: 'asset.glb', animation3d: 'asset.glb', vfx3d: 'asset.glb', scene3d: 'asset.glb', sfx: 'audio.wav', music: 'audio.wav',
  };
  for (const [kind, master] of Object.entries(expected)) {
    const recipe = examples[kind];
    const { job, request } = await createJob({ brief: { name: 'smoke', kind, seed: 42 }, recipe }, root);
    const ready = await performJob(job, request, { root });
    assert.equal(ready.status, 'ready', `${kind}: ${ready.error}`);
    const file = pathForArtifact(root, ready, master);
    const bytes = await readFile(file);
    if (master.endsWith('.png')) png(bytes);
    else if (master.endsWith('.glb')) glbDocument(bytes);
    else assert.equal(bytes.readUInt32LE(24), 48000);
    assert.deepEqual(JSON.parse(await readFile(pathForArtifact(root, ready, 'recipe.json'), 'utf8')), recipe);
    assert.equal(pathForArtifact(root, ready, '../job.json'), null);
  }
  const jobs = await listJobs(root);
  assert.deepEqual(jobs.map(job => job.brief.kind).sort(), Object.keys(expected).sort());
});

test('atlas preserva transparência, pivô, duração e o frame exato de impacto', () => {
  const recipe = {
    width: 4, height: 3, pivot: { x: 1, y: 2 }, columns: 2, durations: [30, 70],
    layers: [{ id: 'body', shapes: [{ type: 'rect', x: 0, y: 0, width: 1, height: 1, fill: '#FF8040' }] }],
    tracks: [{ layer: 'body', keys: [{ frame: 0 }, { frame: 1, x: 2 }] }],
    events: [{ frame: 1, name: 'hit' }],
  };
  const output = renderVisual('animation2d', recipe, 0);
  const image = png(content(output, 'atlas.png'));
  assert.deepEqual(image.pixel(0, 0), [255, 128, 64, 255]);
  assert.deepEqual(image.pixel(4, 0), [0, 0, 0, 0]);
  assert.deepEqual(image.pixel(6, 0), [255, 128, 64, 255]);
  const atlas = JSON.parse(content(output, 'atlas.json'));
  assert.deepEqual(atlas.pivot, recipe.pivot);
  assert.equal(atlas.totalDurationMs, 100);
  assert.deepEqual(atlas.events, [{ frame: 1, name: 'hit', timeMs: 30 }]);
  recipe.tracks[0].keys[1].frame = 0;
  assert.throws(() => renderVisual('animation2d', recipe, 0), /recipe\.tracks\[0\]\.keys/);
});

test('tiles ortogonais referenciam atlas e rejeitam tiles inexistentes', () => {
  const output = renderVisual('tiles', examples.tiles, 0);
  const map = JSON.parse(content(output, 'map.json'));
  const image = png(content(output, 'tileset.png'));
  assert.equal(map.orientation, 'orthogonal');
  assert.equal(map.tilesets[0].image, 'tileset.png');
  assert.equal(map.tilesets[0].imagewidth, image.width);
  assert.equal(map.tilesets[0].imageheight, image.height);
  const recipe = structuredClone(examples.tiles);
  recipe.layers[0].data[0] = recipe.tiles.length + 1;
  assert.throws(() => renderVisual('tiles', recipe, 0), /tile não encontrado/);
});

test('GLB de animação contém triângulos, normais e intervalos de chaves crescentes', () => {
  const bytes = content(renderSpatial('animation3d', examples.animation3d, 42), 'asset.glb');
  const { doc, bin } = glbDocument(bytes);
  for (const { primitives } of doc.meshes) for (const primitive of primitives) {
    const n = doc.accessors[primitive.attributes.POSITION].count;
    assert.equal(doc.accessors[primitive.attributes.NORMAL].count, n);
    assert.equal(doc.accessors[primitive.indices].count % 3, 0);
    const index = doc.accessors[primitive.indices];
    const base = (doc.bufferViews[index.bufferView].byteOffset ?? 0) + (index.byteOffset ?? 0);
    for (let i = 0; i < index.count; i++) assert.ok(bin.readUInt16LE(base + i * 2) < n);
  }
  assert.ok(doc.animations[0].channels.some(channel => channel.target.path === 'rotation'));
  for (const { input } of doc.animations[0].samplers) {
    const a = doc.accessors[input];
    const base = (doc.bufferViews[a.bufferView].byteOffset ?? 0) + (a.byteOffset ?? 0);
    assert.equal(bin.readFloatLE(base), 0);
    for (let i = 1; i < a.count; i++) assert.ok(bin.readFloatLE(base + i * 4) > bin.readFloatLE(base + (i - 1) * 4));
  }
  const cycle = structuredClone(examples.mesh);
  cycle.nodes[0].parent = cycle.nodes[0].name;
  assert.throws(() => renderSpatial('mesh', cycle, 42), /cycle/);
});

test('WAV respeita limite de pico, semente e margem do loop', () => {
  const a = content(renderAudio('sfx', examples.sfx, 7), 'audio.wav');
  assert.deepEqual(a, content(renderAudio('sfx', examples.sfx, 7), 'audio.wav'));
  assert.notDeepEqual(a, content(renderAudio('sfx', examples.sfx, 8), 'audio.wav'));
  const music = content(renderAudio('music', examples.music, 7), 'audio.wav');
  const size = music.readUInt32LE(40);
  let peak = 0;
  for (let i = 44; i < 44 + size; i += 2) peak = Math.max(peak, Math.abs(music.readInt16LE(i)));
  assert.ok(peak > 1_000 && peak <= 0.9 * 32768);
  assert.equal(music.readUInt32LE(24), 48_000);
  assert.equal(music.readInt32LE(44), 0);
  assert.equal(music.readInt32LE(44 + size - 4), 0);
  const cue = 44 + size;
  const smpl = cue + 8 + music.readUInt32LE(cue + 4);
  assert.equal(music.toString('ascii', smpl, smpl + 4), 'smpl');
  assert.equal(music.readUInt32LE(smpl + 56), size / 4 - 1);
});

test('Comfy rejeita servidor não local e referência de imagem que não pode existir', async () => {
  await assert.rejects(runComfy({}, { seed: 0 }, { endpoint: 'http://example.com:8188', onArtifact() {} }), /loopback/i);
  const stages = [{ id: 'bad', workflow: { '1': { class_type: 'LoadImage', inputs: { image: '' } } },
    outputs: [{ node: '1', key: 'images', label: 'img' }], bindings: [{ node: '1', input: 'image', from: 'image', stage: 'future', label: 'img' }] }];
  await assert.rejects(runComfy({ stages }, { seed: 0 }, { onArtifact() {} }), /etapa anterior/);
});

test('falha de workflow mantém o plano disponível sem anunciar um master', async t => {
  const root = await mkdtemp(join(tmpdir(), 'forge-comfy-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const plan = { stages: [] };
  const { job, request } = await createJob({ brief: { name: 'bad-plan', kind: 'mesh' }, provider: 'comfy', plan }, root);
  const result = await performJob(job, request, { root });
  assert.equal(result.status, 'failed');
  assert.match(result.error, /ao menos uma etapa/);
  assert.equal(pathForArtifact(root, result, 'asset.glb'), null);
  assert.deepEqual(JSON.parse(await readFile(pathForArtifact(root, result, 'comfy.plan.json'), 'utf8')), plan);
});

test('prepare3d não publica saída inválida nem sobrescreve um GLB existente', async t => {
  const root = await mkdtemp(join(tmpdir(), 'forge-prepare3d-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source.glb'), output = join(root, 'output.glb');
  await writeFile(source, 'not a GLB');
  await assert.rejects(prepare3d(source, { output, triangles: 100 }), /GLB 2.0 inválido/);
  assert.deepEqual(await readdir(root), ['source.glb']);
  const glb = content(renderSpatial('mesh', examples.mesh, 42), 'asset.glb');
  await writeFile(source, glb);
  await writeFile(output, glb);
  await assert.rejects(prepare3d(source, { output, triangles: 100 }), /arquivo já existe/);
  assert.deepEqual(await readFile(output), glb);
  assert.deepEqual((await readdir(root)).sort(), ['output.glb', 'source.glb']);
  await assert.rejects(prepare3d(source, { output, triangles: 100, clips: 'clips.json' }), /--clips exige --rig/);
});

test('prepare3d não inicia retarget sem o mapa e os rigs explícitos', async () => {
  const options = { output: 'target.glb', rig: 'target.json', clips: 'clips.json' };
  await assert.rejects(prepare3d('source.glb', { ...options, sourceRig: 'source.json' }), /Retarget exige/);
  await assert.rejects(prepare3d('source.glb', { ...options, jointMap: 'map.json' }), /Retarget exige/);
});

test('prepare3d rejeita consolidação sem rig e teto inválido de textura antes de iniciar Blender', async () => {
  const options = { output: 'target.glb' };
  await assert.rejects(prepare3d('source.glb', { ...options, batchRig: true }), /--batch-rig exige --rig/);
  for (const textureMaxEdge of [15, 8193, 512.5]) {
    await assert.rejects(prepare3d('source.glb', { ...options, textureMaxEdge }), /--texture-max-edge/);
  }
});

test('prepare3d separa o reparo topológico da redução de triângulos e da criação de rig', async () => {
  const options = { output: 'target.glb', repairTopology: true };
  await assert.rejects(prepare3d('source.glb', { ...options, triangles: 100 }), /--repair-topology é independente/);
  await assert.rejects(prepare3d('source.glb', { ...options, rig: 'rig.json' }), /--repair-topology é independente/);
});
