import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { test } from 'node:test';
import { createJob, listJobs, loadExamples, parseRequest, pathForArtifact, performJob } from '../src/forge.mjs';
import { recipePrompt } from '../src/agents.mjs';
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

const guest = (nodes) => ({
  root: 'guest',
  materials: [{ name: 'skin', baseColor: [0.8, 0.6, 0.5, 1], metallic: 0, roughness: 0.7 }],
  nodes: nodes.map(([name, type, extra = {}]) => ({ name, primitive: { type, material: 'skin', size: [0.3, 0.3, 0.3], ...extra } })),
});
const observation = cost => ({
  provider: 'claude', model: 'claude-opus-5-5', transport: 'local-cli', mayUseRemote: true,
  reportedModel: 'claude-opus-5-5', reportedModels: ['claude-opus-5-5'], modelEvidence: 'claude.result.modelUsage',
  usage: { inputTokens: 1000, outputTokens: 200, cachedInputTokens: null, cacheWriteInputTokens: 50 },
  cost: cost === null ? null : { amount: cost, currency: 'USD', source: 'claude.result.total_cost_usd (CLI estimate)' },
});

async function agentJob(t, brief, answers, timeoutMs = 600_000) {
  const root = await mkdtemp(join(tmpdir(), 'forge-repair-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const calls = [];
  const generate = async (provider, sent, schema, options) => {
    calls.push({ provider, brief: sent, options });
    const [recipe, cost] = answers[calls.length - 1];
    return { recipe: structuredClone(recipe), metadata: observation(cost) };
  };
  const { job, request } = await createJob({ provider: 'claude', model: 'claude-opus-5-5',
    brief: { name: 'hospede', kind: 'mesh', prompt: 'Hóspede de resort.', ...brief } }, root);
  const result = await performJob(job, request, { root, timeoutMs, generate });
  const read = async name => JSON.parse(await readFile(pathForArtifact(root, result, name), 'utf8'));
  return { result, calls, read };
}

const heavy = guest([['torso', 'sphere'], ['head', 'sphere'], ['hat', 'torus'], ['leg', 'cylinder'], ['arm', 'cylinder'], ['nose', 'cone']]);
const light = guest([['torso', 'sphere', { segments: 8 }], ['head', 'sphere', { segments: 8 }], ['hat', 'torus', { segments: 8, tubeSegments: 4 }], ['leg', 'cylinder', { segments: 6 }]]);

test('receita acima do teto de triângulos é corrigida na segunda geração dentro do prazo', async t => {
  const { result, calls, read } = await agentJob(t, { maxTriangles: 300 }, [[heavy, 0.25], [light, 0.5]]);
  assert.equal(result.status, 'ready', result.error);
  assert.deepEqual(result.artifacts.map(artifact => artifact.name), ['recipe.attempt-1.json', 'recipe.json', 'asset.glb']);
  assert.deepEqual(await read('recipe.attempt-1.json'), heavy);
  assert.deepEqual(await read('recipe.json'), light);
  const [first, second] = result.metadata.attempts;
  assert.equal(first.triangles, 528 + 528 + 768 + 96 + 96 + 48);
  assert.match(first.error, /^Orçamento de triângulos excedido: 2064 triângulos para um teto de 300\. Nós mais caros: hat \(torus\) 768, torso \(sphere\) 528, head \(sphere\) 528, leg \(cylinder\) 96, arm \(cylinder\) 96\.$/);
  assert.deepEqual({ ...second, seconds: 0 }, { seconds: 0, error: null, triangles: 48 + 48 + 64 + 24 });
  assert.ok(first.seconds >= 0 && second.seconds >= 0);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.timeoutMs, 600_000);
  assert.equal(calls[0].options.repair, undefined);
  assert.ok(Number.isInteger(calls[1].options.timeoutMs) && calls[1].options.timeoutMs > 545_000 && calls[1].options.timeoutMs < 600_000);
  assert.deepEqual(calls[1].options.repair, { recipe: heavy, error: first.error });
  assert.equal(calls[1].brief.maxTriangles, 300);
  const { attempts, ...rest } = result.metadata;
  assert.deepEqual(rest, { ...observation(0.75), usage: { inputTokens: 2000, outputTokens: 400, cachedInputTokens: null, cacheWriteInputTokens: 100 } });
  const prompt = recipePrompt(calls[1].brief, '{}', 'claude', calls[1].options.repair);
  assert.match(prompt, /sphere: 2·segments·\(stacks−1\)/);
  assert.match(prompt, /Teto rígido: no máximo 300 triângulos/);
  assert.match(prompt, /Correção obrigatória: .*Orçamento de triângulos excedido: 2064/);
  assert.ok(prompt.includes(JSON.stringify(heavy)));
});

test('sem 45 s restantes a receita acima do teto falha sem nova geração', async t => {
  const { result, calls } = await agentJob(t, { maxTriangles: 300 }, [[heavy, 0.25], [light, 0.5]], 30_000);
  assert.equal(result.status, 'failed');
  assert.match(result.error, /^Orçamento de triângulos excedido: 2064/);
  assert.equal(calls.length, 1);
  assert.deepEqual(result.artifacts.map(artifact => artifact.name), ['recipe.json']);
  assert.equal(result.metadata.attempts.length, 1);
  assert.equal(result.metadata.cost.amount, 0.25);
});

test('slug inválido na primeira receita é corrigido sem teto de triângulos', async t => {
  const invalid = structuredClone(light);
  invalid.nodes[1].name = 'Head Big';
  const { result, calls } = await agentJob(t, {}, [[invalid, 0.25], [light, null]]);
  assert.equal(result.status, 'ready', result.error);
  assert.equal(calls.length, 2);
  assert.match(calls[1].options.repair.error, /^recipe\.nodes\[1\]\.name: expected a lowercase ASCII slug/);
  assert.deepEqual(result.metadata.attempts.map(({ error, triangles }) => ({ error: error && error.slice(0, 18), triangles })),
    [{ error: 'recipe.nodes[1].na', triangles: null }, { error: null, triangles: 184 }]);
  assert.equal(result.metadata.cost, null);
  assert.deepEqual(result.artifacts.map(artifact => artifact.name), ['recipe.attempt-1.json', 'recipe.json', 'asset.glb']);
});

test('receita ainda acima do teto após duas gerações falha com a mensagem de orçamento', async t => {
  const { result, calls, read } = await agentJob(t, { maxTriangles: 100 }, [[heavy, 0.25], [light, 0.5]]);
  assert.equal(result.status, 'failed');
  assert.equal(calls.length, 2);
  assert.match(result.error, /^Orçamento de triângulos excedido: 184 triângulos para um teto de 100\. Nós mais caros: hat \(torus\) 64, torso \(sphere\) 48, head \(sphere\) 48, leg \(cylinder\) 24\.$/);
  assert.deepEqual(result.metadata.attempts.map(attempt => attempt.triangles), [2064, 184]);
  assert.deepEqual(result.artifacts.map(artifact => artifact.name), ['recipe.attempt-1.json', 'recipe.json']);
  assert.deepEqual(await read('recipe.json'), light);
  assert.equal(result.metadata.cost.amount, 0.75);
});

test('geração única válida mantém os artefatos e os valores de metadados do provedor', async t => {
  const { result, calls } = await agentJob(t, { maxTriangles: 184 }, [[light, 0.25]]);
  assert.equal(result.status, 'ready', result.error);
  assert.equal(calls.length, 1);
  assert.deepEqual(result.artifacts.map(artifact => artifact.name), ['recipe.json', 'asset.glb']);
  const { attempts, ...rest } = result.metadata;
  assert.deepEqual(rest, observation(0.25));
  assert.deepEqual(attempts.map(({ error, triangles }) => ({ error, triangles })), [{ error: null, triangles: 184 }]);
});

test('teto de triângulos só vale para categorias 3D renderizadas pelo Forge', () => {
  const brief = { name: 'casa', kind: 'mesh', prompt: 'Casa de máquinas.' };
  assert.equal(parseRequest({ provider: 'codex', brief: { ...brief, maxTriangles: 1400 } }).brief.maxTriangles, 1400);
  assert.equal(Object.hasOwn(parseRequest({ provider: 'codex', brief }).brief, 'maxTriangles'), false);
  for (const maxTriangles of [0, 1_000_001, 12.5, '1400']) {
    assert.throws(() => parseRequest({ provider: 'codex', brief: { ...brief, maxTriangles } }), /Teto de triângulos: informe um inteiro/);
  }
  assert.throws(() => parseRequest({ provider: 'codex', brief: { ...brief, kind: 'sprite', maxTriangles: 10 } }), /apenas para categorias 3D/);
  assert.throws(() => parseRequest({ provider: 'comfy', plan: { stages: [] }, brief: { ...brief, maxTriangles: 10 } }), /ComfyUI não aplica/);
  assert.doesNotMatch(recipePrompt({ ...brief, kind: 'sprite', seed: 0, style: '' }, '{}', 'claude'), /Custo em triângulos/);
});

test('provedor recipe também respeita o teto declarado', async t => {
  const root = await mkdtemp(join(tmpdir(), 'forge-budget-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { job, request } = await createJob({ brief: { name: 'hospede', kind: 'mesh', maxTriangles: 100 }, recipe: heavy }, root);
  const result = await performJob(job, request, { root });
  assert.equal(result.status, 'failed');
  assert.match(result.error, /^Orçamento de triângulos excedido: 2064/);
  assert.deepEqual(result.artifacts.map(artifact => artifact.name), ['recipe.json']);
});
