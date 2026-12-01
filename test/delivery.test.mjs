import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createJob, loadExamples, pathForArtifact, performJob, readJob } from '../src/forge.mjs';
import { renderAudio } from '../src/audio.mjs';
import { renderSpatial } from '../src/spatial.mjs';
import { renderVisual } from '../src/visual.mjs';

const examples = await loadExamples();
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'forge-native-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return {
    root,
    async run(input, options) {
      const { job, request } = await createJob(input, root);
      await performJob(job, request, { root, ...options });
      return readJob(root, job.id);
    },
    read: (job, name) => readFile(pathForArtifact(root, job, name)),
  };
}

const brief = kind => ({ name: 'afericao', kind, seed: 42, prompt: 'Madeira escura e lanterna de latão.' });
const delivery = 'native';

const byKind = {
  sprite: ['sprite.png', 'sprite.json'], animation2d: ['atlas.png', 'atlas.json'], vfx2d: ['atlas.png', 'atlas.json'],
  hud: ['hud.png', 'hud.json'], tiles: ['tileset.png', 'map.json'], scene2d: ['scene2d.png', 'scene2d.json'],
  mesh: ['asset.glb'], animation3d: ['asset.glb'], vfx3d: ['asset.glb'], scene3d: ['asset.glb'],
  sfx: ['audio.wav', 'audio.json'], music: ['audio.wav', 'audio.json'],
};

test('o gate mede os masters e sidecars exatos das 12 categorias', async t => {
  const { run, read } = await fixture(t);
  for (const [kind, [master, sidecar]] of Object.entries(byKind)) {
    const job = await run({ brief: brief(kind), recipe: examples[kind], delivery });
    assert.equal(job.status, 'ready', `${kind}: ${job.error}`);
    const report = JSON.parse(await read(job, 'quality.json'));
    assert.equal(report.status, job.quality.status);
    assert.equal(report.kind, kind);
    assert.ok(['pass', 'partial'].includes(report.status));
    const [candidate] = report.candidates;
    assert.equal(candidate.name, master);
    assert.equal(candidate.sha256, sha256(await read(job, master)));
    if (sidecar) assert.deepEqual(candidate.sidecar, { name: sidecar, sha256: sha256(await read(job, sidecar)) });
  }
});

test('atlas sem movimento falha no gate sem apagar diagnóstico ou mudar jobs exploratórios', async t => {
  const { run, read } = await fixture(t);
  const kind = 'animation2d';
  const recipe = {
    width: 4, height: 4, columns: 2, durations: [50, 50],
    layers: [{ id: 'body', shapes: [{ type: 'rect', x: 1, y: 1, width: 2, height: 2, fill: '#FF8040' }] }],
    tracks: [{ layer: 'body', keys: [{ frame: 0 }] }],
  };
  const input = { brief: { ...brief(kind), artBible: { excerpt: '  Cobre claro.  ', source: ' Guia §4 ' } }, recipe };
  const native = await run({ ...input, delivery });
  assert.equal(native.status, 'failed');
  assert.deepEqual(native.brief.artBible, { excerpt: 'Cobre claro.', source: 'Guia §4' });
  const report = JSON.parse(await read(native, 'quality.json'));
  assert.equal(report.status, 'fail');
  assert.deepEqual(report.candidates[0].checks.filter(check => check.status === 'fail').map(check => check.label), ['Measured atlas motion']);
  assert.equal(report.candidates[0].sha256, sha256(await read(native, 'atlas.png')));
  const exploratory = await run(input);
  assert.equal(exploratory.status, 'ready');
  assert.equal(exploratory.quality, undefined);
});

test('art bible inválida, raster Comfy sem sidecar e modo desconhecido são rejeitados antes de criar job', async t => {
  const { run, root } = await fixture(t);
  const input = { brief: brief('sprite'), recipe: examples.sprite };
  for (const artBible of [null, {}, { path: 'local.md' }, { excerpt: ' ' }, { excerpt: 'x'.repeat(4001) }, { excerpt: 'x', source: 'x'.repeat(201) }]) {
    await assert.rejects(run({ ...input, brief: { ...input.brief, artBible } }), /Art bible/);
  }
  await assert.rejects(run({ ...input, delivery: 'godot' }), /use native/);
  await assert.rejects(run({ ...input, provider: 'comfy', plan: {}, delivery }), /nativa 2D/);
  await assert.rejects(run({ provider: 'comfy', plan: {}, brief: { ...brief('mesh'), artBible: { excerpt: 'PBR' } } }), /binding from: prompt/);
  assert.deepEqual(await readdir(root), []);
});

function withExternalImage(glb) {
  const jsonEnd = 20 + glb.readUInt32LE(12);
  const doc = JSON.parse(glb.toString('utf8', 20, jsonEnd));
  doc.images = [{ uri: 'linked.png' }];
  const json = Buffer.from(JSON.stringify(doc));
  const padding = Buffer.alloc((4 - json.length % 4) % 4, 32);
  const header = Buffer.from(glb.subarray(0, 20));
  header.writeUInt32LE(json.length + padding.length, 12);
  header.writeUInt32LE(header.length + json.length + padding.length + glb.length - jsonEnd, 8);
  return Buffer.concat([header, json, padding, glb.subarray(jsonEnd)]);
}

async function comfyFixture(t, media) {
  const runs = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = value => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (req.method === 'POST' && url.pathname === '/prompt') {
      const parts = [];
      for await (const part of req) parts.push(part);
      const { prompt } = JSON.parse(Buffer.concat(parts));
      const prompt_id = `fixture-${runs.push(prompt)}`;
      return json({ prompt_id });
    }
    if (url.pathname.startsWith('/history/')) {
      const id = url.pathname.slice('/history/'.length);
      const { file } = runs[Number(id.split('-')[1]) - 1]['1'].inputs;
      return json({ [id]: { status: { completed: true }, outputs: { 1: { output: [{ filename: file }] } } } });
    }
    if (url.pathname === '/view' && media.has(url.searchParams.get('filename'))) return res.end(media.get(url.searchParams.get('filename')));
    res.writeHead(404).end();
  });
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { runs, endpoint: `http://127.0.0.1:${server.address().port}` };
}

function stage(id, file) {
  return {
    id, workflow: { 1: { class_type: 'FixtureSave', inputs: { file, text: 'Default' } } },
    outputs: [{ node: '1', key: 'output', label: 'out' }],
    bindings: [{ node: '1', input: 'text', from: 'prompt' }],
  };
}

test('Comfy usa o trecho no grafo e verifica apenas masters autocontidos da etapa final', async t => {
  const { run, read } = await fixture(t);
  const glb = renderSpatial('mesh', examples.mesh, 42)[0].bytes;
  const png = renderVisual('sprite', examples.sprite, 42)[0].bytes;
  const { endpoint, runs } = await comfyFixture(t, new Map([['master.glb', glb], ['external.glb', withExternalImage(glb)], ['reference.png', png]]));
  const input = { brief: { ...brief('mesh'), artBible: { excerpt: 'Âmbar só na lente.', source: 'Guia §4' } }, provider: 'comfy', delivery };
  const generate = (...stages) => run({ ...input, plan: { stages } }, { endpoint, timeoutMs: 2500 });

  const valid = await generate(stage('concept', 'reference.png'), stage('final', 'master.glb'));
  assert.equal(valid.status, 'ready', valid.error);
  const report = JSON.parse(await read(valid, 'quality.json'));
  assert.deepEqual(report.candidates.map(candidate => [candidate.name, candidate.sha256]), [['comfy.final.out.glb', sha256(glb)]]);
  for (const prompt of runs) assert.equal(prompt['1'].inputs.text, `${input.brief.prompt}\n\nArt direction constraints:\nÂmbar só na lente.`);
  const workflow = JSON.parse(await read(valid, 'comfy.final.workflow.json'));
  assert.deepEqual(workflow, runs.at(-1));

  const wrongStage = await generate(stage('only_mesh', 'master.glb'), stage('final', 'reference.png'));
  assert.equal(wrongStage.status, 'failed');
  const missing = JSON.parse(await read(wrongStage, 'quality.json'));
  assert.equal(missing.checks[0].label, 'Master nativo');
  assert.equal(sha256(await read(wrongStage, 'comfy.only_mesh.out.glb')), sha256(glb));

  const external = await generate(stage('final', 'external.glb'));
  assert.equal(external.status, 'failed');
  const rejected = JSON.parse(await read(external, 'quality.json'));
  assert.ok(rejected.candidates[0].checks.some(check => check.label === 'Self-contained GLB' && check.status === 'fail'));
});

test('Comfy áudio nativo exige WAV PCM16 e não promove áudio comprimido da etapa final', async t => {
  const { run, read } = await fixture(t);
  const pcm = renderAudio('sfx', examples.sfx, 42)[0].bytes;
  const floatingPoint = Buffer.from(pcm);
  floatingPoint.writeUInt16LE(3, 20);
  const { endpoint } = await comfyFixture(t, new Map([['pcm.wav', pcm], ['wrong.wav', floatingPoint], ['preview.ogg', pcm]]));
  const generate = file => run({ brief: brief('sfx'), provider: 'comfy', delivery, plan: { stages: [stage('final', file)] } }, { endpoint, timeoutMs: 2500 });
  const valid = await generate('pcm.wav');
  assert.equal(valid.status, 'ready', valid.error);
  const report = JSON.parse(await read(valid, 'quality.json'));
  assert.equal(report.candidates[0].sha256, sha256(pcm));
  assert.equal(report.candidates[0].checks.find(check => check.label === 'WAV PCM16').status, 'pass');

  const wrong = await generate('wrong.wav');
  assert.equal(wrong.status, 'failed');
  const malformed = JSON.parse(await read(wrong, 'quality.json'));
  assert.match(malformed.candidates[0].checks[0].detail, /PCM linear assinado de 16 bits/);

  const compressed = await generate('preview.ogg');
  assert.equal(compressed.status, 'failed');
  const missing = JSON.parse(await read(compressed, 'quality.json'));
  assert.equal(missing.checks[0].label, 'Master nativo');
});
